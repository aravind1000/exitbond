variable "name_prefix" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,35}$", var.name_prefix))
    error_message = "Use a unique lowercase deployment prefix of 3-36 characters."
  }
}
variable "environment" {
  type = string
  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "Local emulators and test credentials are not valid deployment environments."
  }
}
variable "vpc_id" { type = string }
variable "isolated_subnets" {
  description = "Fresh non-overlapping IPv4 subnet CIDRs, keyed by availability zone. Dedicated route tables are created; never pass existing subnet IDs."
  type        = map(string)
  validation {
    condition     = length(var.isolated_subnets) >= 2 && alltrue([for cidr in values(var.isolated_subnets) : can(cidrnetmask(cidr))])
    error_message = "Provide at least two reviewed IPv4 subnet CIDRs in different availability zones."
  }
}
variable "database_host" {
  type = string
  validation {
    condition     = length(var.database_host) <= 253 && can(regex("^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\\.[a-z]{2,}$", var.database_host)) && !strcontains(var.database_host, "..")
    error_message = "Provide an exact lowercase reviewed database hostname, never a wildcard, URL, port or IP literal."
  }
}
variable "database_name" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9_]{0,62}$", var.database_name))
    error_message = "Use an explicit PostgreSQL database name."
  }
}
variable "database_security_group_id" { type = string }
variable "database_secret_arn" {
  description = "Exact Secrets Manager ARN; AWSCURRENT value contains environment and verified-TLS connectionString for exitbond_drill_broker only."
  type        = string
  validation {
    condition     = can(regex("^arn:aws:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[^*?]+$", var.database_secret_arn))
    error_message = "Provide an exact commercial AWS Secrets Manager ARN without wildcards."
  }
}
variable "database_secret_kms_key_arn" {
  description = "Customer-managed key protecting the database secret, if used. No key administration is granted."
  type        = string
  default     = null
  nullable    = true
}
variable "broker_zip_path" {
  description = "Locally built reviewed ZIP containing handler.mjs and migrations/. Terraform does not build or publish it."
  type        = string
}
variable "wrapping_keys" {
  type = list(object({ keyArn = string, publicKeySpkiBase64 = string, fingerprint = string }))
  validation {
    condition     = length(var.wrapping_keys) > 0 && alltrue([for key in var.wrapping_keys : can(regex("^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key/[a-zA-Z0-9-]+$", key.keyArn)) && can(regex("^[a-f0-9]{64}$", key.fingerprint))])
    error_message = "Pin full asymmetric key ARNs and SHA-256 SPKI fingerprints; aliases are forbidden."
  }
}
variable "report_key" {
  type = object({
    keyId               = string
    algorithm           = string
    publicKeySpkiBase64 = string
    fingerprint         = string
    validFrom           = string
    validUntil          = optional(string)
  })
  validation {
    condition     = var.report_key.algorithm == "ECDSA_SHA_256" && can(regex("^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key/[a-zA-Z0-9-]+$", var.report_key.keyId)) && can(regex("^[a-f0-9]{64}$", var.report_key.fingerprint))
    error_message = "Provide the exact ECDSA_SHA_256 managed report key ARN and public-key fingerprint."
  }
}
variable "customer_restore_access" {
  description = "Human-reviewed role-to-object-prefix bindings in this deployment region. Empty means no customer storage access. Updating this list does not replace customer trust/consent."
  type        = map(object({ object_arns = set(string) }))
  default     = {}
  validation {
    condition     = alltrue([for role, access in var.customer_restore_access : can(regex("^arn:aws:iam::[0-9]{12}:role/[^*?]+$", role)) && length(access.object_arns) > 0 && alltrue([for object in access.object_arns : can(regex("^arn:aws:s3:::[a-z0-9.-]+/[^*?]+/\\*$", object))])])
    error_message = "Use exact customer restore role ARNs and explicit non-root S3 object prefixes."
  }
}
variable "runner_image" {
  description = "Pre-published private ECR Linux image, pinned by digest; not a pull-through-cache first pull."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}\\.dkr\\.ecr\\.[a-z0-9-]+\\.amazonaws\\.com/[^@:]+@sha256:[a-f0-9]{64}$", var.runner_image))
    error_message = "A commercial private ECR image pinned by SHA-256 digest is required."
  }
}
variable "runner_repository_arn" { type = string }
variable "dispatcher_role_name" {
  description = "Existing platform dispatcher IAM role receiving only this task-definition/cluster launch and stop authority."
  type        = string
}
variable "stage_name" {
  type    = string
  default = "v1"
  validation {
    condition     = can(regex("^[a-z][a-z0-9]{0,15}$", var.stage_name))
    error_message = "Use a simple explicit API stage."
  }
}
variable "log_retention_days" {
  type    = number
  default = 90
}
variable "log_kms_key_arn" {
  type     = string
  default  = null
  nullable = true
}
variable "shared_endpoint_clients" {
  description = "Explicit existing VPC clients preserving service access when endpoint private DNS is enabled. Keys: ecr_api,ecr_dkr,logs,secretsmanager,kms,sts. Do not add the isolated task role here."
  type        = map(object({ security_group_ids = set(string), principal_arns = set(string) }))
  default     = {}
  validation {
    condition     = alltrue([for service, client in var.shared_endpoint_clients : contains(["ecr_api", "ecr_dkr", "logs", "secretsmanager", "kms", "sts"], service) && alltrue([for arn in client.principal_arns : can(regex("^arn:aws:iam::[0-9]{12}:role/[^*?]+$", arn))])])
    error_message = "Only explicitly reviewed service clients and exact role ARNs are allowed."
  }
}
variable "tags" {
  type    = map(string)
  default = {}
}
