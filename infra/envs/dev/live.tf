# The live seat map (Phase 4): a WebSocket API per region, so browsers see seat changes as they happen.
# 4a: the connection layer. 4b adds the broadcaster (DynamoDB Streams -> push to connected browsers).

locals {
  live_name         = "${local.name}-live"
  connections_table = "${local.name}-connections" # one per region, same name in both
}

data "archive_file" "live" {
  type        = "zip"
  source_file = "${path.module}/../../../services/ticketing/dist/live/index.mjs"
  output_path = "${path.module}/../../../services/ticketing/dist/live.zip"
}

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
}

module "live_primary" {
  source = "../../modules/live-api"
  providers = {
    aws = aws
  }
  name                   = local.live_name
  connections_table_name = local.connections_table
  kms_key_arn            = aws_kms_key.data.arn
  function               = local.live_function["primary"]

  depends_on = [aws_iam_role_policy.live]
}

module "live_secondary" {
  source = "../../modules/live-api"
  providers = {
    aws = aws.secondary
  }
  name                   = local.live_name
  connections_table_name = local.connections_table
  kms_key_arn            = aws_kms_replica_key.data.arn
  function               = local.live_function["standby"]

  depends_on = [aws_iam_role_policy.live]
}

output "live_url_primary" {
  value = module.live_primary.url
}

output "live_url_secondary" {
  value = module.live_secondary.url
}
