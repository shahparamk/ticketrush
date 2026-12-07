# One region's live seat map: a WebSocket API ($connect / $disconnect / $default), the Lambda behind it,
# a per-region connections table, and the broadcaster that pushes this region's seat changes to viewers.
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
  description = "Name prefix, e.g. ticketrush-dev-live (API: <name>-api, functions: <name>, <name-prefix>-broadcast)"
  type        = string
}

variable "broadcast_name" {
  description = "Broadcaster function name, e.g. ticketrush-dev-broadcast"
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

variable "seats_stream_arn" {
  description = "This region's seats table stream (the primary table's, or the replica's)"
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

variable "broadcaster" {
  description = "The broadcaster Lambda (seats stream -> push to viewers); WS_ENDPOINT is added here"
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

# --- The connect / disconnect Lambda ---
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

# --- The broadcaster: this region's seats stream -> push to this region's viewers ---
locals {
  # The @connections API is reached over HTTPS at the same host and stage as the wss:// URL
  ws_endpoint = replace(aws_apigatewayv2_stage.dev.invoke_url, "wss://", "https://")
}

resource "aws_cloudwatch_log_group" "broadcast" {
  #checkov:skip=CKV_AWS_338:30-day retention for a dev environment (cost); production would keep a year
  name              = "/aws/lambda/${var.broadcast_name}"
  retention_in_days = 30
  kms_key_id        = var.kms_key_arn
}

resource "aws_lambda_function" "broadcast" {
  #checkov:skip=CKV_AWS_116:Invoked by a stream event source mapping, which retries and splits failing batches itself; an async dead-letter queue doesn't apply
  #checkov:skip=CKV_AWS_117:No VPC needed (DynamoDB and API Gateway are reached over AWS's endpoints); a VPC would add NAT cost and cold-start time
  #checkov:skip=CKV_AWS_272:Code signing is a hardening item for later
  function_name                  = var.broadcast_name
  role                           = var.broadcaster.role_arn
  runtime                        = "nodejs24.x"
  handler                        = "index.handler"
  architectures                  = ["arm64"]
  filename                       = var.broadcaster.zip_path
  source_code_hash               = var.broadcaster.zip_hash
  memory_size                    = 256
  timeout                        = 30
  reserved_concurrent_executions = var.broadcaster.reserved_concurrency
  kms_key_arn                    = var.kms_key_arn

  environment {
    variables = merge(var.broadcaster.environment, { WS_ENDPOINT = local.ws_endpoint })
  }

  tracing_config {
    mode = "Active"
  }

  logging_config {
    log_format = "JSON"
    log_group  = aws_cloudwatch_log_group.broadcast.name
  }
}

resource "aws_lambda_event_source_mapping" "seats" {
  event_source_arn                   = var.seats_stream_arn
  function_name                      = aws_lambda_function.broadcast.arn
  starting_position                  = "LATEST"
  batch_size                         = 100
  maximum_batching_window_in_seconds = 0 # no extra wait: the stream is polled several times a second anyway
  maximum_retry_attempts             = 2 # a failing batch is retried, then split in half to isolate a bad record
  bisect_batch_on_function_error     = true
  maximum_record_age_in_seconds      = 60 # a seat update older than a minute is worse than none (browsers reload the map)

  # Only inserts and updates can change what a viewer sees; the code then keeps only real status changes
  filter_criteria {
    filter {
      pattern = jsonencode({ eventName = ["INSERT", "MODIFY"] })
    }
  }
}

output "url" {
  description = "wss:// URL browsers connect to (add ?eventId=...)"
  value       = aws_apigatewayv2_stage.dev.invoke_url
}

output "execution_arn" {
  description = "For the broadcaster's execute-api:ManageConnections permission"
  value       = aws_apigatewayv2_api.this.execution_arn
}

output "connections_table" {
  value = aws_dynamodb_table.connections.name
}