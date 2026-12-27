resource "aws_iam_role" "storage_maintenance" {
  name               = "${local.name}-storage-maintenance"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "ecs-tasks.amazonaws.com" }, Action = "sts:AssumeRole", Condition = { StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id } } }] })
}
locals {
  storage_roles = { export = aws_iam_role.task["worker"], restore = aws_iam_role.task["recovery"], maintenance = aws_iam_role.storage_maintenance }
}
resource "aws_iam_role_policy" "purpose_customer_roles" {
  for_each = { for purpose, arns in var.approved_customer_roles : purpose => arns if length(arns) > 0 }
  role     = local.storage_roles[each.key].name
  policy   = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["sts:AssumeRole"], Resource = sort(tolist(each.value)) }] })
}
resource "aws_iam_role" "storage_execution" {
  for_each           = local.storage_roles
  name               = "${local.name}-verify-${each.key}"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "ecs-tasks.amazonaws.com" }, Action = "sts:AssumeRole" }] })
}
resource "aws_iam_role_policy_attachment" "storage_execution" {
  for_each   = aws_iam_role.storage_execution
  role       = each.value.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}
resource "aws_iam_role_policy" "storage_database_secret" {
  for_each = local.storage_roles
  role     = aws_iam_role.storage_execution[each.key].name
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = [var.storage_verification_database_secret_arns[each.key]] },
    { Effect = "Allow", Action = ["kms:Decrypt"], Resource = [aws_kms_key.platform.arn], Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.${var.region}.amazonaws.com" } } }
  ] })
}
resource "aws_ecs_task_definition" "storage_verification" {
  depends_on               = [terraform_data.network_preflight]
  for_each                 = local.storage_roles
  family                   = "${local.name}-verify-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.storage_execution[each.key].arn
  task_role_arn            = each.value.arn
  volume { name = "tmp" }
  container_definitions = jsonencode([{
    name             = "verification", image = var.images["worker"], essential = true, user = "1000:1000", readonlyRootFilesystem = true,
    command          = ["node", "--import", "tsx", "apps/worker/src/storage-verification-entry.ts"],
    environment      = [{ name = "CUSTOMER_STORAGE_NETWORK_PROFILE", value = "same-region-gateway-v1" }, { name = "APP_ENV", value = var.environment }, { name = "AWS_REGION", value = var.region }, { name = "STORAGE_VERIFICATION_PURPOSE", value = each.key }],
    secrets          = [{ name = "STORAGE_VERIFICATION_DATABASE_URL", valueFrom = var.storage_verification_database_secret_arns[each.key] }],
    linuxParameters  = { initProcessEnabled = true, capabilities = { drop = ["ALL"] } },
    mountPoints      = [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }],
    logConfiguration = { logDriver = "awslogs", options = { "awslogs-group" = aws_cloudwatch_log_group.service["worker"].name, "awslogs-region" = var.region, "awslogs-stream-prefix" = "verify-${each.key}" } }
  }])
}
output "storage_platform_principals" {
  value = { for purpose, role in local.storage_roles : purpose => role.arn }
}
output "storage_verification_task_definitions" {
  value = { for purpose, task in aws_ecs_task_definition.storage_verification : purpose => task.arn }
}
