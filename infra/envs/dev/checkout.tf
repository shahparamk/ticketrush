# The checkout saga (Phase 3): checkout-steps + payment Lambdas orchestrated by Step Functions, in both regions,
# plus one private receipts bucket per region. The standby's checkout API refuses new orders, exactly like holds.

locals {
  saga_name = "${local.name}-checkout"
  saga_fns  = toset(["steps", "payment"])
  saga_dist = { steps = "checkout", payment = "payment" } # bundle folder for each function

  # Bucket names are global: the account ID and region make them unique (computed here, never in the repo)
  saga_receipts_bucket = {
    primary = "${local.name}-receipts-${var.account_id}-us-east-1"
    standby = "${local.name}-receipts-${var.account_id}-us-west-2"
  }
}

data "archive_file" "saga" {
  for_each    = local.saga_fns
  type        = "zip"
  source_file = "${path.module}/../../../services/ticketing/dist/${local.saga_dist[each.key]}/index.mjs"
  output_path = "${path.module}/../../../services/ticketing/dist/saga-${each.key}.zip"
}

# --- Function roles: own logs, tracing, environment decryption, plus each function's own data ---
data "aws_iam_policy_document" "saga_base" {
  for_each = local.saga_fns

  statement {
    sid       = "WriteOwnLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["arn:aws:logs:*:${var.account_id}:log-group:/aws/lambda/${local.saga_name}-${each.key}:*"]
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
}

data "aws_iam_policy_document" "saga_steps_access" {
  # Item-level conditional updates on the three tables the steps touch; no Scan, no Delete
  statement {
    sid       = "CheckoutTransactions"
    actions   = ["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:ConditionCheckItem"]
    resources = [local.table_arns["seats"], local.table_arns["buyers"], local.table_arns["orders"]]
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
  # Write receipts (object writes under receipts/ only: no reads, no deletes, no bucket settings)
  statement {
    sid       = "WriteReceipts"
    actions   = ["s3:PutObject"]
    resources = [for b in values(local.saga_receipts_bucket) : "arn:aws:s3:::${b}/receipts/*"]
  }
  # The receipts buckets encrypt with our KMS key; writing needs it, but only through S3
  statement {
    sid       = "UseKeyThroughS3"
    actions   = ["kms:GenerateDataKey", "kms:Decrypt"]
    resources = local.data_key_arns
    condition {
      test     = "StringLike"
      variable = "kms:ViaService"
      values   = ["s3.*.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "saga_payment_access" {
  # The mock provider touches ONLY its own ledger
  statement {
    sid       = "PaymentLedger"
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"]
    resources = [local.table_arns["payments"]]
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

locals {
  saga_extra_policy = {
    steps   = data.aws_iam_policy_document.saga_steps_access.json
    payment = data.aws_iam_policy_document.saga_payment_access.json
  }
}

data "aws_iam_policy_document" "saga" {
  for_each                = local.saga_fns
  source_policy_documents = [data.aws_iam_policy_document.saga_base[each.key].json, local.saga_extra_policy[each.key]]
}

resource "aws_iam_role" "saga" {
  for_each             = local.saga_fns
  name                 = "${local.saga_name}-${each.key}"
  description          = "Checkout saga ${each.key} Lambda (both regions)"
  assume_role_policy   = data.aws_iam_policy_document.lambda_trust.json
  permissions_boundary = local.boundary_arn
}

resource "aws_iam_role_policy" "saga" {
  for_each = local.saga_fns
  name     = "saga-${each.key}-runtime"
  role     = aws_iam_role.saga[each.key].id
  policy   = data.aws_iam_policy_document.saga[each.key].json
}

# --- The workflow's role: invoke the two saga functions, deliver logs, trace. Nothing else. ---
data "aws_iam_policy_document" "states_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["states.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [var.account_id]
    }
  }
}

data "aws_iam_policy_document" "saga_workflow" {
  #checkov:skip=CKV_AWS_111:Log delivery and X-Ray actions don't support resource scoping (AWS limitation)
  #checkov:skip=CKV_AWS_356:Log delivery and X-Ray actions don't support resource scoping (AWS limitation)
  statement {
    sid     = "InvokeSagaFunctions"
    actions = ["lambda:InvokeFunction"]
    resources = [
      "arn:aws:lambda:*:${var.account_id}:function:${local.saga_name}-*",
      "arn:aws:lambda:*:${var.account_id}:function:${local.saga_name}-*:*",
    ]
  }
  statement {
    sid       = "DeliverExecutionLogs"
    actions   = ["logs:CreateLogDelivery", "logs:GetLogDelivery", "logs:UpdateLogDelivery", "logs:DeleteLogDelivery", "logs:ListLogDeliveries", "logs:PutResourcePolicy", "logs:DescribeResourcePolicies", "logs:DescribeLogGroups"]
    resources = ["*"]
  }
  statement {
    sid       = "Tracing"
    actions   = ["xray:PutTraceSegments", "xray:PutTelemetryRecords", "xray:GetSamplingRules", "xray:GetSamplingTargets"]
    resources = ["*"]
  }
}

resource "aws_iam_role" "saga_workflow" {
  name                 = "${local.saga_name}-workflow"
  description          = "Checkout saga state machine (both regions): may invoke only the saga functions"
  assume_role_policy   = data.aws_iam_policy_document.states_trust.json
  permissions_boundary = local.boundary_arn
}

resource "aws_iam_role_policy" "saga_workflow" {
  name   = "saga-workflow-runtime"
  role   = aws_iam_role.saga_workflow.id
  policy = data.aws_iam_policy_document.saga_workflow.json
}

# --- The same saga in both regions ---
locals {
  saga_functions = {
    for region_role in ["primary", "standby"] : region_role => {
      steps = {
        zip_path             = data.archive_file.saga["steps"].output_path
        zip_hash             = data.archive_file.saga["steps"].output_base64sha256
        role_arn             = aws_iam_role.saga["steps"].arn
        memory_size          = 256
        timeout              = 10
        reserved_concurrency = 50
        environment = {
          SEATS_TABLE     = aws_dynamodb_table.this["seats"].name
          BUYERS_TABLE    = aws_dynamodb_table.this["buyers"].name
          ORDERS_TABLE    = aws_dynamodb_table.this["orders"].name
          RECEIPTS_BUCKET = local.saga_receipts_bucket[region_role] # each region writes to its own bucket
          REGION_ROLE     = region_role
          APP_VERSION     = var.app_version
        }
      }
      payment = {
        zip_path             = data.archive_file.saga["payment"].output_path
        zip_hash             = data.archive_file.saga["payment"].output_base64sha256
        role_arn             = aws_iam_role.saga["payment"].arn
        memory_size          = 256
        timeout              = 20 # longer than tok_slow (15 s), so a slow charge really finishes AFTER the workflow gave up
        reserved_concurrency = 50
        environment = {
          PAYMENTS_TABLE       = aws_dynamodb_table.this["payments"].name
          PAYMENT_FAILURE_RATE = "0.2"
          PAYMENT_SLOW_MS      = "15000"
          REGION_ROLE          = region_role
          APP_VERSION          = var.app_version
        }
      }
    }
  }
}

module "checkout_primary" {
  source = "../../modules/checkout-saga"
  providers = {
    aws = aws
  }
  name                 = local.saga_name
  kms_key_arn          = aws_kms_key.data.arn
  workflow_role_arn    = aws_iam_role.saga_workflow.arn
  receipts_bucket_name = local.saga_receipts_bucket["primary"]
  functions            = local.saga_functions["primary"]

  depends_on = [aws_iam_role_policy.saga, aws_iam_role_policy.saga_workflow]
}

module "checkout_secondary" {
  source = "../../modules/checkout-saga"
  providers = {
    aws = aws.secondary
  }
  name                 = local.saga_name
  kms_key_arn          = aws_kms_replica_key.data.arn
  workflow_role_arn    = aws_iam_role.saga_workflow.arn
  receipts_bucket_name = local.saga_receipts_bucket["standby"]
  functions            = local.saga_functions["standby"]

  depends_on = [aws_iam_role_policy.saga, aws_iam_role_policy.saga_workflow]
}

output "checkout_state_machine_primary" {
  value = module.checkout_primary.state_machine_arn
}

output "checkout_state_machine_secondary" {
  value = module.checkout_secondary.state_machine_arn
}

output "receipts_bucket_primary" {
  value = module.checkout_primary.receipts_bucket
}