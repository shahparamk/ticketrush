# The live seat map (Phase 4): a WebSocket API per region, so browsers see seat changes as they happen.
# 4a: the connection layer. 4b: the broadcaster (this region's seats stream -> push to this region's viewers).

locals {
  live_name         = "${local.name}-live"
  broadcast_name    = "${local.name}-broadcast"
  connections_table = "${local.name}-connections" # one per region, same name in both
}

data "archive_file" "live" {
  type        = "zip"
  source_file = "${path.module}/../../../services/ticketing/dist/live/index.mjs"
  output_path = "${path.module}/../../../services/ticketing/dist/live.zip"
}

data "archive_file" "broadcast" {
  type        = "zip"
  source_file = "${path.module}/../../../services/ticketing/dist/broadcast/index.mjs"
  output_path = "${path.module}/../../../services/ticketing/dist/broadcast.zip"
}

# --- The connect / disconnect Lambda's role ---
data "aws_iam_policy_document" "live" {
  statement {
    sid       = "WriteOwnLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["arn:aws:logs:*:${var.account_id}:log-group:/aws/lambda/${local.live_name}:*"]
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
  # Record and forget connections: put and delete rows in the connections table, nothing else
  statement {
    sid       = "TrackConnections"
    actions   = ["dynamodb:PutItem", "dynamodb:DeleteItem"]
    resources = ["arn:aws:dynamodb:*:${var.account_id}:table/${local.connections_table}"]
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

resource "aws_iam_role" "live" {
  name                 = local.live_name
  description          = "Live seat-map WebSocket Lambda (both regions): tracks connections"
  assume_role_policy   = data.aws_iam_policy_document.lambda_trust.json
  permissions_boundary = local.boundary_arn
}

resource "aws_iam_role_policy" "live" {
  name   = "live-runtime"
  role   = aws_iam_role.live.id
  policy = data.aws_iam_policy_document.live.json
}

# --- The broadcaster's role, in two parts ---
# (1) read: the seats stream and the connections table. This exists BEFORE the stream link is created,
#     because Lambda checks the role can read the stream when the link is made.
data "aws_iam_policy_document" "broadcast_read" {
  statement {
    sid       = "WriteOwnLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["arn:aws:logs:*:${var.account_id}:log-group:/aws/lambda/${local.broadcast_name}:*"]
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
  # The seats table's stream (in both regions: the primary table's and the replica's)
  statement {
    sid       = "ReadSeatsStream"
    actions   = ["dynamodb:DescribeStream", "dynamodb:GetRecords", "dynamodb:GetShardIterator", "dynamodb:ListStreams"]
    resources = ["${local.table_arns["seats"]}/stream/*"]
  }
  # Who watches an event (the keys-only index), and forgetting viewers who have left
  statement {
    sid     = "FindAndForgetViewers"
    actions = ["dynamodb:Query", "dynamodb:DeleteItem"]
    resources = [
      "arn:aws:dynamodb:*:${var.account_id}:table/${local.connections_table}",
      "arn:aws:dynamodb:*:${var.account_id}:table/${local.connections_table}/index/byEvent",
    ]
  }
  statement {
    sid       = "UseKeyThroughDynamoDB"
    actions   = ["kms:Decrypt", "kms:DescribeKey"]
    resources = local.data_key_arns
    condition {
      test     = "StringLike"
      variable = "kms:ViaService"
      values   = ["dynamodb.*.amazonaws.com"]
    }
  }
}

# (2) push: to exactly our two WebSocket APIs (their ARNs come from the modules, so this is attached after them)
data "aws_iam_policy_document" "broadcast_push" {
  statement {
    sid     = "PushToViewers"
    actions = ["execute-api:ManageConnections"]
    resources = [
      "${module.live_primary.execution_arn}/dev/POST/@connections/*",
      "${module.live_secondary.execution_arn}/dev/POST/@connections/*",
    ]
  }
}

resource "aws_iam_role" "broadcast" {
  name                 = local.broadcast_name
  description          = "Live seat-map broadcaster (both regions): seats stream -> push to connected browsers"
  assume_role_policy   = data.aws_iam_policy_document.lambda_trust.json
  permissions_boundary = local.boundary_arn
}

resource "aws_iam_role_policy" "broadcast_read" {
  name   = "broadcast-read"
  role   = aws_iam_role.broadcast.id
  policy = data.aws_iam_policy_document.broadcast_read.json
}

resource "aws_iam_role_policy" "broadcast_push" {
  name   = "broadcast-push"
  role   = aws_iam_role.broadcast.id
  policy = data.aws_iam_policy_document.broadcast_push.json
}

# --- The same live seat map in both regions ---
locals {
  live_function = {
    for region_role in ["primary", "standby"] : region_role => {
      zip_path             = data.archive_file.live.output_path
      zip_hash             = data.archive_file.live.output_base64sha256
      role_arn             = aws_iam_role.live.arn
      reserved_concurrency = 10
      environment = {
        CONNECTIONS_TABLE = local.connections_table
        REGION_ROLE       = region_role
        APP_VERSION       = var.app_version
      }
    }
  }
  live_broadcaster = {
    for region_role in ["primary", "standby"] : region_role => {
      zip_path             = data.archive_file.broadcast.output_path
      zip_hash             = data.archive_file.broadcast.output_base64sha256
      role_arn             = aws_iam_role.broadcast.arn
      reserved_concurrency = 10
      environment = {
        CONNECTIONS_TABLE = local.connections_table
        REGION_ROLE       = region_role
        APP_VERSION       = var.app_version
      }
    }
  }
}

module "live_primary" {
  source = "../../modules/live-api"
  providers = {
    aws = aws
  }
  name                   = local.live_name
  broadcast_name         = local.broadcast_name
  connections_table_name = local.connections_table
  kms_key_arn            = aws_kms_key.data.arn
  seats_stream_arn       = aws_dynamodb_table.this["seats"].stream_arn
  function               = local.live_function["primary"]
  broadcaster            = local.live_broadcaster["primary"]

  depends_on = [aws_iam_role_policy.live, aws_iam_role_policy.broadcast_read]
}

module "live_secondary" {
  source = "../../modules/live-api"
  providers = {
    aws = aws.secondary
  }
  name                   = local.live_name
  broadcast_name         = local.broadcast_name
  connections_table_name = local.connections_table
  kms_key_arn            = aws_kms_replica_key.data.arn
  seats_stream_arn       = one(aws_dynamodb_table.this["seats"].replica[*].stream_arn) # the us-west-2 replica's own stream
  function               = local.live_function["standby"]
  broadcaster            = local.live_broadcaster["standby"]

  depends_on = [aws_iam_role_policy.live, aws_iam_role_policy.broadcast_read]
}

output "live_url_primary" {
  value = module.live_primary.url
}

output "live_url_secondary" {
  value = module.live_secondary.url
}