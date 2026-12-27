resource "aws_ecs_cluster" "status" {
  setting {
    name  = "containerInsights"
    value = "enhanced"
  }
  name = "${local.name}-status"
}

resource "aws_security_group" "status_tls" {
  description = "Independent public HTTPS status entrypoint"
  name        = "${local.name}-status-tls"
  vpc_id      = aws_vpc.main.id
}
resource "aws_security_group" "status_task" {
  description = "Private status observer task with reviewed probe and history access"
  name        = "${local.name}-status-task"
  vpc_id      = aws_vpc.main.id
}
resource "aws_security_group" "status_files" {
  description = "Status history filesystem access from its single writer task only"
  name        = "${local.name}-status-files"
  vpc_id      = aws_vpc.main.id
}
resource "aws_kms_key" "status" {
  description             = "Independent observational status history, not customer source documents"
  enable_key_rotation     = true
  deletion_window_in_days = 30
}
resource "aws_efs_file_system" "status" {
  creation_token = "${local.name}-status"
  encrypted      = true
  kms_key_id     = aws_kms_key.status.arn
  lifecycle { prevent_destroy = true }
}
resource "aws_efs_backup_policy" "status" {
  file_system_id = aws_efs_file_system.status.id
  backup_policy { status = "ENABLED" }
}
resource "aws_efs_access_point" "status" {
  file_system_id = aws_efs_file_system.status.id
  posix_user {
    uid = 1000
    gid = 1000
  }
  root_directory {
    path = "/status"
    creation_info {
      owner_uid   = 1000
      owner_gid   = 1000
      permissions = "0700"
    }
  }
}
resource "aws_efs_mount_target" "status" {
  count           = 2
  file_system_id  = aws_efs_file_system.status.id
  subnet_id       = aws_subnet.private[count.index].id
  security_groups = [aws_security_group.status_files.id]
}
resource "aws_iam_role" "status_execution" {
  name               = "${local.name}-status-execution"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "ecs-tasks.amazonaws.com" }, Action = "sts:AssumeRole" }] })
}
resource "aws_iam_role_policy_attachment" "status_execution" {
  role       = aws_iam_role.status_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}
resource "aws_iam_role" "status_task" {
  name               = "${local.name}-status-task"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "ecs-tasks.amazonaws.com" }, Action = "sts:AssumeRole", Condition = { StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id } } }] })
}
resource "aws_iam_role_policy" "status_files" {
  role   = aws_iam_role.status_task.name
  policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"], Resource = aws_efs_file_system.status.arn, Condition = { StringEquals = { "elasticfilesystem:AccessPointArn" = aws_efs_access_point.status.arn } } }] })
}
resource "aws_efs_file_system_policy" "status" {
  file_system_id = aws_efs_file_system.status.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Deny", Principal = "*", Action = "elasticfilesystem:*", Resource = aws_efs_file_system.status.arn, Condition = { Bool = { "aws:SecureTransport" = "false" } } },
    { Effect = "Allow", Principal = { AWS = aws_iam_role.status_task.arn }, Action = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"], Resource = aws_efs_file_system.status.arn, Condition = { StringEquals = { "elasticfilesystem:AccessPointArn" = aws_efs_access_point.status.arn } } }
  ] })
}
resource "aws_ecs_task_definition" "status" {
  depends_on               = [terraform_data.network_preflight]
  family                   = "${local.name}-status"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.status_execution.arn
  task_role_arn            = aws_iam_role.status_task.arn
  volume {
    name = "history"
    efs_volume_configuration {
      file_system_id     = aws_efs_file_system.status.id
      transit_encryption = "ENABLED"
      authorization_config {
        access_point_id = aws_efs_access_point.status.id
        iam             = "ENABLED"
      }
    }
  }
  volume { name = "tmp" }
  container_definitions = jsonencode([{
    name             = "status", image = var.images["status"], essential = true, user = "1000:1000", readonlyRootFilesystem = true,
    command          = ["node", "--import", "tsx", "apps/status/src/index.ts"],
    environment      = [{ name = "STATUS_CONFIG_JSON", value = jsonencode({ environment = var.environment, host = "0.0.0.0", port = 4312, directory = "/work/status", probes = [for name, url in var.status_probes : { component = name, url = url, intervalSeconds = 60, timeoutMs = 5000, expectedStatus = 200 }] }) }],
    portMappings     = [{ containerPort = 4312, protocol = "tcp" }],
    linuxParameters  = { initProcessEnabled = true, capabilities = { drop = ["ALL"] } },
    mountPoints      = [{ sourceVolume = "history", containerPath = "/work/status", readOnly = false }, { sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }],
    logConfiguration = { logDriver = "awslogs", options = { "awslogs-group" = aws_cloudwatch_log_group.service["status"].name, "awslogs-region" = var.region, "awslogs-stream-prefix" = "status" } }
  }])
}
resource "aws_lb" "status" {
  name                       = "${local.name}-status"
  internal                   = false
  load_balancer_type         = "application"
  subnets                    = aws_subnet.public[*].id
  security_groups            = [aws_security_group.status_tls.id]
  enable_deletion_protection = true
  drop_invalid_header_fields = true
}
resource "aws_lb_target_group" "status" {
  name        = "${local.name}-status"
  port        = 4312
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.main.id
  health_check {
    path    = "/health/live"
    matcher = "200"
  }
}
resource "aws_lb_listener" "status" {
  load_balancer_arn = aws_lb.status.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.status_tls_certificate_arn
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.status.arn
  }
}
resource "aws_ecs_service" "status" {
  name                               = "status"
  cluster                            = aws_ecs_cluster.status.id
  task_definition                    = aws_ecs_task_definition.status.arn
  launch_type                        = "FARGATE"
  desired_count                      = 1
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100
  enable_execute_command             = false
  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.status_task.id]
    assign_public_ip = false
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.status.arn
    container_name   = "status"
    container_port   = 4312
  }
  depends_on = [aws_lb_listener.status, aws_efs_mount_target.status]
}
resource "aws_cloudwatch_metric_alarm" "status_unhealthy" {
  alarm_name          = "${local.name}-status-unhealthy"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "UnHealthyHostCount"
  namespace           = "AWS/ApplicationELB"
  period              = 60
  statistic           = "Maximum"
  threshold           = 0
  treat_missing_data  = "breaching"
  dimensions          = { LoadBalancer = aws_lb.status.arn_suffix, TargetGroup = aws_lb_target_group.status.arn_suffix }
  alarm_actions       = [var.alert_topic_arn]
}
