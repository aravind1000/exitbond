output "application_load_balancer" {
  value = aws_lb.public.dns_name
}
output "status_load_balancer" {
  value = aws_lb.status.dns_name
}
output "application_database_endpoint" {
  value = aws_db_instance.postgres["application"].endpoint
}
output "identity_database_endpoint" {
  value = aws_db_instance.postgres["identity"].endpoint
}
output "redis_endpoint" {
  value = aws_elasticache_replication_group.queue.primary_endpoint_address
}
output "task_role_arns" {
  value = { for name, role in aws_iam_role.task : name => role.arn }
}
output "recovery_task_definition" {
  value = aws_ecs_task_definition.workload["recovery"].arn
}
output "recovery_subnets" {
  value = aws_subnet.private[*].id
}
output "status_history_file_system" {
  value = aws_efs_file_system.status.id
}
output "platform_credential_key" {
  value = aws_kms_key.platform.arn
}
