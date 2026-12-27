# VPC flow metadata only: no HTTP paths, query strings, headers or payloads.
# AWS service requirements reviewed 2026-09-21; see docs/NETWORK_LOGGING_REVIEW.md.
variable "flow_log_retention_days" {
  description = "Internal operational retention target, subject to approved privacy/retention policy before deployment."
  type        = number
  default     = 90
  validation {
    condition     = contains([30, 60, 90, 120, 150, 180, 365], var.flow_log_retention_days)
    error_message = "Use an explicitly bounded supported CloudWatch retention period (30 to 365 days)."
  }
}

resource "aws_cloudwatch_log_group" "vpc_flow" {
  name              = "/exitbond/${var.environment}/vpc-flow"
  retention_in_days = var.flow_log_retention_days
  kms_key_id        = aws_kms_key.logs.arn
  lifecycle {
    prevent_destroy = true
  }
}

locals {
  vpc_flow_group_arn = trimsuffix(aws_cloudwatch_log_group.vpc_flow.arn, ":*")
}

resource "aws_iam_role" "vpc_flow_publisher" {
  name = "${local.name}-vpc-flow"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "vpc-flow-logs.amazonaws.com" }
      Condition = {
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
        ArnLike = {
          "aws:SourceArn" = "arn:aws:ec2:${var.region}:${data.aws_caller_identity.current.account_id}:vpc-flow-log/*"
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "vpc_flow_publisher" {
  name = "${local.name}-vpc-flow-publish"
  role = aws_iam_role.vpc_flow_publisher.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "OnlyProvisionedGroup"
        Effect   = "Allow"
        Action   = ["logs:CreateLogGroup", "logs:DescribeLogStreams"]
        Resource = [local.vpc_flow_group_arn, "${local.vpc_flow_group_arn}:*"]
      },
      {
        Sid      = "OnlyProvisionedGroupStreams"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${local.vpc_flow_group_arn}:log-stream:*"
      },
      {
        Sid      = "RequiredRegionalGroupDiscovery"
        Effect   = "Allow"
        Action   = "logs:DescribeLogGroups"
        Resource = "*"
        Condition = {
          StringEquals = { "aws:RequestedRegion" = var.region }
        }
      },
      {
        Sid    = "OnlyFlowGroupCryptographyThroughLogs"
        Effect = "Allow"
        Action = [
          "kms:Encrypt", "kms:Decrypt", "kms:ReEncryptFrom", "kms:ReEncryptTo",
          "kms:GenerateDataKey", "kms:GenerateDataKeyWithoutPlaintext"
        ]
        Resource = aws_kms_key.logs.arn
        Condition = {
          StringEquals = { "kms:ViaService" = "logs.${var.region}.amazonaws.com" }
          ArnEquals    = { "kms:EncryptionContext:aws:logs:arn" = local.vpc_flow_group_arn }
        }
      },
      {
        Sid      = "OnlyLogKeyDescriptionThroughLogs"
        Effect   = "Allow"
        Action   = "kms:DescribeKey"
        Resource = aws_kms_key.logs.arn
        Condition = {
          StringEquals = { "kms:ViaService" = "logs.${var.region}.amazonaws.com" }
        }
      }
    ]
  })
}

resource "aws_flow_log" "main" {
  vpc_id                   = aws_vpc.main.id
  traffic_type             = "ALL"
  log_destination_type     = "cloud-watch-logs"
  log_destination          = aws_cloudwatch_log_group.vpc_flow.arn
  iam_role_arn             = aws_iam_role.vpc_flow_publisher.arn
  max_aggregation_interval = 60
  log_format               = "$${version} $${account-id} $${interface-id} $${srcaddr} $${dstaddr} $${srcport} $${dstport} $${protocol} $${packets} $${bytes} $${start} $${end} $${action} $${log-status} $${flow-direction} $${traffic-path}"
  depends_on               = [aws_iam_role_policy.vpc_flow_publisher]
}

output "vpc_flow_log_id" {
  description = "Configured flow log identity; not evidence of successful AWS log delivery."
  value       = aws_flow_log.main.id
}

output "vpc_flow_log_group_name" {
  description = "Need-to-know network metadata destination; no application-role read grant is created."
  value       = aws_cloudwatch_log_group.vpc_flow.name
}

