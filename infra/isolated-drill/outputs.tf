output "task_definition_arn" { value = aws_ecs_task_definition.runner.arn }
output "cluster_arn" { value = aws_ecs_cluster.drills.arn }
output "task_role_arn" { value = aws_iam_role.task.arn }
output "broker_role_arn" { value = aws_iam_role.broker.arn }
output "broker_function_alias_arn" { value = aws_lambda_alias.broker.arn }
output "broker_origin" { value = "https://${aws_api_gateway_rest_api.broker.id}.execute-api.${local.region}.amazonaws.com/${var.stage_name}" }
output "private_subnet_ids" { value = [for subnet in aws_subnet.drill : subnet.id] }
output "task_security_group_ids" { value = [aws_security_group.task.id] }
output "required_dispatch_constraints" {
  value = { assignPublicIp = "DISABLED", enableExecuteCommand = false, platformVersion = "1.4.0", containerName = "drill", cpu = "512", memory = "2048", maxConcurrentTasks = 10 }
}
output "customer_restore_principal_candidate" {
  description = "Proposed new restore principal only. Customer-approved purpose-map/trust migration is mandatory before use; this output does not authorize access."
  value       = aws_iam_role.broker.arn
}
