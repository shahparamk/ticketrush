# Phase 4 dashboard: are viewers seeing seat changes in real time, and is the buyer site healthy? (both regions)

locals {
  live_regions = ["us-east-1", "us-west-2"]
  live_api_ids = {
    "us-east-1" = regex("^wss://([^.]+)", module.live_primary.url)[0]
    "us-west-2" = regex("^wss://([^.]+)", module.live_secondary.url)[0]
  }
  site_metric = ["AWS/CloudFront", "DistributionId", aws_cloudfront_distribution.site.id, "Region", "Global"]
}

resource "aws_cloudwatch_dashboard" "live" {
  dashboard_name = "${local.name}-live"
  dashboard_body = jsonencode({
    widgets = [
      {
        type   = "text"
        x      = 0
        y      = 0
        width  = 24
        height = 2
        properties = {
          markdown = "## Live seat map and buyer site\nEach region: seats table stream, then the broadcaster, then the browsers watching over WebSockets. **Stream lag** is how far behind real time viewers are; about a second is normal (measured peaks of 1.4 s)."
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 2
        width  = 12
        height = 6
        properties = {
          title   = "Stream lag: how far behind real time viewers are (max, ms)"
          view    = "timeSeries"
          region  = "us-east-1"
          stat    = "Maximum"
          period  = 60
          metrics = [for r in local.live_regions : ["AWS/Lambda", "IteratorAge", "FunctionName", local.broadcast_name, { region = r, label = r }]]
          yAxis   = { left = { min = 0 } }
        }
      },
      {
        type   = "log"
        x      = 12
        y      = 2
        width  = 12
        height = 6
        properties = {
          title  = "Seat updates pushed to viewers per minute (us-east-1)"
          region = "us-east-1"
          view   = "timeSeries"
          # Lambda's JSON log format puts our log line inside the "message" string, so its fields are parsed out of it
          query = "SOURCE '/aws/lambda/${local.broadcast_name}' | filter message like /\"msg\":\"broadcast\"/ | parse message /\"sent\":(?<sent>\\d+),\"gone\":(?<gone>\\d+),\"failed\":(?<failed>\\d+)/ | stats sum(sent) as delivered, sum(gone) as viewers_left, sum(failed) as failed_pushes by bin(1m)"
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 8
        width  = 8
        height = 6
        properties = {
          title   = "New WebSocket connections per minute"
          view    = "timeSeries"
          region  = "us-east-1"
          stat    = "Sum"
          period  = 60
          metrics = [for r in local.live_regions : ["AWS/ApiGateway", "ConnectCount", "ApiId", local.live_api_ids[r], { region = r, label = r }]]
        }
      },
      {
        type   = "metric"
        x      = 8
        y      = 8
        width  = 8
        height = 6
        properties = {
          title  = "Broadcaster invocations and errors"
          view   = "timeSeries"
          region = "us-east-1"
          stat   = "Sum"
          period = 60
          # concat, not flatten: flatten would break each metric row apart too
          metrics = concat(
            [for r in local.live_regions : ["AWS/Lambda", "Invocations", "FunctionName", local.broadcast_name, { region = r, label = "invocations (${r})" }]],
            [for r in local.live_regions : ["AWS/Lambda", "Errors", "FunctionName", local.broadcast_name, { region = r, label = "errors (${r})" }]],
          )
        }
      },
      {
        type   = "metric"
        x      = 16
        y      = 8
        width  = 8
        height = 6
        properties = {
          title   = "Broadcaster duration (p95, ms)"
          view    = "timeSeries"
          region  = "us-east-1"
          stat    = "p95"
          period  = 60
          metrics = [for r in local.live_regions : ["AWS/Lambda", "Duration", "FunctionName", local.broadcast_name, { region = r, label = r }]]
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 14
        width  = 12
        height = 6
        properties = {
          title   = "Buyer site requests (CloudFront)"
          view    = "timeSeries"
          region  = "us-east-1" # CloudFront metrics live in us-east-1
          stat    = "Sum"
          period  = 300
          metrics = [[local.site_metric[0], "Requests", local.site_metric[1], local.site_metric[2], local.site_metric[3], local.site_metric[4], { label = "requests" }]]
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 14
        width  = 12
        height = 6
        properties = {
          title  = "Buyer site errors: responses per 5 min (left), rates (right)"
          view   = "timeSeries"
          region = "us-east-1"
          period = 300
          # CloudFront's free metrics have no error COUNTS, so they're requests x rate / 100.
          # At low traffic a rate alone misleads: 1 error out of 2 requests is "50%".
          metrics = [
            [{ expression = "m1 * m2 / 100", label = "4xx responses", id = "e1" }],
            [{ expression = "m1 * m3 / 100", label = "5xx responses", id = "e2" }],
            [local.site_metric[0], "Requests", local.site_metric[1], local.site_metric[2], local.site_metric[3], local.site_metric[4], { id = "m1", stat = "Sum", visible = false }],
            [local.site_metric[0], "4xxErrorRate", local.site_metric[1], local.site_metric[2], local.site_metric[3], local.site_metric[4], { id = "m2", stat = "Average", label = "4xx rate (%)", yAxis = "right" }],
            [local.site_metric[0], "5xxErrorRate", local.site_metric[1], local.site_metric[2], local.site_metric[3], local.site_metric[4], { id = "m3", stat = "Average", label = "5xx rate (%)", yAxis = "right" }],
          ]
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 20
        width  = 24
        height = 6
        properties = {
          title  = "Checkouts (us-east-1): failed means a cleanup step needs a human"
          view   = "timeSeries"
          region = "us-east-1"
          stat   = "Sum"
          period = 300
          metrics = [
            ["AWS/States", "ExecutionsStarted", "StateMachineArn", module.checkout_primary.state_machine_arn, { label = "started" }],
            ["AWS/States", "ExecutionsSucceeded", "StateMachineArn", module.checkout_primary.state_machine_arn, { label = "finished (confirmed or cleanly failed)" }],
            ["AWS/States", "ExecutionsFailed", "StateMachineArn", module.checkout_primary.state_machine_arn, { label = "failed: needs a human", color = "#d62728" }],
          ]
        }
      },
    ]
  })
}

# --- Alarms (no notification target until Phase 8, like the others) ---
resource "aws_cloudwatch_metric_alarm" "broadcast_lag" {
  alarm_name          = "${local.name}-broadcast-lag"
  alarm_description   = "Live seat updates are more than 30 s behind real time (us-east-1)"
  namespace           = "AWS/Lambda"
  metric_name         = "IteratorAge"
  dimensions          = { FunctionName = local.broadcast_name }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 30000
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching" # no seat changes means no lag
}

resource "aws_cloudwatch_metric_alarm" "broadcast_errors" {
  alarm_name          = "${local.name}-broadcast-errors"
  alarm_description   = "The broadcaster failed (live seat updates may be retried or delayed) (us-east-1)"
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = local.broadcast_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
}

resource "aws_cloudwatch_metric_alarm" "checkout_failed" {
  alarm_name          = "${local.name}-checkout-needs-attention"
  alarm_description   = "A checkout ended in CompensationFailed or ReceiptFailed: a cleanup step needs a human"
  namespace           = "AWS/States"
  metric_name         = "ExecutionsFailed"
  dimensions          = { StateMachineArn = module.checkout_primary.state_machine_arn }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
}

output "live_dashboard_url" {
  value = "https://us-east-1.console.aws.amazon.com/cloudwatch/home?region=us-east-1#dashboards/dashboard/${aws_cloudwatch_dashboard.live.dashboard_name}"
}