variable "region" { type = string }
variable "customer_account_id" {
  type = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.customer_account_id))
    error_message = "Use the customer AWS account ID."
  }
}
variable "agreement_id" {
  type = string
  validation {
    condition     = can(regex("^[a-f0-9-]{36}$", var.agreement_id))
    error_message = "Use the approved agreement UUID."
  }
}
variable "external_id" {
  type = string
  validation {
    condition     = can(regex("^[a-f0-9-]{36}$", var.external_id))
    error_message = "Use ExitBond's unique per-customer external ID."
  }
}
variable "bucket_name" { type = string }
variable "platform_principals" {
  type = object({ export = string, restore = string, maintenance = string })
  validation {
    condition     = length(toset(values(var.platform_principals))) == 3 && alltrue([for arn in values(var.platform_principals) : can(regex("^arn:aws:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]+$", arn))])
    error_message = "Use three distinct exact IAM workload role ARNs: export, restore, maintenance. Wildcards and account roots are forbidden."
  }
}
variable "customer_admin_role_arn" { type = string }
variable "customer_recovery_role_arn" { type = string }
variable "immutable_retention_accepted" {
  type    = bool
  default = false
}
variable "immutable_retention_days" {
  type    = number
  default = 0
  validation {
    condition     = var.immutable_retention_days >= 0 && var.immutable_retention_days <= 36500
    error_message = "Review a retention period between zero and 36500 days."
  }
}
