data "aws_region" "current" {}
data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

locals {
  region             = data.aws_region.current.region
  account            = data.aws_caller_identity.current.account_id
  prefix             = "arn:${data.aws_partition.current.partition}"
  function_name      = "${var.name_prefix}-drill-broker"
  function_alias_arn = "${local.prefix}:lambda:${local.region}:${local.account}:function:${local.function_name}:live"
  cluster_name       = "${var.name_prefix}-drills"
  services = {
    api            = "execute-api"
    ecr_api        = "ecr.api"
    ecr_dkr        = "ecr.dkr"
    logs           = "logs"
    secretsmanager = "secretsmanager"
    kms            = "kms"
    sts            = "sts"
  }
  task_services   = toset(["api", "ecr_api", "ecr_dkr", "logs"])
  broker_services = toset(["secretsmanager", "kms", "sts", "logs"])
  endpoint_roles = {
    api            = [aws_iam_role.task.arn]
    ecr_api        = [aws_iam_role.execution.arn]
    ecr_dkr        = [aws_iam_role.execution.arn]
    logs           = [aws_iam_role.execution.arn, aws_iam_role.broker.arn]
    secretsmanager = [aws_iam_role.broker.arn]
    kms            = [aws_iam_role.broker.arn]
    sts            = [aws_iam_role.broker.arn]
  }
  shared_network_clients = {
    for entry in flatten([for service, client in var.shared_endpoint_clients : [
      for sg in client.security_group_ids : { key = "${service}:${sg}", service = service, sg = sg }
    ]]) : entry.key => entry
  }
  api_action_arn = "${aws_api_gateway_rest_api.broker.execution_arn}/${var.stage_name}/POST/drills/*/*"
  broker_config = {
    environment       = var.environment
    region            = local.region
    accountId         = local.account
    apiId             = aws_api_gateway_rest_api.broker.id
    stage             = var.stage_name
    taskRoleArn       = aws_iam_role.task.arn
    clusterArn        = aws_ecs_cluster.drills.arn
    functionArn       = local.function_alias_arn
    databaseHost      = var.database_host
    databaseName      = var.database_name
    databaseSecretArn = var.database_secret_arn
    wrappingKeys      = var.wrapping_keys
    reportKey         = var.report_key
  }
  broker_environment = {
    CUSTOMER_STORAGE_NETWORK_PROFILE = "same-region-gateway-v1"
    APP_ENV                          = var.environment
    DRILL_BROKER_CONFIG              = jsonencode(local.broker_config)
    NODE_EXTRA_CA_CERTS              = "/var/task/certificates/rds.pem"
  }
  # Lambda limits the complete variables JSON in UTF-8 bytes, including escaped nested JSON.
  broker_environment_base64 = base64encode(jsonencode(local.broker_environment))
  broker_environment_bytes  = length(local.broker_environment_base64) * 3 / 4 - length(regexall("=", local.broker_environment_base64))
  tags                      = merge(var.tags, { Application = "ExitBond", Environment = var.environment, Boundary = "isolated-drill" })
}

# Dedicated route tables deliberately have no internet, NAT, peering or IPv6 default route.
resource "aws_subnet" "drill" {
  for_each                        = var.isolated_subnets
  vpc_id                          = var.vpc_id
  availability_zone               = each.key
  cidr_block                      = each.value
  map_public_ip_on_launch         = false
  assign_ipv6_address_on_creation = false
  tags                            = merge(local.tags, { Name = "${var.name_prefix}-drill-${each.key}" })
}
resource "aws_route_table" "drill" {
  for_each = var.isolated_subnets
  vpc_id   = var.vpc_id
  tags     = merge(local.tags, { Name = "${var.name_prefix}-drill-${each.key}" })
}
resource "aws_route_table_association" "drill" {
  for_each       = var.isolated_subnets
  subnet_id      = aws_subnet.drill[each.key].id
  route_table_id = aws_route_table.drill[each.key].id
}
resource "aws_security_group" "task" {
  name_prefix = "${var.name_prefix}-drill-task-"
  vpc_id      = var.vpc_id
  description = "No inbound or general internet/database egress for recovery tasks"
  tags        = local.tags
}
resource "aws_security_group" "broker" {
  name_prefix = "${var.name_prefix}-drill-broker-"
  vpc_id      = var.vpc_id
  description = "Broker-only database and private AWS endpoint egress"
  tags        = local.tags
}
resource "aws_security_group" "endpoint" {
  description = "Private regional service endpoint access, restricted by per-client rules"
  for_each    = local.services
  name_prefix = "${var.name_prefix}-ep-${each.key}-"
  vpc_id      = var.vpc_id
  tags        = local.tags
}
resource "aws_vpc_security_group_egress_rule" "task_endpoint" {
  description                  = "Isolated task HTTPS to its explicitly allowed private service endpoints"
  for_each                     = local.task_services
  security_group_id            = aws_security_group.task.id
  referenced_security_group_id = aws_security_group.endpoint[each.key].id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}
resource "aws_vpc_security_group_ingress_rule" "task_endpoint" {
  description                  = "Isolated task HTTPS to its explicitly allowed private service endpoints"
  for_each                     = local.task_services
  security_group_id            = aws_security_group.endpoint[each.key].id
  referenced_security_group_id = aws_security_group.task.id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}
resource "aws_vpc_security_group_egress_rule" "broker_endpoint" {
  description                  = "Broker HTTPS to key, secret, session and logging endpoints only"
  for_each                     = local.broker_services
  security_group_id            = aws_security_group.broker.id
  referenced_security_group_id = aws_security_group.endpoint[each.key].id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}
resource "aws_vpc_security_group_ingress_rule" "broker_endpoint" {
  description                  = "Broker HTTPS to key, secret, session and logging endpoints only"
  for_each                     = local.broker_services
  security_group_id            = aws_security_group.endpoint[each.key].id
  referenced_security_group_id = aws_security_group.broker.id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}
resource "aws_vpc_security_group_ingress_rule" "shared_endpoint" {
  description                  = "Explicitly reviewed shared workload HTTPS to the designated endpoint"
  for_each                     = local.shared_network_clients
  security_group_id            = aws_security_group.endpoint[each.value.service].id
  referenced_security_group_id = each.value.sg
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}
resource "aws_vpc_security_group_egress_rule" "broker_database" {
  description                  = "Broker database TLS to the designated PostgreSQL security group"
  security_group_id            = aws_security_group.broker.id
  referenced_security_group_id = var.database_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
}
resource "aws_vpc_security_group_ingress_rule" "database_broker" {
  description                  = "PostgreSQL accepts only the isolated broker security group"
  security_group_id            = var.database_security_group_id
  referenced_security_group_id = aws_security_group.broker.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
}

resource "aws_vpc_endpoint" "interface" {
  for_each            = local.services
  vpc_id              = var.vpc_id
  service_name        = "com.amazonaws.${local.region}.${each.value}"
  vpc_endpoint_type   = "Interface"
  private_dns_enabled = true
  ip_address_type     = "ipv4"
  lifecycle {
    precondition {
      condition     = !contains(try(tolist(var.shared_endpoint_clients[each.key].principal_arns), []), aws_iam_role.task.arn)
      error_message = "The isolated task role cannot be reintroduced through shared endpoint clients."
    }
  }
  subnet_ids         = [for subnet in aws_subnet.drill : subnet.id]
  security_group_ids = [aws_security_group.endpoint[each.key].id]
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = "*"
      Action    = each.key == "api" ? ["execute-api:Invoke"] : ["${each.key == "ecr_api" || each.key == "ecr_dkr" ? "ecr" : each.key}:*"]
      Resource  = each.key == "api" ? [local.api_action_arn] : ["*"]
      Condition = { ArnEquals = { "aws:PrincipalArn" = concat(local.endpoint_roles[each.key], try(tolist(var.shared_endpoint_clients[each.key].principal_arns), [])) } }
    }]
  })
  tags = local.tags
}
resource "aws_vpc_endpoint" "s3" {
  vpc_id            = var.vpc_id
  service_name      = "com.amazonaws.${local.region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [for table in aws_route_table.drill : table.id]
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([{
      Sid       = "RegionalPrivateEcrLayersOnly"
      Effect    = "Allow"
      Principal = "*"
      Action    = ["s3:GetObject"]
      Resource  = ["${local.prefix}:s3:::prod-${local.region}-starport-layer-bucket/*"]
      }], [for role, access in var.customer_restore_access : {
      Sid       = "Restore${substr(sha256(role), 0, 16)}"
      Effect    = "Allow"
      Principal = "*"
      Action    = ["s3:GetObjectVersion"]
      Resource  = sort(tolist(access.object_arns))
      Condition = { ArnEquals = { "aws:PrincipalArn" = [role] } }
    }])
  })
  tags = local.tags
}
resource "aws_vpc_security_group_egress_rule" "task_layers" {
  description       = "Task image layers via the policy-restricted regional S3 gateway"
  security_group_id = aws_security_group.task.id
  prefix_list_id    = aws_vpc_endpoint.s3.prefix_list_id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}
resource "aws_vpc_security_group_egress_rule" "broker_objects" {
  description       = "Customer versioned objects via the policy-restricted S3 gateway"
  security_group_id = aws_security_group.broker.id
  prefix_list_id    = aws_vpc_endpoint.s3.prefix_list_id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

data "aws_iam_policy_document" "ecs_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["${local.prefix}:ecs:${local.region}:${local.account}:*"]
    }
  }
}
resource "aws_iam_role" "task" {
  name               = "${var.name_prefix}-drill-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_trust.json
  tags               = local.tags
}
resource "aws_iam_role_policy" "task" {
  role = aws_iam_role.task.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow", Action = ["execute-api:Invoke"], Resource = [local.api_action_arn],
      Condition = { StringEquals = { "aws:SourceVpce" = aws_vpc_endpoint.interface["api"].id } }
      }, {
      Effect = "Deny", Action = ["s3:*", "kms:*", "secretsmanager:*", "sts:*", "lambda:*", "rds-db:connect", "ssm:*", "ssmmessages:*", "ecs:ExecuteCommand"], Resource = ["*"]
    }]
  })
}
resource "aws_iam_role" "execution" {
  name               = "${var.name_prefix}-drill-exec"
  assume_role_policy = data.aws_iam_policy_document.ecs_trust.json
  tags               = local.tags
}
resource "aws_iam_role_policy" "execution" {
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow", Action = ["ecr:GetAuthorizationToken"], Resource = ["*"]
      }, {
      Effect = "Allow", Action = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"], Resource = [var.runner_repository_arn]
      }, {
      Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = ["${aws_cloudwatch_log_group.task.arn}:*"]
    }]
  })
}
resource "aws_iam_role" "broker" {
  name               = "${var.name_prefix}-drill-broker"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["sts:AssumeRole"], Principal = { Service = "lambda.amazonaws.com" } }] })
  tags               = local.tags
}
resource "aws_iam_role_policy" "broker" {
  role = aws_iam_role.broker.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([{
      Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = [var.database_secret_arn]
      }, {
      Effect = "Allow", Action = ["kms:Decrypt"], Resource = [for key in var.wrapping_keys : key.keyArn]
      }, {
      Effect = "Allow", Action = ["kms:Sign", "kms:GetPublicKey"], Resource = [var.report_key.keyId]
      }, {
      Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = ["${aws_cloudwatch_log_group.broker.arn}:*"]
      }, {
      Effect = "Allow", Action = ["ec2:CreateNetworkInterface", "ec2:DescribeNetworkInterfaces", "ec2:DescribeSubnets", "ec2:DeleteNetworkInterface", "ec2:AssignPrivateIpAddresses", "ec2:UnassignPrivateIpAddresses"], Resource = ["*"]
      }], length(var.customer_restore_access) == 0 ? [] : [{
      Effect = "Allow", Action = ["sts:AssumeRole"], Resource = sort(keys(var.customer_restore_access))
      }], var.database_secret_kms_key_arn == null ? [] : [{
      Effect    = "Allow", Action = ["kms:Decrypt"], Resource = [var.database_secret_kms_key_arn],
      Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.${local.region}.amazonaws.com", "kms:EncryptionContext:SecretARN" = var.database_secret_arn } }
    }])
  })
}
# Lambda service requires ENI permissions, but function code must not call those APIs.
resource "aws_iam_role_policy" "broker_deny_code_eni" {
  role = aws_iam_role.broker.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Deny"
      Action    = ["ec2:CreateNetworkInterface", "ec2:DeleteNetworkInterface", "ec2:DescribeNetworkInterfaces", "ec2:DescribeSubnets", "ec2:AssignPrivateIpAddresses", "ec2:UnassignPrivateIpAddresses"]
      Resource  = ["*"]
      Condition = { ArnEquals = { "lambda:SourceFunctionArn" = "${local.prefix}:lambda:${local.region}:${local.account}:function:${local.function_name}" } }
    }]
  })
}

resource "aws_cloudwatch_log_group" "task" {
  name              = "/exitbond/${var.environment}/${var.name_prefix}/drill-task"
  retention_in_days = var.log_retention_days
  kms_key_id        = var.log_kms_key_arn
  tags              = local.tags
}
resource "aws_cloudwatch_log_group" "broker" {
  name              = "/aws/lambda/${local.function_name}"
  retention_in_days = var.log_retention_days
  kms_key_id        = var.log_kms_key_arn
  tags              = local.tags
}
resource "aws_cloudwatch_log_group" "api" {
  name              = "/exitbond/${var.environment}/${var.name_prefix}/drill-api"
  retention_in_days = var.log_retention_days
  kms_key_id        = var.log_kms_key_arn
  tags              = local.tags
}
resource "aws_ecs_cluster" "drills" {
  name = local.cluster_name
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
  tags = local.tags
}
resource "aws_ecs_task_definition" "runner" {
  family                   = "${var.name_prefix}-isolated-drill"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "512"
  memory                   = "2048"
  task_role_arn            = aws_iam_role.task.arn
  execution_role_arn       = aws_iam_role.execution.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  container_definitions = jsonencode([{
    name                   = "drill"
    image                  = var.runner_image
    essential              = true
    user                   = "1000:1000"
    readonlyRootFilesystem = true
    workingDirectory       = "/app"
    command                = ["node", "--max-old-space-size=640", "--import", "tsx", "apps/worker/src/isolated-drill-entry.ts"]
    environment            = [{ name = "APP_ENV", value = var.environment }, { name = "AWS_REGION", value = local.region }]
    linuxParameters = {
      capabilities       = { drop = ["ALL"] }
      initProcessEnabled = true
      tmpfs              = [{ containerPath = "/work", size = 512, mountOptions = ["rw", "noexec", "nosuid", "nodev", "mode=0700", "uid=1000", "gid=1000"] }]
    }
    stopTimeout = 30
    ulimits     = [{ name = "nofile", softLimit = 1024, hardLimit = 1024 }]
    logConfiguration = {
      logDriver = "awslogs"
      options   = { awslogs-group = aws_cloudwatch_log_group.task.name, awslogs-region = local.region, awslogs-stream-prefix = "drill", mode = "blocking" }
    }
  }])
  lifecycle {
    precondition {
      condition     = var.runner_repository_arn == local.runner_expected_repository_arn && split(".", local.runner_image_segments[0])[3] == local.region
      error_message = "Runner repository ARN and image region must match the exact reviewed image."
    }
  }
  depends_on = [aws_route53_resolver_firewall_rule_group_association.drill, aws_route53_resolver_firewall_config.drill]
  tags       = local.tags
}

resource "aws_api_gateway_rest_api" "broker" {
  name = "${var.name_prefix}-private-drill-broker"
  endpoint_configuration { types = ["PRIVATE"] }
  tags = local.tags
}
resource "aws_api_gateway_rest_api_policy" "broker" {
  rest_api_id = aws_api_gateway_rest_api.broker.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Deny", Principal = "*", Action = "execute-api:Invoke", Resource = "${aws_api_gateway_rest_api.broker.execution_arn}/*",
      Condition = { StringNotEquals = { "aws:SourceVpce" = aws_vpc_endpoint.interface["api"].id } }
      }, {
      Effect    = "Allow", Principal = { AWS = aws_iam_role.task.arn }, Action = "execute-api:Invoke", Resource = local.api_action_arn,
      Condition = { StringEquals = { "aws:SourceVpce" = aws_vpc_endpoint.interface["api"].id } }
    }]
  })
}
resource "aws_api_gateway_resource" "drills" {
  rest_api_id = aws_api_gateway_rest_api.broker.id
  parent_id   = aws_api_gateway_rest_api.broker.root_resource_id
  path_part   = "drills"
}
resource "aws_api_gateway_resource" "dispatch" {
  rest_api_id = aws_api_gateway_rest_api.broker.id
  parent_id   = aws_api_gateway_resource.drills.id
  path_part   = "{dispatchId}"
}
resource "aws_api_gateway_resource" "action" {
  rest_api_id = aws_api_gateway_rest_api.broker.id
  parent_id   = aws_api_gateway_resource.dispatch.id
  path_part   = "{action}"
}
resource "aws_api_gateway_method" "broker" {
  rest_api_id        = aws_api_gateway_rest_api.broker.id
  resource_id        = aws_api_gateway_resource.action.id
  http_method        = "POST"
  authorization      = "AWS_IAM"
  request_parameters = { "method.request.path.dispatchId" = true, "method.request.path.action" = true }
}
resource "aws_lambda_function" "broker" {
  function_name                  = local.function_name
  role                           = aws_iam_role.broker.arn
  runtime                        = "nodejs24.x"
  handler                        = "handler.handler"
  filename                       = var.broker_zip_path
  source_code_hash               = filebase64sha256(var.broker_zip_path)
  publish                        = true
  timeout                        = 28
  memory_size                    = 512
  reserved_concurrent_executions = 10
  lifecycle {
    precondition {
      condition     = local.broker_environment_bytes <= 4096
      error_message = "Pinned broker configuration exceeds the Lambda environment variable limit; reduce the active keyring rather than truncate it."
    }
  }
  environment { variables = local.broker_environment }
  vpc_config {
    subnet_ids                  = [for subnet in aws_subnet.drill : subnet.id]
    security_group_ids          = [aws_security_group.broker.id]
    ipv6_allowed_for_dual_stack = false
  }
  depends_on = [aws_iam_role_policy.broker, aws_iam_role_policy.broker_deny_code_eni, aws_cloudwatch_log_group.broker]
  tags       = local.tags
}
resource "aws_lambda_alias" "broker" {
  name             = "live"
  function_name    = aws_lambda_function.broker.function_name
  function_version = aws_lambda_function.broker.version
}
resource "aws_lambda_permission" "api" {
  statement_id   = "ExactPrivateApiStageOnly"
  action         = "lambda:InvokeFunction"
  function_name  = aws_lambda_function.broker.function_name
  qualifier      = aws_lambda_alias.broker.name
  principal      = "apigateway.amazonaws.com"
  source_arn     = local.api_action_arn
  source_account = local.account
}
resource "aws_api_gateway_integration" "broker" {
  rest_api_id             = aws_api_gateway_rest_api.broker.id
  resource_id             = aws_api_gateway_resource.action.id
  http_method             = aws_api_gateway_method.broker.http_method
  integration_http_method = "POST"
  type                    = "AWS_PROXY"
  uri                     = aws_lambda_alias.broker.invoke_arn
  timeout_milliseconds    = 29000
}
resource "aws_api_gateway_deployment" "broker" {
  rest_api_id = aws_api_gateway_rest_api.broker.id
  triggers = {
    redeployment = sha256(jsonencode({
      method      = aws_api_gateway_method.broker
      integration = aws_api_gateway_integration.broker
      policy      = aws_api_gateway_rest_api_policy.broker.policy
    }))
  }
  lifecycle { create_before_destroy = true }
  depends_on = [aws_api_gateway_rest_api_policy.broker, aws_lambda_permission.api]
}
resource "aws_api_gateway_stage" "broker" {
  rest_api_id           = aws_api_gateway_rest_api.broker.id
  deployment_id         = aws_api_gateway_deployment.broker.id
  stage_name            = var.stage_name
  cache_cluster_enabled = false
  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.api.arn
    format          = jsonencode({ requestId = "$context.requestId", status = "$context.status", latencyMs = "$context.responseLatency" })
  }
  tags = local.tags
}
resource "aws_api_gateway_method_settings" "broker" {
  rest_api_id = aws_api_gateway_rest_api.broker.id
  stage_name  = aws_api_gateway_stage.broker.stage_name
  method_path = "*/*"
  settings {
    metrics_enabled        = true
    logging_level          = "OFF"
    data_trace_enabled     = false
    caching_enabled        = false
    throttling_burst_limit = 20
    throttling_rate_limit  = 10
  }
}
resource "aws_iam_role_policy" "dispatcher" {
  name = "${var.name_prefix}-isolated-dispatch"
  role = var.dispatcher_role_name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow", Action = ["ecs:RunTask"], Resource = [aws_ecs_task_definition.runner.arn],
      Condition = { ArnEquals = { "ecs:cluster" = aws_ecs_cluster.drills.arn } }
      }, {
      Effect    = "Allow", Action = ["ecs:DescribeTasks", "ecs:StopTask"], Resource = ["${local.prefix}:ecs:${local.region}:${local.account}:task/${local.cluster_name}/*"],
      Condition = { ArnEquals = { "ecs:cluster" = aws_ecs_cluster.drills.arn } }
      }, {
      # This read action has no resource-level support in the official ECS authorization reference.
      Effect = "Allow", Action = ["ecs:DescribeTaskDefinition"], Resource = ["*"]
      }, {
      Effect    = "Allow", Action = ["ecs:ListTasks"], Resource = ["*"],
      Condition = { ArnEquals = { "ecs:cluster" = aws_ecs_cluster.drills.arn } }
      }, {
      Effect    = "Allow", Action = ["iam:PassRole"], Resource = [aws_iam_role.task.arn, aws_iam_role.execution.arn],
      Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
    }]
  })
  depends_on = [aws_route53_resolver_firewall_rule_group_association.drill, aws_route53_resolver_firewall_config.drill, aws_api_gateway_stage.broker, aws_api_gateway_method_settings.broker, aws_iam_role_policy.task, aws_iam_role_policy.execution, aws_vpc_endpoint.s3]
}
