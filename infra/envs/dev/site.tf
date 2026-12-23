# The buyer site (Phase 4): https://tickets.paramshah.tech
# A PRIVATE S3 bucket that only this CloudFront distribution can read (Origin Access Control),
# a DNS-validated certificate, security headers on every response, and ONE name in the shared zone.
#
# Phase 5c: the ticketing API sits behind the SAME distribution, under /api/* (same origin: no CORS preflights).
#   /api/events/*/queue  the waiting room's public status, cached at the edge for 1 s (the API says max-age=1):
#                        50,000 buyers polling it cost the API about one request per second per edge location
#   /api/*               everything else: never cached, every header passed through (tokens, passes, keys)
# AWS WAF can be switched on in front of all of it (waf.tf).

locals {
  site_domain = "tickets.paramshah.tech"
  site_bucket = "${local.name}-site-${var.account_id}"
  api_origin  = trimprefix(module.ticketing_primary.base_url, "https://") # the primary region's HTTP API

  # AWS managed CloudFront policies (fixed IDs, the same in every account)
  managed_caching_disabled       = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" # CachingDisabled
  managed_all_viewer_except_host = "b689b0a8-53d0-40ab-baf2-68738e2966ac" # AllViewerExceptHostHeader

  # Content-Security-Policy: the page may only run our own code and talk to our own APIs and WebSockets
  site_connect = join(" ", [
    module.ticketing_primary.base_url,
    module.ticketing_secondary.base_url,
    regex("^wss://[^/]+", module.live_primary.url),
    regex("^wss://[^/]+", module.live_secondary.url),
  ])
  site_csp = join("; ", [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    "style-src-attr 'unsafe-inline'", # React style attributes (the hold countdown bar); never <style> or scripts
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self' ${local.site_connect}",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ])
}

data "aws_route53_zone" "site" {
  name = "paramshah.tech"
}

# --- The bucket: never public ---
resource "aws_s3_bucket" "site" {
  #checkov:skip=CKV_AWS_18:Server access logging is a hardening item for later
  #checkov:skip=CKV_AWS_144:Cross-region replication comes with multi-region failover (Phase 6)
  #checkov:skip=CKV2_AWS_62:No event notifications needed: Jenkins uploads the site, nothing reacts to it
  #checkov:skip=CKV_AWS_145:Public site files: SSE-S3 encrypts them at rest; KMS would add per-request cost and require giving CloudFront access to the key that protects payment data
  bucket = local.site_bucket
}

resource "aws_s3_bucket_public_access_block" "site" {
  bucket                  = aws_s3_bucket.site.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "site" {
  bucket = aws_s3_bucket.site.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# Versioning: a bad deploy can be rolled back to the previous files
resource "aws_s3_bucket_versioning" "site" {
  bucket = aws_s3_bucket.site.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "site" {
  bucket = aws_s3_bucket.site.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "site" {
  bucket = aws_s3_bucket.site.id

  # Old versions of replaced files are kept for a month (enough to roll back), then removed
  rule {
    id     = "expire-old-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 30
    }
  }
  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }

  depends_on = [aws_s3_bucket_versioning.site]
}

# Only THIS distribution may read the files, and only over TLS
data "aws_iam_policy_document" "site_bucket" {
  statement {
    sid       = "CloudFrontReadsTheSite"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.site.arn}/*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.site.arn]
    }
  }
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.site.arn,
      "${aws_s3_bucket.site.arn}/*",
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

resource "aws_s3_bucket_policy" "site" {
  bucket = aws_s3_bucket.site.id
  policy = data.aws_iam_policy_document.site_bucket.json

  depends_on = [aws_s3_bucket_public_access_block.site]
}

# --- CloudFront signs its requests to the bucket ---
resource "aws_cloudfront_origin_access_control" "site" {
  name                              = "${local.name}-site"
  description                       = "CloudFront reads the private site bucket"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# --- The certificate (CloudFront requires it in us-east-1), validated through DNS ---
resource "aws_acm_certificate" "site" {
  domain_name       = local.site_domain
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "site_validation" {
  for_each = { for o in aws_acm_certificate.site.domain_validation_options : o.domain_name => o }

  zone_id         = data.aws_route53_zone.site.zone_id
  name            = each.value.resource_record_name
  type            = each.value.resource_record_type
  records         = [each.value.resource_record_value]
  ttl             = 300
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "site" {
  certificate_arn         = aws_acm_certificate.site.arn
  validation_record_fqdns = [for r in aws_route53_record.site_validation : r.fqdn]
}

# --- /api/* reaches the API without its prefix: /api/events/x/seats -> /events/x/seats ---
resource "aws_cloudfront_function" "api_prefix" {
  name    = "${local.name}-api-prefix"
  runtime = "cloudfront-js-2.0"
  comment = "Strips /api from the path before the request reaches API Gateway"
  publish = true
  code    = <<-EOT
    function handler(event) {
      var request = event.request;
      if (request.uri === "/api") {
        request.uri = "/";
      } else if (request.uri.indexOf("/api/") === 0) {
        request.uri = request.uri.substring(4);
      }
      return request;
    }
  EOT
}

# --- The waiting room's status: cached for as long as the API says (1 s), the same answer for everyone ---
# The cache key is the path only. Authorization is in it too, but only so CloudFront forwards it on the POST
# (joining the line) that shares this path; the site's status reads never send it, so they share one entry.
resource "aws_cloudfront_cache_policy" "queue_status" {
  name        = "${local.name}-queue-status"
  comment     = "Waiting-room status: follow the API's Cache-Control (max-age=1); never longer than 1 s"
  min_ttl     = 0
  default_ttl = 0
  max_ttl     = 1

  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_gzip   = true
    enable_accept_encoding_brotli = true
    cookies_config {
      cookie_behavior = "none"
    }
    headers_config {
      header_behavior = "whitelist"
      headers {
        items = ["Authorization"]
      }
    }
    query_strings_config {
      query_string_behavior = "none"
    }
  }
}

# --- Security headers on every response ---
resource "aws_cloudfront_response_headers_policy" "site" {
  #checkov:skip=CKV_AWS_259:HSTS is on (1 year); no includeSubDomains/preload, because paramshah.tech is shared and preloading would bind every other subdomain, permanently
  name    = "${local.name}-site-security"
  comment = "TicketRush buyer site: CSP, HSTS, no framing, no sniffing"

  security_headers_config {
    content_security_policy {
      content_security_policy = local.site_csp
      override                = true
    }
    # Not includeSubDomains: paramshah.tech is shared, and other subdomains must not inherit this site's rules
    strict_transport_security {
      access_control_max_age_sec = 31536000
      include_subdomains         = false
      preload                    = false
      override                   = true
    }
    content_type_options {
      override = true
    }
    frame_options {
      frame_option = "DENY"
      override     = true
    }
    referrer_policy {
      referrer_policy = "strict-origin-when-cross-origin"
      override        = true
    }
  }
}

# --- The distribution ---
resource "aws_cloudfront_distribution" "site" {
  #checkov:skip=CKV_AWS_68:AWS WAF is switchable (waf_enabled in waf.tf) and off by default for cost; it is on for load tests and demos
  #checkov:skip=CKV2_AWS_47:When WAF is on it includes AWS's known-bad-inputs rules (waf.tf); off by default for cost
  #checkov:skip=CKV_AWS_86:CloudFront access logs are a hardening item for later
  #checkov:skip=CKV_AWS_310:A second origin (the standby region's bucket) comes with multi-region failover (Phase 6)
  #checkov:skip=CKV_AWS_374:A public site with no country restrictions
  enabled             = true
  comment             = "TicketRush buyer site"
  aliases             = [local.site_domain]
  default_root_object = "index.html"
  is_ipv6_enabled     = true
  http_version        = "http2and3"
  price_class         = "PriceClass_100" # North America and Europe edge locations (the cheapest class)
  web_acl_id          = var.waf_enabled ? aws_wafv2_web_acl.edge[0].arn : null

  origin {
    origin_id                = "site-bucket"
    domain_name              = aws_s3_bucket.site.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.site.id
  }

  # The primary region's ticketing API (HTTPS only, TLS 1.2)
  origin {
    origin_id   = "ticketing-api"
    domain_name = local.api_origin

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  # The waiting room's status (GET: cached for 1 s) and joining the line (POST: passed through, never cached)
  ordered_cache_behavior {
    path_pattern               = "/api/events/*/queue"
    target_origin_id           = "ticketing-api"
    viewer_protocol_policy     = "https-only"
    allowed_methods            = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = aws_cloudfront_cache_policy.queue_status.id
    origin_request_policy_id   = local.managed_all_viewer_except_host
    response_headers_policy_id = aws_cloudfront_response_headers_policy.site.id # HSTS, nosniff, no framing on API answers too

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.api_prefix.arn
    }
  }

  # Every other API route: never cached, every header (token, admission pass, idempotency key) passed through
  ordered_cache_behavior {
    path_pattern               = "/api/*"
    target_origin_id           = "ticketing-api"
    viewer_protocol_policy     = "https-only"
    allowed_methods            = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = local.managed_caching_disabled
    origin_request_policy_id   = local.managed_all_viewer_except_host
    response_headers_policy_id = aws_cloudfront_response_headers_policy.site.id # HSTS, nosniff, no framing on API answers too

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.api_prefix.arn
    }
  }

  default_cache_behavior {
    target_origin_id           = "site-bucket"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = "658327ea-f89d-4fab-a63d-7e88639e58f6" # AWS managed "CachingOptimized": follows each file's Cache-Control
    response_headers_policy_id = aws_cloudfront_response_headers_policy.site.id
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.site.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

# --- tickets.paramshah.tech -> the distribution (IPv4 and IPv6) ---
resource "aws_route53_record" "site" {
  for_each = toset(["A", "AAAA"])

  zone_id = data.aws_route53_zone.site.zone_id
  name    = local.site_domain
  type    = each.key

  alias {
    name                   = aws_cloudfront_distribution.site.domain_name
    zone_id                = aws_cloudfront_distribution.site.hosted_zone_id
    evaluate_target_health = false
  }
}

output "site_url" {
  value = "https://${local.site_domain}"
}

output "site_bucket" {
  value = aws_s3_bucket.site.bucket
}

output "site_distribution_id" {
  value = aws_cloudfront_distribution.site.id
}

# The API through CloudFront (what the site's config.json uses from Phase 5c on)
output "api_edge_url" {
  value = "https://${local.site_domain}/api"
}