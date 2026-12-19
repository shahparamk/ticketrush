# All tables are Global Tables: written in us-east-1, replicated to us-west-2 (usually within ~1 s).
# On-demand billing: pay per request, so an idle table costs almost nothing.

locals {
  tables = {
    # One row per concert or event
    events = {
      hash_key  = "eventId"
      range_key = null
      ttl       = null
    }
    # One row per seat: status available / held / sold. Conditional writes on this table stop overselling.
    seats = {
      hash_key  = "eventId"
      range_key = "seatId"
      ttl       = null
    }
    # One row per order: which holds it covers, and PENDING -> CONFIRMED | FAILED
    orders = {
      hash_key  = "orderId"
      range_key = null
      ttl       = null
    }
    # Remembers each request's idempotency key, so a retried click isn't processed twice.
    # Rows delete themselves after 24 h (TTL).
    idempotency = {
      hash_key  = "idempotencyKey"
      range_key = null
      ttl       = "expiresAt"
    }
    # One row per buyer per event: their active holds and a version for optimistic locking
    # (enforces the per-buyer limit even under parallel requests). Rows expire a week later (TTL).
    buyers = {
      hash_key  = "eventId"
      range_key = "buyerId"
      ttl       = "expiresAt"
    }
    # The waiting room (Phase 5): one row per buyer in line (eventId, buyerId) with their position, plus two
    # rows per event: "#tail" (the counter that hands out positions) and "#head" (now serving, open, rate).
    # Buyers' rows delete themselves a day after joining (TTL).
    queue = {
      hash_key  = "eventId"
      range_key = "buyerId"
      ttl       = "expiresAt"
    }
    # The mock payment provider's OWN ledger: one decision per order (CHARGED / DECLINED / REFUNDED / VOIDED).
    # Kept separate from orders, so tests can compare what was charged with what was sold.
    payments = {
      hash_key  = "paymentId"
      range_key = null
      ttl       = null
    }
  }
}

resource "aws_dynamodb_table" "this" {
  for_each = local.tables

  name         = "${local.name}-${each.key}"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = each.value.hash_key
  range_key    = each.value.range_key

  # Global Tables need a stream of every change; it's also what drives the live seat map later
  stream_enabled   = true
  stream_view_type = "NEW_AND_OLD_IMAGES"

  attribute {
    name = each.value.hash_key
    type = "S"
  }

  dynamic "attribute" {
    for_each = each.value.range_key == null ? [] : [each.value.range_key]
    content {
      name = attribute.value
      type = "S"
    }
  }

  dynamic "ttl" {
    for_each = each.value.ttl == null ? [] : [each.value.ttl]
    content {
      attribute_name = ttl.value
      enabled        = true
    }
  }

  server_side_encryption {
    enabled     = true
    kms_key_arn = aws_kms_key.data.arn
  }

  point_in_time_recovery {
    enabled = true # restore to any second in the last 35 days
  }

  replica {
    region_name            = "us-west-2"
    kms_key_arn            = aws_kms_replica_key.data.arn
    point_in_time_recovery = true
    propagate_tags         = true
  }
}