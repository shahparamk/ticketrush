# AWS WAF in front of the buyer site and the API (Phase 5c). SWITCHABLE, OFF by default, because it costs money
# while it exists: about $5/month for the web ACL + $1/month per rule (3 here) + $0.60 per million requests,
# roughly $0.27 a day. Turn it on for the load test and for demos: terraform plan -var waf_enabled=true.
# Proven both ways (Day 16): on -> web ACL attached, a request without a User-Agent got 403, every smoke test passed;
# off -> web ACL detached and deleted, every smoke test passed.
#   1. per-IP rate limit: more than var.waf_rate_limit requests in 60 s from one address is blocked
#   2. AWS common rule set: well-known attack patterns (bad bots, oversized bodies, common exploits)
#   3. AWS known bad inputs: request patterns known to exploit software (Log4Shell and similar)

variable "waf_enabled" {
  description = "Put AWS WAF in front of the site and the API (costs ~$0.27/day while on; off by default)"
  type        = bool
  default     = false
}

variable "waf_rate_limit" {
  description = "Requests per 60 s from one IP before WAF blocks it (the site polls about once a second while waiting)"
  type        = number
  default     = 600
}

resource "aws_wafv2_web_acl" "edge" {
  #checkov:skip=CKV2_AWS_31:WAF request logging (to S3 or CloudWatch) is a hardening item for later; the metrics below are on
  count       = var.waf_enabled ? 1 : 0
  name        = "${local.name}-edge"
  description = "TicketRush buyer site and API: per-IP rate limit, AWS common rules, known bad inputs"
  scope       = "CLOUDFRONT" # web ACLs for CloudFront live in us-east-1, the default provider here

  # Switching WAF off must DETACH it from the distribution before deleting it. Terraform's default order is
  # destroy first, then update the resources that use it, and AWS refuses to delete an attached web ACL
  # (WAFAssociatedItemException, Day 16). create_before_destroy reverses that order: update first, destroy after.
  lifecycle {
    create_before_destroy = true
  }

  default_action {
    allow {}
  }

  rule {
    name     = "per-ip-rate-limit"
    priority = 1
    action {
      block {}
    }
    statement {
      rate_based_statement {
        limit                 = var.waf_rate_limit
        evaluation_window_sec = 60
        aggregate_key_type    = "IP"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${local.name}-per-ip-rate-limit"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "aws-common-rules"
    priority = 2
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        vendor_name = "AWS"
        name        = "AWSManagedRulesCommonRuleSet"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${local.name}-aws-common-rules"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "aws-known-bad-inputs"
    priority = 3
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        vendor_name = "AWS"
        name        = "AWSManagedRulesKnownBadInputsRuleSet"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${local.name}-aws-known-bad-inputs"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${local.name}-edge"
    sampled_requests_enabled   = true
  }
}

output "waf_enabled" {
  value = var.waf_enabled
}