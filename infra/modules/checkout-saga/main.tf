# One region's checkout saga: the checkout-steps and payment Lambdas, the Step Functions workflow
# that orchestrates them, the workflow's encrypted execution logs, and the receipts bucket.
terraform {
  required_version = ">= 1.11"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.0"
    }
  }
}

variable "name" {
  description = "Saga name prefix, e.g. ticketrush-dev-checkout (functions: <name>-steps, <name>-payment)"
  type        = string
}

variable "kms_key_arn" {
  description = "This region's copy of the multi-Region data key (logs, environment variables, receipts)"
  type        = string
}

variable "workflow_role_arn" {
  description = "Role the state machine runs as (may invoke only the saga functions)"
  type        = string
}

variable "receipts_bucket_name" {
  description = "Globally unique name for this region's receipts bucket (must start with ticketrush-dev-receipts-)"
  type        = string
}

variable "functions" {
  description = "The two saga functions: steps (reserve/confirm/release/receipt) and payment (charge/refund)"
  type = map(object({
    zip_path             = string
    zip_hash             = string
    role_arn             = string
    environment          = map(string)
    memory_size          = number
    timeout              = number
    reserved_concurrency = number
  }))

  validation {
    condition     = contains(keys(var.functions), "steps") && contains(keys(var.functions), "payment")
    error_message = "functions must contain \"steps\" and \"payment\"."
  }
}

variable "charge_timeout_seconds" {
  description = "How long the workflow waits for a charge before treating it as unknown and compensating"
  type        = number
  default     = 10
}

variable "execution_timeout_seconds" {
  description = "Hard limit for one checkout (must stay below the checkout deadline the holds are extended to)"
  type        = number
  default     = 300
}

# --- Receipts: private, encrypted, TLS-only, versioned, deleted after a year ---
resource "aws_s3_bucket" "receipts" {
  #checkov:skip=CKV_AWS_18:Server access logging is a hardening item for later (CloudTrail data events would cover object access)
  #checkov:skip=CKV_AWS_144:Cross-region replication comes with multi-region failover (Phase 6)
  #checkov:skip=CKV2_AWS_62:No event notifications needed: the workflow writes receipts, nothing reacts to them
  bucket = var.receipts_bucket_name
}

resource "aws_s3_bucket_public_access_block" "receipts" {
  bucket                  = aws_s3_bucket.receipts.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# ACLs disabled: access is controlled only by IAM and the bucket policy
resource "aws_s3_bucket_ownership_controls" "receipts" {
  bucket = aws_s3_bucket.receipts.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_versioning" "receipts" {
  bucket = aws_s3_bucket.receipts.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "receipts" {
  bucket = aws_s3_bucket.receipts.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = var.kms_key_arn
    }
    bucket_key_enabled = true # one data key per bucket instead of a KMS call per object (cheaper, fewer KMS requests)
  }
}

# Receipts are ~300 bytes, so moving them to Standard-IA would cost MORE (IA bills every object as 128 KB):
# keep them in Standard and simply delete them after a year.
# Receipts are ~300 bytes, so moving them to Standard-IA would cost MORE (IA bills every object as 128 KB):
# keep them in Standard and simply delete them after a year.
resource "aws_s3_bucket_lifecycle_configuration" "receipts" {
  bucket = aws_s3_bucket.receipts.id

  rule {
    id     = "expire-receipts"
    status = "Enabled"
    filter {
      prefix = "receipts/"
    }
    expiration {
      days = 365
    }
    noncurrent_version_expiration {
      noncurrent_days = 30
    }
  }

  # Abandoned multipart uploads are billed but invisible in the object list: clean them up anywhere in the bucket
  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }

  depends_on = [aws_s3_bucket_versioning.receipts]
}

# Refuse any request that isn't over TLS
data "aws_iam_policy_document" "receipts_tls_only" {
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.receipts.arn,
      "${aws_s3_bucket.receipts.arn}/*",
    ]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "receipts" {
  bucket = aws_s3_bucket.receipts.id
  policy = data.aws_iam_policy_document.receipts_tls_only.json

  depends_on = [aws_s3_bucket_public_access_block.receipts]
}

# --- The saga functions ---
resource "aws_cloudwatch_log_group" "fn" {
  #checkov:skip=CKV_AWS_338:30-day retention for a dev environment (cost); production would keep a year
  for_each          = var.functions
  name              = "/aws/lambda/${var.name}-${each.key}"
  retention_in_days = 30
  kms_key_id        = var.kms_key_arn
}

resource "aws_lambda_function" "fn" {
  #checkov:skip=CKV_AWS_116:Invoked synchronously by Step Functions, which retries and catches errors itself; an async dead-letter queue doesn't apply
  #checkov:skip=CKV_AWS_117:No VPC needed (DynamoDB and S3 are reached over AWS's endpoints); a VPC would add NAT cost and cold-start time
  #checkov:skip=CKV_AWS_272:Code signing is a hardening item for later
  for_each                       = var.functions
  function_name                  = "${var.name}-${each.key}"
  role                           = each.value.role_arn
  runtime                        = "nodejs24.x"
  handler                        = "index.handler"
  architectures                  = ["arm64"]
  filename                       = each.value.zip_path
  source_code_hash               = each.value.zip_hash
  memory_size                    = each.value.memory_size
  timeout                        = each.value.timeout
  reserved_concurrent_executions = each.value.reserved_concurrency
  kms_key_arn                    = var.kms_key_arn

  environment {
    variables = each.value.environment
  }

  tracing_config {
    mode = "Active"
  }

  logging_config {
    log_format = "JSON"
    log_group  = aws_cloudwatch_log_group.fn[each.key].name
  }
}

resource "aws_cloudwatch_log_group" "workflow" {
  #checkov:skip=CKV_AWS_338:30-day retention for a dev environment (cost); production would keep a year
  name              = "/aws/vendedlogs/states/${var.name}"
  retention_in_days = 30
  kms_key_id        = var.kms_key_arn
}

locals {
  steps_arn   = aws_lambda_function.fn["steps"].arn
  payment_arn = aws_lambda_function.fn["payment"].arn

  # Bad input is never worth retrying
  never_retry = {
    ErrorEquals = ["OrderNotFound", "InvalidCheckoutStep", "InvalidPaymentRequest"]
    MaxAttempts = 0
  }
  # AWS hiccups and DynamoDB transaction conflicts: retry with jittered exponential backoff
  retry_transient = {
    ErrorEquals     = ["Lambda.ServiceException", "Lambda.AWSLambdaException", "Lambda.SdkClientException", "Lambda.TooManyRequestsException", "States.TaskFailed"]
    IntervalSeconds = 1
    MaxAttempts     = 3
    BackoffRate     = 2
    JitterStrategy  = "FULL"
  }
  # Giving money back, and writing the receipt of a completed sale, get more patience
  retry_patient = merge(local.retry_transient, { MaxAttempts = 6 })

  release_task = {
    Type     = "Task"
    Resource = "arn:aws:states:::lambda:invoke"
    Parameters = {
      FunctionName = local.steps_arn
      Payload      = { action = "release", "orderId.$" = "$.orderId", "reason.$" = "$.reason" }
    }
    ResultSelector = { "outcome.$" = "$.Payload.outcome" }
    ResultPath     = "$.release"
    Retry          = [local.never_retry, local.retry_transient]
    Catch          = [{ ErrorEquals = ["States.ALL"], ResultPath = "$.error", Next = "CompensationFailed" }]
  }

  definition = {
    Comment        = "TicketRush checkout saga: reserve -> charge -> confirm -> receipt, with compensation (release, refund) on every failure path before the sale"
    TimeoutSeconds = var.execution_timeout_seconds
    StartAt        = "Reserve"
    States = {
      Reserve = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = local.steps_arn
          Payload      = { action = "reserve", "orderId.$" = "$.orderId" }
        }
        ResultSelector = { "outcome.$" = "$.Payload.outcome" }
        ResultPath     = "$.reserve"
        Retry          = [local.never_retry, local.retry_transient]
        Catch          = [{ ErrorEquals = ["States.ALL"], ResultPath = "$.error", Next = "ReasonReserveError" }]
        Next           = "Reserved?"
      }
      "Reserved?" = {
        Type    = "Choice"
        Choices = [{ Variable = "$.reserve.outcome", StringEquals = "RESERVED", Next = "Charge" }]
        Default = "ReasonHoldLost"
      }

      Charge = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = local.payment_arn
          Payload      = { action = "charge", "orderId.$" = "$.orderId", "amountCents.$" = "$.amountCents", "cardToken.$" = "$.cardToken" }
        }
        TimeoutSeconds = var.charge_timeout_seconds # a timeout is NOT a decline: the outcome is unknown, so compensate with a refund
        ResultSelector = { "status.$" = "$.Payload.status" }
        ResultPath     = "$.charge"
        Retry          = [local.never_retry, local.retry_transient]
        Catch          = [{ ErrorEquals = ["States.ALL"], ResultPath = "$.error", Next = "ReasonPaymentUnknown" }]
        Next           = "Charged?"
      }
      "Charged?" = {
        Type = "Choice"
        Choices = [
          { Variable = "$.charge.status", StringEquals = "CHARGED", Next = "Confirm" },
          { Variable = "$.charge.status", StringEquals = "DECLINED", Next = "ReasonDeclined" },
        ]
        Default = "ReasonPaymentUnknown"
      }

      Confirm = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = local.steps_arn
          Payload      = { action = "confirm", "orderId.$" = "$.orderId" }
        }
        ResultSelector = { "outcome.$" = "$.Payload.outcome" }
        ResultPath     = "$.confirm"
        Retry          = [local.never_retry, local.retry_transient]
        Catch          = [{ ErrorEquals = ["States.ALL"], ResultPath = "$.error", Next = "ReasonConfirmError" }]
        Next           = "Confirmed?"
      }
      "Confirmed?" = {
        Type    = "Choice"
        Choices = [{ Variable = "$.confirm.outcome", StringEquals = "CONFIRMED", Next = "WriteReceipt" }]
        Default = "ReasonSeatLost"
      }

      # The sale is done: write the receipt. Retried patiently, NEVER compensated (the buyer paid and owns the seats).
      WriteReceipt = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = local.steps_arn
          Payload      = { action = "receipt", "orderId.$" = "$.orderId" }
        }
        ResultSelector = { "outcome.$" = "$.Payload.outcome" }
        ResultPath     = "$.receipt"
        Retry          = [local.never_retry, local.retry_patient]
        Catch          = [{ ErrorEquals = ["States.ALL"], ResultPath = "$.error", Next = "ReceiptFailed" }]
        Next           = "OrderConfirmed"
      }

      # Nothing was charged: just give the seats back
      ReasonHoldLost     = { Type = "Pass", Result = "hold_lost", ResultPath = "$.reason", Next = "ReleaseSeats" }
      ReasonReserveError = { Type = "Pass", Result = "reserve_error", ResultPath = "$.reason", Next = "ReleaseSeats" }
      ReasonDeclined     = { Type = "Pass", Result = "payment_declined", ResultPath = "$.reason", Next = "ReleaseSeats" }
      ReleaseSeats       = merge(local.release_task, { Next = "OrderFailedCleanly" })

      # Money may have moved: release FIRST (it refuses if the order was actually confirmed), then refund
      ReasonPaymentUnknown = { Type = "Pass", Result = "payment_error_or_timeout", ResultPath = "$.reason", Next = "ReleaseThenRefund" }
      ReasonConfirmError   = { Type = "Pass", Result = "confirm_error", ResultPath = "$.reason", Next = "ReleaseThenRefund" }
      ReasonSeatLost       = { Type = "Pass", Result = "seat_lost_after_charge", ResultPath = "$.reason", Next = "ReleaseThenRefund" }
      ReleaseThenRefund    = merge(local.release_task, { Next = "SoldAfterAll?" })
      "SoldAfterAll?" = {
        Type    = "Choice"
        Choices = [{ Variable = "$.release.outcome", StringEquals = "CONFIRMED", Next = "WriteReceipt" }]
        Default = "Refund"
      }
      Refund = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = local.payment_arn
          Payload      = { action = "refund", "orderId.$" = "$.orderId" }
        }
        ResultSelector = { "status.$" = "$.Payload.status" }
        ResultPath     = "$.refund"
        Retry          = [local.never_retry, local.retry_patient]
        Catch          = [{ ErrorEquals = ["States.ALL"], ResultPath = "$.error", Next = "CompensationFailed" }]
        Next           = "OrderFailedCleanly"
      }

      OrderConfirmed     = { Type = "Succeed", Comment = "Seats sold, paid for, receipt written" }
      OrderFailedCleanly = { Type = "Succeed", Comment = "Order FAILED, seats released, nothing charged (or refunded/voided)" }
      CompensationFailed = { Type = "Fail", Error = "CompensationFailed", Cause = "Cleanup failed after retries; needs a human (see the execution history)" }
      ReceiptFailed      = { Type = "Fail", Error = "ReceiptFailed", Cause = "The order is CONFIRMED and paid; only the receipt is missing. Re-run the receipt step." }
    }
  }
}

resource "aws_sfn_state_machine" "this" {
  #checkov:skip=CKV_AWS_285:Logging is on (level ALL) but without execution data, to keep payment details out of logs; full step input/output stays in each execution's history
  name       = var.name
  role_arn   = var.workflow_role_arn
  type       = "STANDARD" # exactly-once steps, long-running, full visual history per order
  definition = jsonencode(local.definition)

  logging_configuration {
    log_destination        = "${aws_cloudwatch_log_group.workflow.arn}:*"
    include_execution_data = false # keep order/payment data out of the logs
    level                  = "ALL"
  }

  tracing_configuration {
    enabled = true
  }
}

output "state_machine_arn" {
  value = aws_sfn_state_machine.this.arn
}

output "receipts_bucket" {
  value = aws_s3_bucket.receipts.bucket
}