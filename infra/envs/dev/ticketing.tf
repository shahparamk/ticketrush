# The TicketRush ticketing API: one function per concern, each with only the permissions it needs.
#   read:       event details + seat map (DynamoDB read)
#   session:    issues buyer tokens (KMS Sign) and serves GET /me
#   authorizer: verifies buyer tokens (KMS GetPublicKey only)
#   hold:       holds/releases seats (conditional transactions on seats, buyers, idempotency)
#   orders:     checkout (creates the order, starts the checkout saga) and order status
#   queue:      the waiting room's status, a buyer's place in line, and admission passes (KMS Sign)

# Origins allowed to call the API from a browser: the buyer site, and the local dev server (dev only)
locals {
  site_origins = ["https://tickets.paramshah.tech", "http://localhost:5173"]
}

locals {
  ticketing_name = "${local.name}-ticketing"
  ticketing_fns  = toset(["read", "session", "authorizer", "hold", "orders", "queue"])

  table_arns = {
    for k, t in aws_dynamodb_table.this : k => "arn:aws:dynamodb:*:${var.account_id}:table/${t.name}"
  }
  data_key_arns    = [aws_kms_key.data.arn, aws_kms_replica_key.data.arn]
  signing_key_arns = [aws_kms_key.signing.arn, aws_kms_replica_key.signing.arn]

  hold_routes = [
    "POST /events/{eventId}/seats/{seatId}/hold",
    "DELETE /events/{eventId}/seats/{seatId}/hold",
  ]
  order_routes = [
    "POST /orders",
    "GET /orders/{orderId}",
  ]
  # The waiting room (Phase 5). Joining is a separate route that goes straight to SQS (queue.tf, primary only).
  queue_status_route = "GET /events/{eventId}/queue"
  queue_buyer_routes = [
    "GET /events/{eventId}/queue/me",
    "POST /events/{eventId}/queue/admit",
  ]
  # With the switch on, these need an admission pass as well as a buyer token (the same list as PASS_ROUTES in
  # services/ticketing/src/handlers/authorizer.ts, which checks the pass itself)
  pass_routes = var.admission_required ? ["POST /events/{eventId}/seats/{seatId}/hold", "POST /orders"] : []

  ticketing_role_descriptions = {
    read       = "Ticketing read Lambda (both regions): read-only access to events and seats"
    session    = "Ticketing session Lambda (both regions): signs buyer tokens with KMS"
    authorizer = "Ticketing authorizer Lambda (both regions): verifies buyer tokens with the KMS public key"
    hold       = "Ticketing hold Lambda (both regions): conditional writes to seats, buyers and idempotency"
    orders     = "Ticketing orders Lambda (both regions): creates orders and starts the checkout saga"
    queue      = "Ticketing queue Lambda (both regions): waiting-room status, places in line, admission passes (KMS Sign)"
  }
}

# One zip per function, from the bundles built by `npm run build`
data "archive_file" "ticketing" {
  for_each    = local.ticketing_fns
  type        = "zip"
  source_file = "${path.module}/../../../services/ticketing/dist/${each.key}/index.mjs"
  output_path = "${path.module}/../../../services/ticketing/dist/${each.key}.zip"
}

# --- Permissions every function gets: its own logs, tracing, and decrypting its environment ---
data "aws_iam_policy_document" "ticketing_base" {
  for_each = local.ticketing_fns

  statement {
    sid       = "WriteOwnLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["arn:aws:logs:*:${var.account_id}:log-group:/aws/lambda/${local.ticketing_name}-${each.key}:*"]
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

# --- What each function needs beyond the base ---
data "aws_iam_policy_document" "ticketing_read_access" {
  statement {
    sid       = "ReadEventsAndSeats"
    actions   = ["dynamodb:GetItem", "dynamodb:Query"]
    resources = [local.table_arns["events"], local.table_arns["seats"]]
  }
  # The tables are encrypted with our KMS key; reads need it, but only through DynamoDB
  statement {
    sid       = "DecryptThroughDynamoDB"
    actions   = ["kms:Decrypt", "kms:DescribeKey"]
    resources = local.data_key_arns
    condition {
      test     = "StringLike"
      variable = "kms:ViaService"
      values   = ["dynamodb.*.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "ticketing_sign" {
  statement {
    sid       = "SignBuyerTokens"
    actions   = ["kms:Sign"]
    resources = local.signing_key_arns
  }
}

data "aws_iam_policy_document" "ticketing_verify" {
  statement {
    sid       = "ReadSigningPublicKey"
    actions   = ["kms:GetPublicKey"]
    resources = local.signing_key_arns
  }
}

data "aws_iam_policy_document" "ticketing_hold_access" {
  # Item-level reads and conditional writes only: no Scan, no DeleteItem, no table changes.
  # (TransactWriteItems has no IAM action of its own; it needs the per-item actions below.)
  statement {
    sid       = "HoldTransactions"
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:ConditionCheckItem"]
    resources = [local.table_arns["seats"], local.table_arns["buyers"], local.table_arns["idempotency"]]
  }
  # Counting the seats left (for SOLD_OUT): a Query on the seats table only
  statement {
    sid       = "CountSeatsLeft"
    actions   = ["dynamodb:Query"]
    resources = [local.table_arns["seats"]]
  }
  # Writing to KMS-encrypted tables needs the key, but only through DynamoDB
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

data "aws_iam_policy_document" "ticketing_orders_access" {
  # Create orders (only-if-new) and read them back
  statement {
    sid       = "Orders"
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem"]
    resources = [local.table_arns["orders"]]
  }
  # Check the buyer really holds the seats (read only)
  statement {
    sid       = "ReadSeats"
    actions   = ["dynamodb:GetItem"]
    resources = [local.table_arns["seats"]]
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
  # Start the checkout saga: these two state machines and nothing else
  statement {
    sid       = "StartCheckout"
    actions   = ["states:StartExecution"]
    resources = [module.checkout_primary.state_machine_arn, module.checkout_secondary.state_machine_arn]
  }
}

data "aws_iam_policy_document" "ticketing_queue_access" {
  # Read the line (head, tail, a buyer's row) and record a buyer's first admission: item-level only
  statement {
    sid       = "QueueReadAndAdmit"
    actions   = ["dynamodb:GetItem", "dynamodb:UpdateItem"]
    resources = [local.table_arns["queue"]]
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
  # Sign admission passes with the buyer-token key (a different audience, so a pass is never a token)
  statement {
    sid       = "SignAdmissionPasses"
    actions   = ["kms:Sign"]
    resources = local.signing_key_arns
  }
}

locals {
  ticketing_extra_policy = {
    read       = data.aws_iam_policy_document.ticketing_read_access.json
    session    = data.aws_iam_policy_document.ticketing_sign.json
    authorizer = data.aws_iam_policy_document.ticketing_verify.json
    hold       = data.aws_iam_policy_document.ticketing_hold_access.json
    orders     = data.aws_iam_policy_document.ticketing_orders_access.json
    queue      = data.aws_iam_policy_document.ticketing_queue_access.json
  }
}

data "aws_iam_policy_document" "ticketing" {
  for_each                = local.ticketing_fns
  source_policy_documents = [data.aws_iam_policy_document.ticketing_base[each.key].json, local.ticketing_extra_policy[each.key]]
}

# --- One role per function, all capped by the permissions boundary ---
resource "aws_iam_role" "ticketing" {
  for_each             = local.ticketing_fns
  name                 = "${local.ticketing_name}-${each.key}"
  description          = local.ticketing_role_descriptions[each.key]
  assume_role_policy   = data.aws_iam_policy_document.lambda_trust.json
  permissions_boundary = local.boundary_arn
}

resource "aws_iam_role_policy" "ticketing" {
  for_each = local.ticketing_fns
  name     = "ticketing-${each.key}-runtime"
  role     = aws_iam_role.ticketing[each.key].id
  policy   = data.aws_iam_policy_document.ticketing[each.key].json
}

# The read role already exists under its old name in the code: rename it in state, don't recreate it
moved {
  from = aws_iam_role.ticketing_read
  to   = aws_iam_role.ticketing["read"]
}

moved {
  from = aws_iam_role_policy.ticketing_read
  to   = aws_iam_role_policy.ticketing["read"]
}

# The same functions in both regions; only the region role, keys and state machine differ.
# Reserved concurrency is a CEILING, not a cost (Lambda bills per use). Per region the account has 1,000 and
# AWS keeps at least 100 unreserved: 10 (hello) + 20 + 20 + 400 + 300 + 20 (orders) + 100 (saga) + 20 (queue)
# = 890; the primary also runs the queue assigner (5) and ticker (1): 896, leaving 104 free there.
locals {
  ticketing_functions = {
    for region_role in ["primary", "standby"] : region_role => {
      read = {
        zip_path             = data.archive_file.ticketing["read"].output_path
        zip_hash             = data.archive_file.ticketing["read"].output_base64sha256
        role_arn             = aws_iam_role.ticketing["read"].arn
        routes               = ["GET /events/{eventId}", "GET /events/{eventId}/seats"]
        memory_size          = 256
        timeout              = 10
        reserved_concurrency = 20
        environment = {
          EVENTS_TABLE = aws_dynamodb_table.this["events"].name
          SEATS_TABLE  = aws_dynamodb_table.this["seats"].name
          REGION_ROLE  = region_role
          APP_VERSION  = var.app_version
        }
      }
      session = {
        zip_path             = data.archive_file.ticketing["session"].output_path
        zip_hash             = data.archive_file.ticketing["session"].output_base64sha256
        role_arn             = aws_iam_role.ticketing["session"].arn
        routes               = ["POST /session", "GET /me"]
        memory_size          = 256
        timeout              = 10
        reserved_concurrency = 20
        environment = {
          SIGNING_KEY_ID = aws_kms_alias.signing.name # the alias has the same name in both regions
          REGION_ROLE    = region_role
          APP_VERSION    = var.app_version
        }
      }
      authorizer = {
        zip_path    = data.archive_file.ticketing["authorizer"].output_path
        zip_hash    = data.archive_file.ticketing["authorizer"].output_base64sha256
        role_arn    = aws_iam_role.ticketing["authorizer"].arn
        routes      = []
        memory_size = 256
        timeout     = 5
        # Measured in rush 2: 2,127 throttles at a ceiling of 200 (every rush buyer brings a NEW token,
        # so the 60 s cache can't help, and a throttled authorizer caches nothing, so retries re-invoke it)
        reserved_concurrency = 400
        environment = {
          SIGNING_KEY_ID     = aws_kms_alias.signing.name
          ADMISSION_REQUIRED = tostring(var.admission_required) # the waiting-room switch (queue.tf)
          REGION_ROLE        = region_role
          APP_VERSION        = var.app_version
        }
      }
      hold = {
        zip_path    = data.archive_file.ticketing["hold"].output_path
        zip_hash    = data.archive_file.ticketing["hold"].output_base64sha256
        role_arn    = aws_iam_role.ticketing["hold"].arn
        routes      = local.hold_routes
        memory_size = 256
        timeout     = 10
        # Measured in rush 2: 1,232 throttles at 200; in-flight requests = rate x duration, and cold
        # containers take up to ~1 s, so 300/s needs room for ~300 at the start of a rush
        reserved_concurrency = 300
        environment = {
          SEATS_TABLE        = aws_dynamodb_table.this["seats"].name
          BUYERS_TABLE       = aws_dynamodb_table.this["buyers"].name
          IDEMPOTENCY_TABLE  = aws_dynamodb_table.this["idempotency"].name
          ADMISSION_REQUIRED = tostring(var.admission_required)
          REGION_ROLE        = region_role # the standby answers writes with 503 (failover flips this in Phase 6)
          APP_VERSION        = var.app_version
        }
      }
      orders = {
        zip_path             = data.archive_file.ticketing["orders"].output_path
        zip_hash             = data.archive_file.ticketing["orders"].output_base64sha256
        role_arn             = aws_iam_role.ticketing["orders"].arn
        routes               = local.order_routes
        memory_size          = 256
        timeout              = 10
        reserved_concurrency = 20
        environment = {
          ORDERS_TABLE = aws_dynamodb_table.this["orders"].name
          SEATS_TABLE  = aws_dynamodb_table.this["seats"].name
          # Each region starts its OWN workflow (the standby's is used only after a failover)
          STATE_MACHINE_ARN  = region_role == "primary" ? module.checkout_primary.state_machine_arn : module.checkout_secondary.state_machine_arn
          PRICE_CENTS        = "7500"
          ADMISSION_REQUIRED = tostring(var.admission_required)
          REGION_ROLE        = region_role # the standby refuses checkouts (503) but still answers order status
          APP_VERSION        = var.app_version
        }
      }
      queue = {
        zip_path             = data.archive_file.ticketing["queue"].output_path
        zip_hash             = data.archive_file.ticketing["queue"].output_base64sha256
        role_arn             = aws_iam_role.ticketing["queue"].arn
        routes               = concat([local.queue_status_route], local.queue_buyer_routes)
        memory_size          = 256
        timeout              = 10
        reserved_concurrency = 20
        environment = {
          QUEUE_TABLE    = aws_dynamodb_table.this["queue"].name
          SIGNING_KEY_ID = aws_kms_alias.signing.name
          REGION_ROLE    = region_role # the standby answers status, but refuses admissions (503)
          APP_VERSION    = var.app_version
        }
      }
    }
  }
}

# Higher limits for the routes a ticket rush hammers; every other route keeps the default (50/s, burst 100).
# The edge throttle turns excess traffic into a cheap 429 before any Lambda runs.
locals {
  ticketing_route_throttles = {
    "POST /events/{eventId}/seats/{seatId}/hold" = { rate_limit = 300, burst_limit = 200 }
    "POST /session"                              = { rate_limit = 100, burst_limit = 200 }
    # The waiting room. The join route only puts a message on SQS, so it can take far more; the load test
    # (5d) will measure where the real limits are, and these get tuned from that.
    "POST /events/{eventId}/queue"   = { rate_limit = 500, burst_limit = 1000 }
    "GET /events/{eventId}/queue/me" = { rate_limit = 200, burst_limit = 400 }
    "GET /events/{eventId}/queue"    = { rate_limit = 200, burst_limit = 400 }
  }
}

module "ticketing_primary" {
  source = "../../modules/service-api"
  providers = {
    aws = aws
  }
  name                 = local.ticketing_name
  kms_key_arn          = aws_kms_key.data.arn
  functions            = local.ticketing_functions["primary"]
  authorizer_function  = "authorizer"
  protected_routes     = concat(["GET /me"], local.hold_routes, local.order_routes, local.queue_buyer_routes)
  pass_routes          = local.pass_routes
  sqs_routes           = local.queue_join_route # joining the line: primary only (queue.tf explains why)
  throttle_rate_limit  = 50
  throttle_burst_limit = 100
  route_throttles      = local.ticketing_route_throttles
  cors_allowed_origins = local.site_origins

  depends_on = [aws_iam_role_policy.ticketing, aws_iam_role_policy.queue_join]
}

module "ticketing_secondary" {
  source = "../../modules/service-api"
  providers = {
    aws = aws.secondary
  }
  name                 = local.ticketing_name
  kms_key_arn          = aws_kms_replica_key.data.arn
  functions            = local.ticketing_functions["standby"]
  authorizer_function  = "authorizer"
  protected_routes     = concat(["GET /me"], local.hold_routes, local.order_routes, local.queue_buyer_routes)
  pass_routes          = local.pass_routes
  throttle_rate_limit  = 50
  throttle_burst_limit = 100
  route_throttles      = { for k, v in local.ticketing_route_throttles : k => v if !contains(keys(local.queue_join_route), k) }
  cors_allowed_origins = local.site_origins

  depends_on = [aws_iam_role_policy.ticketing]
}
