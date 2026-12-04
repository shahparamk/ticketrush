# One region's live seat-map connection layer: a WebSocket API ($connect / $disconnect / $default),
# the Lambda behind it, and a per-region connections table (connections exist only in the region they opened in).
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
  description = "Name prefix, e.g. ticketrush-dev-live (API: <name>-api, function: <name>)"
  type        = string
}

variable "connections_table_name" {
  description = "Per-region connections table, e.g. ticketrush-dev-connections"
  type        = string
}

variable "kms_key_arn" {
  description = "This region's copy of the multi-Region data key"
  type        = string
}

variable "function" {
  description = "The live Lambda (connect / disconnect / keep-alive)"
  type = object({
    zip_path             = string
    zip_hash             = string
    role_arn             = string
    environment          = map(string)
    reserved_concurrency = number
  })
}

variable "throttle_rate_limit" {
  description = "Messages per second the stage accepts"
  type        = number
  default     = 50
}

variable "throttle_burst_limit" {
  description = "Burst of messages the stage accepts"
  type        = number
  default     = 100
}

# --- Who is watching which event: one row per open connection ---
resource "aws_dynamodb_table" "connections" {
  #checkov:skip=CKV_AWS_28:Rows are ephemeral (open WebSocket connections, 2-hour TTL); there is nothing to restore after an incident
  name         = var.connections_table_name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "connectionId"

  attribute {
    name = "connectionId"
    type = "S"
  }
  attribute {
    name = "eventId"
    type = "S"
  }

  # The broadcaster asks "who watches event X?": keys only, nothing else is needed
  global_secondary_index {
    name            = "byEvent"
    hash_key        = "eventId"
    projection_type = "KEYS_ONLY"
  }

  # Deleted automatically even if $disconnect never arrives (API Gateway closes connections after 2 hours)
  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  server_side_encryption {
    enabled     = true
    kms_key_arn = var.kms_key_arn
  }
}

# --- The Lambda ---
resource "aws_cloudwatch_log_group" "fn" {
  #checkov:skip=CKV_AWS_338:30-day retention for a dev environment (cost); production would keep a year
  name              = "/aws/lambda/${var.name}"
  retention_in_days = 30
  kms_key_id        = var.kms_key_arn
}

resource "aws_lambda_function" "fn" {
  #checkov:skip=CKV_AWS_116:Invoked synchronously by API Gateway; an async dead-letter queue doesn't apply
  #checkov:skip=CKV_AWS_117:No VPC needed (DynamoDB is reached over AWS's endpoints); a VPC would add NAT cost and cold-start time
  #checkov:skip=CKV_AWS_272:Code signing is a hardening item for later
  function_name                  = var.name
  role                           = var.function.role_arn
  runtime                        = "nodejs24.x"
  handler                        = "index.handler"
  architectures                  = ["arm64"]
  filename                       = var.function.zip_path
  source_code_hash               = var.function.zip_hash
  memory_size                    = 256
  timeout                        = 10
  reserved_concurrent_executions = var.function.reserved_concurrency
  kms_key_arn                    = var.kms_key_arn

  environment {
    variables = var.function.environment
  }

  tracing_config {
    mode = "Active"
  }

  logging_config {
    log_format = "JSON"
    log_group  = aws_cloudwatch_log_group.fn.name
  }
}

# --- The WebSocket API ---
resource "aws_apigatewayv2_api" "this" {
  name                       = "${var.name}-api"
  protocol_type              = "WEBSOCKET"
  route_selection_expression = "$request.body.action"
  description                = "Live seat map: browsers connect per event; seat changes are pushed to them"
}

resource "aws_apigatewayv2_integration" "fn" {
  api_id             = aws_apigatewayv2_api.this.id
  integration_type   = "AWS_PROXY"
  integration_uri    = aws_lambda_function.fn.invoke_arn
  integration_method = "POST"
}

resource "aws_apigatewayv2_route" "this" {
  #checkov:skip=CKV_AWS_309:Watching the seat map is public, like GET /seats; $connect validates the event ID and the messages carry no holder data
  for_each  = toset(["$connect", "$disconnect", "$default"])
  api_id    = aws_apigatewayv2_api.this.id
  route_key = each.key
  target    = "integrations/${aws_apigatewayv2_integration.fn.id}"
}

resource "aws_apigatewayv2_stage" "dev" {
  #checkov:skip=CKV_AWS_76:WebSocket access logs need the account-wide API Gateway CloudWatch role (an account setting, added later); the live Lambda logs every connect, refusal and disconnect
  #checkov:skip=CKV2_AWS_51:Client certificates authenticate API Gateway to an HTTP backend; this API only invokes a Lambda (authorized by IAM)
  api_id      = aws_apigatewayv2_api.this.id
  name        = "dev"
  auto_deploy = true

  default_route_settings {
    throttling_rate_limit  = var.throttle_rate_limit
    throttling_burst_limit = var.throttle_burst_limit
  }
}

resource "aws_lambda_permission" "api" {
  statement_id  = "AllowApiGatewayInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.this.execution_arn}/*/*"
}

output "url" {
  description = "wss:// URL browsers connect to (add ?eventId=...)"
  value       = aws_apigatewayv2_stage.dev.invoke_url
}

output "execution_arn" {
  description = "For the broadcaster's execute-api:ManageConnections permission (4b)"
  value       = aws_apigatewayv2_api.this.execution_arn
}

output "connections_table" {
  value = aws_dynamodb_table.connections.name
}
