# VPC resolver DNS bypasses security-group egress filtering. Apply only after reviewing
# every existing VPC client; this association is intentionally VPC-wide and fail-closed.
variable "additional_dns_allow_domains" {
  description = "Exact reviewed hostnames needed by existing VPC applications/RDS CNAME targets. No wildcards, URLs, IP literals or arbitrary customer suffixes."
  type        = set(string)
  default     = []
  validation {
    condition     = alltrue([for domain in var.additional_dns_allow_domains : length(domain) <= 253 && can(regex("^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\\.[a-z]{2,}$", domain)) && !strcontains(domain, "..")])
    error_message = "Only exact lowercase reviewed DNS hostnames are allowed."
  }
}
locals {
  storage_buckets = distinct(concat(["prod-${local.region}-starport-layer-bucket"], flatten([
    for access in values(var.customer_restore_access) : [for arn in access.object_arns : regex("^arn:aws:s3:::([^/]+)/", arn)[0]]
  ])))
  dns_allowed = sort(distinct(concat([
    var.database_host,
    "${aws_api_gateway_rest_api.broker.id}.execute-api.${local.region}.amazonaws.com",
    split("/", var.runner_image)[0],
    "api.ecr.${local.region}.amazonaws.com",
    "logs.${local.region}.amazonaws.com",
    "secretsmanager.${local.region}.amazonaws.com",
    "kms.${local.region}.amazonaws.com",
    "sts.${local.region}.amazonaws.com",
    "s3.${local.region}.amazonaws.com"
    ], flatten([for bucket in local.storage_buckets : [
      "${bucket}.s3.${local.region}.amazonaws.com",
      "${bucket}.s3-${local.region}.amazonaws.com",
      "${bucket}.s3.amazonaws.com"
  ]]), tolist(var.additional_dns_allow_domains))))
  runner_image_segments          = split("/", split("@", var.runner_image)[0])
  runner_expected_repository_arn = "arn:aws:ecr:${local.region}:${split(".", local.runner_image_segments[0])[0]}:repository/${join("/", slice(local.runner_image_segments, 1, length(local.runner_image_segments)))}"
}
resource "aws_route53_resolver_firewall_domain_list" "approved" {
  name    = "${var.name_prefix}-drill-approved"
  domains = local.dns_allowed
  tags    = local.tags
}
resource "aws_route53_resolver_firewall_domain_list" "all" {
  name    = "${var.name_prefix}-drill-default-deny"
  domains = ["*"]
  tags    = local.tags
}
resource "aws_route53_resolver_firewall_rule_group" "drill" {
  name = "${var.name_prefix}-drill-dns"
  tags = local.tags
}
resource "aws_route53_resolver_firewall_rule" "approved" {
  name                               = "ApprovedExactNames"
  action                             = "ALLOW"
  firewall_domain_list_id            = aws_route53_resolver_firewall_domain_list.approved.id
  firewall_rule_group_id             = aws_route53_resolver_firewall_rule_group.drill.id
  priority                           = 100
  firewall_domain_redirection_action = "INSPECT_REDIRECTION_DOMAIN"
}
resource "aws_route53_resolver_firewall_rule" "deny" {
  name                    = "DenyUnapprovedNames"
  action                  = "BLOCK"
  block_response          = "NXDOMAIN"
  firewall_domain_list_id = aws_route53_resolver_firewall_domain_list.all.id
  firewall_rule_group_id  = aws_route53_resolver_firewall_rule_group.drill.id
  priority                = 200
}
resource "aws_route53_resolver_firewall_rule_group_association" "drill" {
  name                   = "${var.name_prefix}-drill-dns"
  firewall_rule_group_id = aws_route53_resolver_firewall_rule_group.drill.id
  vpc_id                 = var.vpc_id
  priority               = 100
  mutation_protection    = "ENABLED"
  depends_on             = [aws_route53_resolver_firewall_rule.approved, aws_route53_resolver_firewall_rule.deny]
  tags                   = local.tags
}
resource "aws_route53_resolver_firewall_config" "drill" {
  resource_id        = var.vpc_id
  firewall_fail_open = "DISABLED"
}
output "dns_allowed_domains" { value = local.dns_allowed }
