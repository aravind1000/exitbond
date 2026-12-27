resource "aws_ecs_cluster" "main" {
  name = local.name
  setting {
    name  = "containerInsights"
    value = "enhanced"
  }
}
resource "aws_kms_key" "logs" {
  description             = "${local.name} CloudWatch log encryption"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Principal = { AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root" }, Action = "kms:*", Resource = "*" },
    { Effect = "Allow", Principal = { Service = "logs.${var.region}.amazonaws.com" }, Action = ["kms:Encrypt", "kms:Decrypt", "kms:ReEncrypt*", "kms:GenerateDataKey*", "kms:DescribeKey"], Resource = "*", Condition = { ArnLike = { "kms:EncryptionContext:aws:logs:arn" = "arn:aws:logs:${var.region}:${data.aws_caller_identity.current.account_id}:log-group:/exitbond/${var.environment}/*" } } }
  ] })
}
resource "aws_cloudwatch_log_group" "service" {
  for_each          = merge(local.services, { recovery = 0, status = 0 })
  name              = "/exitbond/${var.environment}/${each.key}"
  retention_in_days = 365
  kms_key_id        = aws_kms_key.logs.arn
}
resource "aws_iam_role" "execution" {
  for_each           = merge(local.services, { recovery = 0 })
  name               = "${local.name}-${each.key}-execution"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "ecs-tasks.amazonaws.com" }, Action = "sts:AssumeRole" }] })
}
resource "aws_iam_role_policy_attachment" "execution" {
  for_each   = aws_iam_role.execution
  role       = each.value.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}
resource "aws_iam_role_policy" "execution_secrets" {
  for_each = { for key, role in aws_iam_role.execution : key => role if length(local.workload_secrets[key]) > 0 }
  role     = each.value.name
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = [for arn in values(local.workload_secrets[each.key]) : regex("^arn:aws:secretsmanager:[^:]+:[^:]+:secret:[^:]+", arn)] },
    { Effect = "Allow", Action = ["kms:Decrypt"], Resource = [aws_kms_key.platform.arn], Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.${var.region}.amazonaws.com" } } }
  ] })
}
resource "aws_iam_role" "task" {
  for_each           = merge(local.services, { recovery = 0 })
  name               = "${local.name}-${each.key}-task"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "ecs-tasks.amazonaws.com" }, Action = "sts:AssumeRole", Condition = { StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }, ArnLike = { "aws:SourceArn" = "arn:aws:ecs:${var.region}:${data.aws_caller_identity.current.account_id}:*" } } }] })
}
resource "aws_iam_role_policy" "credential_keys" {
  for_each = toset(["api", "worker", "recovery"])
  role     = aws_iam_role.task[each.key].name
  policy   = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"], Resource = [aws_kms_key.platform.arn] }] })
}
resource "aws_iam_role_policy" "report_signing" {
  role   = aws_iam_role.task["recovery"].name
  policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["kms:Sign", "kms:GetPublicKey"], Resource = [var.report_signing_key_arn] }] })
}
resource "aws_service_discovery_private_dns_namespace" "main" {
  name = local.namespace
  vpc  = aws_vpc.main.id
}
resource "aws_service_discovery_service" "api" {
  name = "api"
  dns_config {
    namespace_id   = aws_service_discovery_private_dns_namespace.main.id
    routing_policy = "MULTIVALUE"
    dns_records {
      ttl  = 10
      type = "A"
    }
  }
}
locals {
  workload_secrets = { for key, _ in merge(local.services, { recovery = 0 }) : key => merge(lookup(var.service_secret_arns, key, {}), contains(["api", "worker", "recovery"], key) ? { CONNECTION_PROFILES_JSON = var.connection_profiles_secret_arn } : {}) }
  environment = {
    web      = { PORT = "4311", HOSTNAME = "0.0.0.0", PUBLIC_ORIGIN = "https://${var.web_hostname}", EXITBOND_API_ORIGIN = "http://api.${local.namespace}:4310", STATUS_ORIGIN = "https://${var.status_hostname}" }
    api      = { APP_ENV = var.environment, CUSTOMER_STORAGE_NETWORK_PROFILE = "same-region-gateway-v1", HOST = "0.0.0.0", PORT = "4310", AWS_REGION = var.region, OIDC_ISSUER = "https://${var.identity_hostname}/realms/exitbond", OIDC_CLIENT_ID = "exitbond-web", OIDC_REDIRECT_URI = "https://${var.web_hostname}/auth/callback", WEB_ORIGIN = "https://${var.web_hostname}", CREDENTIAL_KMS_KEY_ARN = aws_kms_key.platform.arn, WEBHOOK_KMS_KEY_ARN = aws_kms_key.platform.arn, CLAIM_EVIDENCE_KMS_KEY_ARN = aws_kms_key.platform.arn }
    worker   = { APP_ENV = var.environment, CUSTOMER_STORAGE_NETWORK_PROFILE = "same-region-gateway-v1", AWS_REGION = var.region, CREDENTIAL_KMS_KEY_ARN = aws_kms_key.platform.arn, ENCRYPTED_RECOVERY_WORK_ROOT = "/work/artifacts" }
    recovery = { APP_ENV = var.environment, CUSTOMER_STORAGE_NETWORK_PROFILE = "same-region-gateway-v1", AWS_REGION = var.region, CREDENTIAL_KMS_KEY_ARN = aws_kms_key.platform.arn, ENCRYPTED_RECOVERY_WORK_ROOT = "/work/artifacts" }
    identity = { KC_HOSTNAME = "https://${var.identity_hostname}", KC_HOSTNAME_STRICT = "true", KC_PROXY_HEADERS = "xforwarded", KC_HTTP_ENABLED = "true", KC_DB = "postgres", KC_DB_URL = "jdbc:postgresql://${aws_db_instance.postgres["identity"].address}:5432/keycloak?sslmode=verify-full", KC_HEALTH_ENABLED = "true", KC_METRICS_ENABLED = "true", KC_CACHE_STACK = "jdbc-ping", JAVA_OPTS_APPEND = "-Djava.net.preferIPv4Stack=true" }
  }
  commands = { web = null, api = null, worker = ["node", "--import", "tsx", "apps/worker/src/index.ts"], recovery = ["node", "--import", "tsx", "apps/worker/src/isolated-recovery.ts"], identity = ["start", "--optimized"] }
}
resource "aws_ecs_task_definition" "workload" {
  depends_on               = [terraform_data.network_preflight]
  for_each                 = merge(local.services, { recovery = 0 })
  family                   = "${local.name}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = each.key == "identity" ? 1024 : 512
  memory                   = each.key == "identity" ? 2048 : 1024
  execution_role_arn       = aws_iam_role.execution[each.key].arn
  task_role_arn            = aws_iam_role.task[each.key].arn
  ephemeral_storage { size_in_gib = 21 }
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  volume { name = "work" }
  volume { name = "tmp" }
  container_definitions = jsonencode([{
    name                   = each.key, image = var.images[each.key], essential = true, user = each.key == "identity" ? "1000" : "1000:1000",
    readonlyRootFilesystem = true, command = local.commands[each.key],
    environment            = [for key, value in local.environment[each.key] : { name = key, value = value }],
    secrets                = [for key, arn in local.workload_secrets[each.key] : { name = key, valueFrom = arn }],
    portMappings           = each.value > 0 ? [{ containerPort = each.value, protocol = "tcp" }] : [],
    linuxParameters        = { initProcessEnabled = true, capabilities = { drop = ["ALL"] } },
    mountPoints            = [{ sourceVolume = "work", containerPath = each.key == "identity" ? "/opt/keycloak/data" : "/work", readOnly = false }, { sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }],
    stopTimeout            = 120,
    logConfiguration       = { logDriver = "awslogs", options = { "awslogs-group" = aws_cloudwatch_log_group.service[each.key].name, "awslogs-region" = var.region, "awslogs-stream-prefix" = each.key, "mode" = "non-blocking", "max-buffer-size" = "4m" } }
  }])
}
resource "aws_lb" "public" {
  name                       = "${local.name}-tls"
  internal                   = false
  load_balancer_type         = "application"
  subnets                    = aws_subnet.public[*].id
  security_groups            = [aws_security_group.load_balancer.id]
  enable_deletion_protection = true
  drop_invalid_header_fields = true
}
resource "aws_lb_target_group" "http" {
  for_each             = { web = 4311, identity = 8080 }
  name                 = "${local.name}-${each.key}"
  port                 = each.value
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = aws_vpc.main.id
  deregistration_delay = 30
  health_check {
    path                = each.key == "identity" ? "/realms/master" : "/"
    matcher             = "200"
    interval            = 30
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}
resource "aws_lb_listener" "tls" {
  load_balancer_arn = aws_lb.public.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.tls_certificate_arn
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.http["web"].arn
  }
}
resource "aws_lb_listener_rule" "identity" {
  listener_arn = aws_lb_listener.tls.arn
  priority     = 10
  condition {
    host_header { values = [var.identity_hostname] }
  }
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.http["identity"].arn
  }
}
resource "aws_ecs_service" "service" {
  for_each                           = local.services
  name                               = each.key
  cluster                            = aws_ecs_cluster.main.id
  task_definition                    = aws_ecs_task_definition.workload[each.key].arn
  launch_type                        = "FARGATE"
  desired_count                      = each.key == "worker" ? 1 : 2
  enable_execute_command             = false
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [each.key == "identity" ? aws_security_group.identity.id : aws_security_group.tasks.id]
    assign_public_ip = false
  }
  dynamic "load_balancer" {
    for_each = contains(["web", "identity"], each.key) ? [each.key] : []
    content {
      target_group_arn = aws_lb_target_group.http[each.key].arn
      container_name   = each.key
      container_port   = each.value
    }
  }
  dynamic "service_registries" {
    for_each = each.key == "api" ? [1] : []
    content { registry_arn = aws_service_discovery_service.api.arn }
  }
  depends_on = [aws_lb_listener.tls, aws_lb_listener_rule.identity]
}
resource "aws_cloudwatch_metric_alarm" "database_storage" {
  for_each            = aws_db_instance.postgres
  alarm_name          = "${local.name}-${each.key}-storage-low"
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = 2
  metric_name         = "FreeStorageSpace"
  namespace           = "AWS/RDS"
  period              = 300
  statistic           = "Minimum"
  threshold           = 5368709120
  treat_missing_data  = "breaching"
  dimensions          = { DBInstanceIdentifier = each.value.identifier }
  alarm_actions       = [var.alert_topic_arn]
}
