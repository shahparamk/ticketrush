# The instance's identity. AWS gives it short-lived credentials automatically:
# no access keys stored anywhere, the same idea as OIDC for GitHub.

data "aws_iam_policy_document" "ec2_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "jenkins" {
  name               = local.name
  description        = "Jenkins on EC2: SSM access, its own config parameters, and least-privilege deploys of envs/*"
  assume_role_policy = data.aws_iam_policy_document.ec2_trust.json
}

# Lets you open a session / port-forward through Systems Manager (no SSH, no open ports)
resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.jenkins.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

# Read ONLY Jenkins's own parameters (e.g. the admin password) at boot
data "aws_iam_policy_document" "jenkins_params" {
  statement {
    sid       = "ReadJenkinsParameters"
    actions   = ["ssm:GetParameter"]
    resources = ["arn:aws:ssm:us-east-1:${var.account_id}:parameter/ticketrush/jenkins/*"]
  }
}

resource "aws_iam_role_policy" "jenkins_params" {
  name   = "read-jenkins-parameters"
  role   = aws_iam_role.jenkins.id
  policy = data.aws_iam_policy_document.jenkins_params.json
}

# --- Deploy permissions: read everything (to plan), write ONLY what envs/dev manages ---

# terraform plan refreshes every resource, so it needs to read them
resource "aws_iam_role_policy_attachment" "readonly" {
  role       = aws_iam_role.jenkins.name
  policy_arn = "arn:aws:iam::aws:policy/ReadOnlyAccess"
}

# The public domain's hosted zone (shared with other projects: Jenkins may touch ONE name in it)
data "aws_route53_zone" "site" {
  name = "paramshah.tech"
}

locals {
  state_bucket   = "ticketrush-tfstate-${var.account_id}"
  workload_roles = "arn:aws:iam::${var.account_id}:role/ticketrush-dev-*"
  site_domain    = "tickets.paramshah.tech"
}

# --- The permissions boundary: the MOST any workload role (a Lambda's or a state machine's) can ever do ---
# Jenkins may create ticketrush-dev-* roles only if they carry this boundary, so even an
# admin policy attached to such a role is capped here. Jenkins cannot change this policy:
# it lives in the ci/jenkins layer, which Jenkins has no access to.
data "aws_iam_policy_document" "workload_boundary" {
  statement {
    sid     = "OwnLogs"
    actions = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
    resources = [
      "arn:aws:logs:*:${var.account_id}:log-group:/aws/lambda/ticketrush-dev-*",
      "arn:aws:logs:*:${var.account_id}:log-group:/aws/lambda/ticketrush-dev-*:*",
    ]
  }
  statement {
    sid     = "OwnTables"
    actions = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:Query", "dynamodb:BatchGetItem", "dynamodb:BatchWriteItem", "dynamodb:ConditionCheckItem", "dynamodb:DescribeStream", "dynamodb:GetRecords", "dynamodb:GetShardIterator", "dynamodb:ListStreams"]
    resources = [
      "arn:aws:dynamodb:*:${var.account_id}:table/ticketrush-dev-*",
      "arn:aws:dynamodb:*:${var.account_id}:table/ticketrush-dev-*/*",
    ]
  }
  statement {
    sid       = "OwnKeys"
    actions   = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey", "kms:Sign", "kms:Verify", "kms:GetPublicKey", "kms:DescribeKey"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/Project"
      values   = ["ticketrush"]
    }
  }
  statement {
    sid     = "OwnQueuesWorkflowsEvents"
    actions = ["sqs:SendMessage", "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes", "states:StartExecution", "states:DescribeExecution", "events:PutEvents"]
    resources = [
      "arn:aws:sqs:*:${var.account_id}:ticketrush-dev-*",
      "arn:aws:states:*:${var.account_id}:stateMachine:ticketrush-dev-*",
      "arn:aws:states:*:${var.account_id}:execution:ticketrush-dev-*",
      "arn:aws:events:*:${var.account_id}:event-bus/ticketrush-dev-*",
    ]
  }
  # Receipts: object reads and writes in our own receipts buckets only (no bucket-level actions)
  statement {
    sid       = "OwnReceipts"
    actions   = ["s3:PutObject", "s3:GetObject"]
    resources = ["arn:aws:s3:::ticketrush-dev-receipts-*/*"]
  }
  # Live seat map: push messages to connected browsers, on the dev stage's @connections path only.
  # (API IDs are random, so the boundary can't name them; the broadcaster's own role names the exact APIs.)
  statement {
    sid       = "PushToOwnConnections"
    actions   = ["execute-api:ManageConnections"]
    resources = ["arn:aws:execute-api:*:${var.account_id}:*/dev/POST/@connections/*"]
  }
  # A state machine calls our own functions (the checkout steps and the payment provider), nothing else
  statement {
    sid       = "InvokeOwnFunctions"
    actions   = ["lambda:InvokeFunction"]
    resources = ["arn:aws:lambda:*:${var.account_id}:function:ticketrush-dev-*"]
  }
  # Step Functions delivers execution logs through these; AWS doesn't support resource scoping for them
  statement {
    sid       = "StepFunctionsLogDelivery"
    actions   = ["logs:CreateLogDelivery", "logs:GetLogDelivery", "logs:UpdateLogDelivery", "logs:DeleteLogDelivery", "logs:ListLogDeliveries", "logs:PutResourcePolicy", "logs:DescribeResourcePolicies", "logs:DescribeLogGroups"]
    resources = ["*"]
  }
  statement {
    sid       = "Tracing"
    actions   = ["xray:PutTraceSegments", "xray:PutTelemetryRecords", "xray:GetSamplingRules", "xray:GetSamplingTargets"]
    resources = ["*"] # X-Ray APIs don't support resource scoping
  }
}

resource "aws_iam_policy" "workload_boundary" {
  name        = "ticketrush-dev-workload-boundary"
  description = "Permissions boundary: the maximum any ticketrush-dev-* workload role may do"
  policy      = data.aws_iam_policy_document.workload_boundary.json
}

# Least privilege that grows with the project: each phase adds exactly what it needs, in a reviewed PR.
data "aws_iam_policy_document" "jenkins_deploy" {
  # State: ONLY the envs/* layers. Jenkins can't touch bootstrap, global/, or its own ci/jenkins state.
  statement {
    sid       = "ListStateBucket"
    actions   = ["s3:ListBucket"]
    resources = ["arn:aws:s3:::${local.state_bucket}"]
  }
  statement {
    sid       = "ReadWriteEnvState"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["arn:aws:s3:::${local.state_bucket}/envs/*"]
  }

  # Receipts buckets: only ticketrush-dev-receipts-* (create, configure, and manage their objects)
  statement {
    sid     = "ManageTicketRushReceiptBuckets"
    actions = ["s3:*"]
    resources = [
      "arn:aws:s3:::ticketrush-dev-receipts-*",
      "arn:aws:s3:::ticketrush-dev-receipts-*/*",
    ]
  }

  # DynamoDB: only the ticketrush-dev-* tables, in any region (Global Tables live in two)
  statement {
    sid     = "ManageTicketRushTables"
    actions = ["dynamodb:*"]
    resources = [
      "arn:aws:dynamodb:*:${var.account_id}:table/ticketrush-dev-*",
      "arn:aws:dynamodb:*:${var.account_id}:table/ticketrush-dev-*/*",
    ]
  }

  # KMS: only keys tagged Project = ticketrush (the multi-Region data key and its replica)
  statement {
    sid       = "ManageTicketRushKeys"
    actions   = ["kms:*"]
    resources = ["*"] # key ARNs are random IDs, so access is scoped by tag instead
    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/Project"
      values   = ["ticketrush"]
    }
  }
  statement {
    sid       = "ManageTicketRushKeyAliases"
    actions   = ["kms:CreateAlias", "kms:UpdateAlias", "kms:DeleteAlias"]
    resources = ["arn:aws:kms:*:${var.account_id}:alias/ticketrush-*"]
  }
  # Creating a key has no existing resource to check a tag on, so require the tag ON THE REQUEST
  # (covers CreateKey and ReplicateKey, which creates the replica key in the other region)
  statement {
    sid       = "CreateTaggedTicketRushKeys"
    actions   = ["kms:CreateKey", "kms:TagResource"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/Project"
      values   = ["ticketrush"]
    }
  }

  # Lambda: only ticketrush-dev-* functions
  statement {
    sid       = "ManageTicketRushFunctions"
    actions   = ["lambda:*"]
    resources = ["arn:aws:lambda:*:${var.account_id}:function:ticketrush-dev-*"]
  }
  # Stream -> Lambda links (event source mappings): only for ticketrush-dev-* functions.
  # Their ARNs are random IDs, so access is scoped by the function they point at.
  statement {
    sid       = "ManageTicketRushEventSourceMappings"
    actions   = ["lambda:CreateEventSourceMapping", "lambda:UpdateEventSourceMapping", "lambda:DeleteEventSourceMapping"]
    resources = ["*"]
    condition {
      test     = "ArnLike"
      variable = "lambda:FunctionArn"
      values   = ["arn:aws:lambda:*:${var.account_id}:function:ticketrush-dev-*"]
    }
  }
  statement {
    sid       = "TagTicketRushEventSourceMappings"
    actions   = ["lambda:TagResource", "lambda:UntagResource"]
    resources = ["arn:aws:lambda:*:${var.account_id}:event-source-mapping:*"]
  }

  # Step Functions: only ticketrush-dev-* state machines (and their versions and executions)
  statement {
    sid     = "ManageTicketRushStateMachines"
    actions = ["states:*"]
    resources = [
      "arn:aws:states:*:${var.account_id}:stateMachine:ticketrush-dev-*",
      "arn:aws:states:*:${var.account_id}:stateMachine:ticketrush-dev-*:*",
      "arn:aws:states:*:${var.account_id}:execution:ticketrush-dev-*:*",
    ]
  }
  # SQS (Phase 5): only ticketrush-dev-* queues (the waiting room's join queue and its dead-letter queue)
  statement {
    sid       = "ManageTicketRushQueues"
    actions   = ["sqs:*"]
    resources = ["arn:aws:sqs:*:${var.account_id}:ticketrush-dev-*"]
  }

  # EventBridge (Phase 5): only ticketrush-dev-* rules on the default bus (the waiting room's once-a-minute ticker)
  statement {
    sid       = "ManageTicketRushScheduleRules"
    actions   = ["events:PutRule", "events:DeleteRule", "events:EnableRule", "events:DisableRule", "events:PutTargets", "events:RemoveTargets", "events:TagResource", "events:UntagResource"]
    resources = ["arn:aws:events:*:${var.account_id}:rule/ticketrush-dev-*"]
  }

  # Checks a definition before saving it; it touches no resource
  statement {
    sid       = "ValidateStateMachineDefinitions"
    actions   = ["states:ValidateStateMachineDefinition"]
    resources = ["*"]
  }

  # API Gateway HTTP and WebSocket APIs, only in our two regions (API IDs are random, so they can't be scoped by name)
  statement {
    sid     = "ManageHttpApis"
    actions = ["apigateway:GET", "apigateway:POST", "apigateway:PUT", "apigateway:PATCH", "apigateway:DELETE", "apigateway:TagResource", "apigateway:UntagResource"]
    resources = [
      "arn:aws:apigateway:us-east-1::/apis",
      "arn:aws:apigateway:us-east-1::/apis/*",
      "arn:aws:apigateway:us-east-1::/tags/*",
      "arn:aws:apigateway:us-west-2::/apis",
      "arn:aws:apigateway:us-west-2::/apis/*",
      "arn:aws:apigateway:us-west-2::/tags/*",
    ]
  }

  # CloudWatch Logs: only ticketrush-dev log groups (Lambda logs, API access logs, Step Functions logs)
  statement {
    sid     = "ManageTicketRushLogGroups"
    actions = ["logs:*"]
    resources = [
      "arn:aws:logs:*:${var.account_id}:log-group:/aws/lambda/ticketrush-dev-*",
      "arn:aws:logs:*:${var.account_id}:log-group:/aws/lambda/ticketrush-dev-*:*",
      "arn:aws:logs:*:${var.account_id}:log-group:/aws/apigateway/ticketrush-dev-*",
      "arn:aws:logs:*:${var.account_id}:log-group:/aws/apigateway/ticketrush-dev-*:*",
      "arn:aws:logs:*:${var.account_id}:log-group:/aws/vendedlogs/states/ticketrush-dev-*",
      "arn:aws:logs:*:${var.account_id}:log-group:/aws/vendedlogs/states/ticketrush-dev-*:*",
    ]
  }
  # API Gateway's access-log delivery calls these on the caller's behalf; they don't support resource scoping
  statement {
    sid       = "ApiAccessLogDelivery"
    actions   = ["logs:CreateLogDelivery", "logs:GetLogDelivery", "logs:UpdateLogDelivery", "logs:DeleteLogDelivery", "logs:ListLogDeliveries", "logs:PutResourcePolicy", "logs:DescribeResourcePolicies"]
    resources = ["*"]
  }

  # CloudWatch dashboards and alarms: only ones named ticketrush-* (reading them is covered by ReadOnlyAccess)
  statement {
    sid       = "ManageTicketRushDashboards"
    actions   = ["cloudwatch:PutDashboard", "cloudwatch:DeleteDashboards"]
    resources = ["arn:aws:cloudwatch::${var.account_id}:dashboard/ticketrush-*"]
  }
  statement {
    sid       = "ManageTicketRushAlarms"
    actions   = ["cloudwatch:PutMetricAlarm", "cloudwatch:DeleteAlarms", "cloudwatch:TagResource", "cloudwatch:UntagResource"]
    resources = ["arn:aws:cloudwatch:*:${var.account_id}:alarm:ticketrush-*"]
  }

  # IAM: create and manage ticketrush-dev-* roles ONLY with the permissions boundary attached
  statement {
    sid       = "ManageWorkloadRolesWithBoundary"
    actions   = ["iam:CreateRole", "iam:PutRolePermissionsBoundary", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy"]
    resources = [local.workload_roles]
    condition {
      test     = "StringEquals"
      variable = "iam:PermissionsBoundary"
      values   = [aws_iam_policy.workload_boundary.arn]
    }
  }
  statement {
    sid       = "MaintainWorkloadRoles"
    actions   = ["iam:DeleteRole", "iam:TagRole", "iam:UntagRole", "iam:UpdateRole", "iam:UpdateRoleDescription", "iam:UpdateAssumeRolePolicy"]
    resources = [local.workload_roles]
  }
  # Hand those roles ONLY to Lambda (functions), Step Functions (state machines) and API Gateway
  # (Phase 5: the waiting room's join route sends straight to SQS with a role, without a Lambda)
  statement {
    sid       = "PassWorkloadRolesToServices"
    actions   = ["iam:PassRole"]
    resources = [local.workload_roles]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["lambda.amazonaws.com", "states.amazonaws.com", "apigateway.amazonaws.com"]
    }
  }
  # Never allow removing the boundary from a role
  statement {
    sid       = "NeverRemoveBoundary"
    effect    = "Deny"
    actions   = ["iam:DeleteRolePermissionsBoundary"]
    resources = ["*"]
  }

  # --- The buyer site (tickets.paramshah.tech): private S3 bucket + CloudFront + certificate + one DNS name ---
  statement {
    sid     = "ManageTicketRushSiteBucket"
    actions = ["s3:*"]
    resources = [
      "arn:aws:s3:::ticketrush-dev-site-*",
      "arn:aws:s3:::ticketrush-dev-site-*/*",
    ]
  }
  # CloudFront IDs are random and the service is global, so these resource types can't be scoped by name;
  # this account has no other distributions (checked before granting this)
  statement {
    sid     = "ManageTicketRushSiteCdn"
    actions = ["cloudfront:*"]
    resources = [
      "arn:aws:cloudfront::${var.account_id}:distribution/*",
      "arn:aws:cloudfront::${var.account_id}:origin-access-control/*",
      "arn:aws:cloudfront::${var.account_id}:response-headers-policy/*",
      "arn:aws:cloudfront::${var.account_id}:cache-policy/*", # Phase 5c: the waiting-room status's 1 s cache
      "arn:aws:cloudfront::${var.account_id}:function/*",     # Phase 5c: strips /api before API Gateway
    ]
  }

  # AWS WAF (Phase 5c, switchable): only ticketrush-dev-* web ACLs for CloudFront (global scope, us-east-1),
  # and reading the AWS managed rule groups they use
  statement {
    sid     = "ManageTicketRushWebAcls"
    actions = ["wafv2:*"]
    resources = [
      "arn:aws:wafv2:us-east-1:${var.account_id}:global/webacl/ticketrush-dev-*/*",
      "arn:aws:wafv2:us-east-1:${var.account_id}:global/managedruleset/*/*",
    ]
  }
  # Certificates: may only be REQUESTED for the site's own name
  statement {
    sid       = "RequestTicketRushSiteCertificate"
    actions   = ["acm:RequestCertificate"]
    resources = ["*"]
    condition {
      test     = "ForAllValues:StringEquals"
      variable = "acm:DomainNames"
      values   = [local.site_domain]
    }
  }
  statement {
    sid       = "MaintainTicketRushSiteCertificate"
    actions   = ["acm:AddTagsToCertificate", "acm:RemoveTagsFromCertificate", "acm:DeleteCertificate"]
    resources = ["arn:aws:acm:us-east-1:${var.account_id}:certificate/*"]
  }
  # DNS: in the shared zone, ONLY the site's own name and its certificate-validation records, ONLY A / AAAA / CNAME
  statement {
    sid       = "ManageTicketRushSiteDnsRecords"
    actions   = ["route53:ChangeResourceRecordSets"]
    resources = ["arn:aws:route53:::hostedzone/${data.aws_route53_zone.site.zone_id}"]
    condition {
      test     = "ForAllValues:StringLike"
      variable = "route53:ChangeResourceRecordSetsNormalizedRecordNames"
      values   = [local.site_domain, "_*.${local.site_domain}"]
    }
    condition {
      test     = "ForAllValues:StringEquals"
      variable = "route53:ChangeResourceRecordSetsRecordTypes"
      values   = ["A", "AAAA", "CNAME"]
    }
  }
  statement {
    sid       = "TicketRushSiteDnsChangeStatus"
    actions   = ["route53:GetChange"]
    resources = ["arn:aws:route53:::change/*"]
  }
}

resource "aws_iam_role_policy" "jenkins_deploy" {
  name   = "deploy-envs"
  role   = aws_iam_role.jenkins.id
  policy = data.aws_iam_policy_document.jenkins_deploy.json
}

resource "aws_iam_instance_profile" "jenkins" {
  name = local.name
  role = aws_iam_role.jenkins.name
}

output "workload_boundary_arn" {
  value = aws_iam_policy.workload_boundary.arn
}

output "site_zone_id" {
  value = data.aws_route53_zone.site.zone_id
}