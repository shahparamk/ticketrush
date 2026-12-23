# The waiting room (Phase 5a). A flash sale's burst lines up here instead of hitting the hold API:
#   POST /events/{id}/queue  -> API Gateway sends it straight to SQS (no Lambda, so a burst costs no concurrency);
#                               the body carries the buyer's own token, which the assigner verifies
#   assigner (SQS -> Lambda)  -> positions handed out in blocks: one counter update per batch, not per buyer
#   ticker (every minute)     -> raises "now serving" at a set rate, never past the end of the line
#   queue Lambda (ticketing.tf) -> status, a buyer's place, and a signed admission pass once it's their turn
#
# PRIMARY REGION ONLY (for now): joining, the assigner and the ticker. The position counter and "now serving"
# need exactly ONE writer; if both regions updated the same replicated row, Global Tables would keep the last
# write and silently drop the other (lost or duplicate positions). Phase 6's failover flip moves them.

variable "admission_required" {
  description = "The waiting-room switch: when true, every buyer goes through the line (holds and checkouts need an admission pass, the site shows the queue screen, and Jenkins keeps the waiting room open)"
  type        = bool
  default     = true # always on (5b): an empty line costs ~nothing (the ticker stops) and the fast lane lets a lone buyer straight in
}

locals {
  queue_name       = "${local.name}-queue"
  queue_event_ids  = ["demo-boston"] # events the ticker looks after (only ones with a "#head" row have a waiting room)
  queue_join_route = { "POST /events/{eventId}/queue" = local.queue_join_sqs }
  queue_join_sqs = {
    queue_url       = aws_sqs_queue.joins.url
    credentials_arn = aws_iam_role.queue_join.arn
    # The browser's body, passed through unchanged: {"eventId":"...","token":"<its own buyer token>"}.
    # API Gateway only accepts single values here (it rejected a template mixing text and values), so the
    # assigner verifies the token's signature itself, and takes the arrival time from SQS's own timestamp.
    message_body = "$request.body"
  }
}

# --- The join queue, and a dead-letter queue for messages that keep failing ---
resource "aws_sqs_queue" "joins_dlq" {
  name                      = "${local.queue_name}-joins-dlq"
  message_retention_seconds = 4 * 24 * 60 * 60 # four days to look at what went wrong
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "joins" {
  name                       = "${local.queue_name}-joins"
  message_retention_seconds  = 60 * 60 # a join older than an hour is useless: drop it
  visibility_timeout_seconds = 180     # at least 6x the assigner's timeout, as AWS recommends for Lambda
  receive_wait_time_seconds  = 20      # long polling: fewer empty receives while idle
  sqs_managed_sse_enabled    = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.joins_dlq.arn
    maxReceiveCount     = 5
  })
}

# --- The role API Gateway uses to put a join on the queue: SendMessage to this one queue, nothing else ---
data "aws_iam_policy_document" "apigateway_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["apigateway.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "queue_join" {
  statement {
    sid       = "SendJoins"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.joins.arn]
  }
}

resource "aws_iam_role" "queue_join" {
  name                 = "${local.queue_name}-join"
  description          = "API Gateway (primary): sends waiting-room joins to the join queue"
  assume_role_policy   = data.aws_iam_policy_document.apigateway_trust.json
  permissions_boundary = local.boundary_arn
}

resource "aws_iam_role_policy" "queue_join" {
  name   = "queue-join-send"
  role   = aws_iam_role.queue_join.id
  policy = data.aws_iam_policy_document.queue_join.json
}

# --- The assigner and the ticker (primary only) ---
locals {
  queue_workers = {
    assigner = {
      description          = "Waiting-room assigner (primary): join queue -> positions in line"
      memory_size          = 256
      timeout              = 30
      reserved_concurrency = 5
      environment          = { SIGNING_KEY_ID = aws_kms_alias.signing.name } # verifies each join's buyer token
    }
    ticker = {
      description          = "Waiting-room ticker (primary): raises now serving every 2 s while a queue is open"
      memory_size          = 128
      timeout              = 60 # it runs for up to 55 s, then the next minute's run takes over
      reserved_concurrency = 1  # never two at once (the conditional update guards against it as well)
      environment          = { QUEUE_EVENT_IDS = join(",", local.queue_event_ids) }
    }
  }
}

data "archive_file" "queue_worker" {
  for_each    = local.queue_workers
  type        = "zip"
  source_file = "${path.module}/../../../services/ticketing/dist/queue-${each.key}/index.mjs"
  output_path = "${path.module}/../../../services/ticketing/dist/queue-${each.key}.zip"
}

data "aws_iam_policy_document" "queue_worker_base" {
  for_each = local.queue_workers

  statement {
    sid       = "WriteOwnLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["arn:aws:logs:*:${var.account_id}:log-group:/aws/lambda/${local.queue_name}-${each.key}:*"]
  }
  statement {
    sid       = "Tracing"
    actions   = ["xray:PutTraceSegments", "xray:PutTelemetryRecords"]
    resources = ["*"] # X-Ray write APIs don't support resource scoping
  }
  statement {
    sid       = "DecryptEnvironment"
    actions   = ["kms:Decrypt"]
    resources = local.data_key_arns
    condition {
      test     = "StringLike"
      variable = "kms:ViaService"
      values   = ["lambda.*.amazonaws.com"]
    }
  }
  statement {
    sid       = "UseKeyThroughDynamoDB"
    actions   = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = local.data_key_arns
    condition {
      test     = "StringLike"
      variable = "kms:ViaService"
      values   = ["dynamodb.*.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "queue_assigner_access" {
  # Read the head (does this event have a waiting room?), add to the counter, write only-if-new rows
  statement {
    sid       = "AssignPositions"
    actions   = ["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:PutItem"]
    resources = [local.table_arns["queue"]]
  }
  # Verify each join's buyer token: the PUBLIC key only (fetched once per container), never Sign
  statement {
    sid       = "ReadSigningPublicKey"
    actions   = ["kms:GetPublicKey"]
    resources = local.signing_key_arns
  }
  # What Lambda needs to poll the join queue on the assigner's behalf
  statement {
    sid       = "ReadJoinQueue"
    actions   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
    resources = [aws_sqs_queue.joins.arn]
  }
}

data "aws_iam_policy_document" "queue_ticker_access" {
  # Read the head and tail, and raise now serving (a conditional update)
  statement {
    sid       = "RaiseNowServing"
    actions   = ["dynamodb:GetItem", "dynamodb:UpdateItem"]
    resources = [local.table_arns["queue"]]
  }
}

locals {
  queue_worker_extra_policy = {
    assigner = data.aws_iam_policy_document.queue_assigner_access.json
    ticker   = data.aws_iam_policy_document.queue_ticker_access.json
  }
}

data "aws_iam_policy_document" "queue_worker" {
  for_each                = local.queue_workers
  source_policy_documents = [data.aws_iam_policy_document.queue_worker_base[each.key].json, local.queue_worker_extra_policy[each.key]]
}

resource "aws_iam_role" "queue_worker" {
  for_each             = local.queue_workers
  name                 = "${local.queue_name}-${each.key}"
  description          = each.value.description
  assume_role_policy   = data.aws_iam_policy_document.lambda_trust.json
  permissions_boundary = local.boundary_arn
}

resource "aws_iam_role_policy" "queue_worker" {
  for_each = local.queue_workers
  name     = "queue-${each.key}-runtime"
  role     = aws_iam_role.queue_worker[each.key].id
  policy   = data.aws_iam_policy_document.queue_worker[each.key].json
}

resource "aws_cloudwatch_log_group" "queue_worker" {
  #checkov:skip=CKV_AWS_338:30-day retention for a dev environment (cost); production would keep a year
  for_each          = local.queue_workers
  name              = "/aws/lambda/${local.queue_name}-${each.key}"
  retention_in_days = 30
  kms_key_id        = aws_kms_key.data.arn
}

resource "aws_lambda_function" "queue_worker" {
  #checkov:skip=CKV_AWS_116:The assigner is fed by SQS (which has its own dead-letter queue); a failed ticker run is simply replaced by the next minute's
  #checkov:skip=CKV_AWS_117:No VPC needed (DynamoDB and SQS are reached over AWS's endpoints); a VPC would add NAT cost and cold-start time
  #checkov:skip=CKV_AWS_272:Code signing is a hardening item for later
  for_each                       = local.queue_workers
  function_name                  = "${local.queue_name}-${each.key}"
  description                    = each.value.description
  role                           = aws_iam_role.queue_worker[each.key].arn
  runtime                        = "nodejs24.x"
  handler                        = "index.handler"
  architectures                  = ["arm64"]
  filename                       = data.archive_file.queue_worker[each.key].output_path
  source_code_hash               = data.archive_file.queue_worker[each.key].output_base64sha256
  memory_size                    = each.value.memory_size
  timeout                        = each.value.timeout
  reserved_concurrent_executions = each.value.reserved_concurrency
  kms_key_arn                    = aws_kms_key.data.arn

  environment {
    variables = merge(each.value.environment, {
      QUEUE_TABLE = aws_dynamodb_table.this["queue"].name
      REGION_ROLE = "primary"
      APP_VERSION = var.app_version
    })
  }

  tracing_config {
    mode = "Active"
  }

  logging_config {
    log_format = "JSON"
    log_group  = aws_cloudwatch_log_group.queue_worker[each.key].name
  }

  depends_on = [aws_iam_role_policy.queue_worker]
}

# Lambda polls the join queue and hands the assigner up to 10 joins at a time, AS SOON AS they arrive.
# Measured (Day 16): with a batching window (it was 100 joins / 1 s), a quiet queue took ~20 s from join to
# place, every time. AWS documents this: with a batch window and very low traffic, Lambda may wait up to 20 s
# before invoking, even with a window under 20 s. No window = no wait; a batch over 10 needs a window, so 10.
# Only failed messages are retried (ReportBatchItemFailures), and at most 5 batches run at once.
resource "aws_lambda_event_source_mapping" "queue_joins" {
  event_source_arn                   = aws_sqs_queue.joins.arn
  function_name                      = aws_lambda_function.queue_worker["assigner"].arn
  batch_size                         = 10
  maximum_batching_window_in_seconds = 0
  function_response_types            = ["ReportBatchItemFailures"]

  scaling_config {
    maximum_concurrency = 5 # matches the assigner's reserved concurrency, so batches never get throttled
  }
}

# The ticker runs once a minute. With no open queue it returns in a few milliseconds.
resource "aws_cloudwatch_event_rule" "queue_ticker" {
  name                = "${local.queue_name}-ticker"
  description         = "Runs the waiting-room ticker once a minute"
  schedule_expression = "rate(1 minute)"
}

resource "aws_cloudwatch_event_target" "queue_ticker" {
  rule = aws_cloudwatch_event_rule.queue_ticker.name
  arn  = aws_lambda_function.queue_worker["ticker"].arn
}

resource "aws_lambda_permission" "queue_ticker" {
  statement_id  = "AllowEventBridgeTicker"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.queue_worker["ticker"].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.queue_ticker.arn
}

# Anything in the dead-letter queue means joins were lost after 5 attempts: worth knowing at once
resource "aws_cloudwatch_metric_alarm" "queue_joins_dlq" {
  alarm_name          = "${local.queue_name}-joins-dlq"
  alarm_description   = "Waiting-room joins failed 5 times and went to the dead-letter queue: those buyers have no place in line"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.joins_dlq.name }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
}

output "queue_join_queue" {
  value = aws_sqs_queue.joins.name
}

# Jenkins writes this into the site's config.json, so the site and the API always agree
output "admission_required" {
  value = var.admission_required
}