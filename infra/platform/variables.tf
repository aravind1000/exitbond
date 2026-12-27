variable "environment" {
  type = string
  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "Select staging or production; each must have its own state and AWS account."
  }


}

variable "region" {
  type = string
}

variable "account_ids" {
  type = map(string)
  validation {
    condition     = length(distinct(values(var.account_ids))) == 2 && alltrue([for key in ["staging", "production"] : can(regex("^[0-9]{12}$", var.account_ids[key]))])
    error_message = "Provide distinct staging and production AWS account IDs."
  }


}

variable "vpc_cidr" {
  type = string
  validation {
    condition     = can(cidrsubnet(var.vpc_cidr, 8, 4)) && var.vpc_cidr != "0.0.0.0/0"
    error_message = "Provide an approved non-overlapping private network CIDR with room for subnets."
  }


}

variable "web_hostname" {
  type = string
}

variable "identity_hostname" {
  type = string
}

variable "tls_certificate_arn" {
  type = string
  validation {
    condition     = can(regex("^arn:aws:acm:", var.tls_certificate_arn))
    error_message = "Provide the approved regional ACM certificate covering both hostnames."
  }


}

variable "images" {
  type = map(string)
  validation {
    condition     = alltrue([for key in ["web", "api", "worker", "recovery", "identity", "status"] : can(regex("@sha256:[a-f0-9]{64}$", var.images[key]))])
    error_message = "Every workload must use a reviewed immutable image digest; no tag or default image is accepted."
  }


}

variable "service_secret_arns" {
  type = map(map(string))
  validation {
    condition     = alltrue(flatten([for _, entries in var.service_secret_arns : [for _, arn in entries : can(regex("^arn:aws:secretsmanager:", arn))]]))
    error_message = "Only existing managed-secret ARNs are accepted; never place secret values in Terraform variables/state."
  }


}

variable "database_engine_version" {
  type = string
  validation {
    condition     = can(regex("^17\\.[0-9]+$", var.database_engine_version))
    error_message = "Provide an exact PostgreSQL 17 minor verified available in the selected AWS region."
  }


}

variable "database_instance_class" {
  type = string
}

variable "cache_engine_version" {
  type = string
}

variable "cache_node_type" {
  type = string
}

variable "cache_auth_token" {
  type      = string
  sensitive = true
  ephemeral = true
}

variable "cache_auth_token_version" {
  type = number
}

variable "alert_topic_arn" {
  type = string
}

variable "approved_customer_roles" {
  type = object({ export = set(string), restore = set(string), maintenance = set(string) })
  validation {
    condition     = alltrue(flatten([for _, arns in var.approved_customer_roles : [for arn in arns : can(regex("^arn:aws:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]+$", arn))]]))
    error_message = "Explicit customer temporary-role ARNs only; wildcard assume-role authority is prohibited."
  }


}

variable "storage_verification_database_secret_arns" {
  type = object({ export = string, restore = string, maintenance = string })
  validation {
    condition     = alltrue([for arn in values(var.storage_verification_database_secret_arns) : can(regex("^arn:aws:secretsmanager:", arn))])
    error_message = "Each storage purpose requires its own managed database credential ARN."
  }
}

variable "report_signing_key_arn" {
  type = string
  validation {
    condition     = can(regex("^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key/", var.report_signing_key_arn))
    error_message = "Provide an existing separately controlled asymmetric report-signing KMS key ARN."
  }
}

variable "connection_profiles_secret_arn" {
  type = string
}

variable "status_hostname" {
  type = string
}

variable "status_tls_certificate_arn" {
  type = string
}

variable "status_probes" {
  type = map(string)
  validation {
    condition     = length(var.status_probes) > 0 && alltrue([for _, url in var.status_probes : can(regex("^https://[A-Za-z0-9.-]+/", url)) && !can(regex("[?@#]", url))])
    error_message = "Supply approved HTTPS health URLs without credentials, queries or fragments; responses are never published."
  }


}

variable "monthly_budget_usd" {
  type = number
  validation {
    condition     = var.monthly_budget_usd > 0
    error_message = "An accountable operator must set an explicit monthly operating budget before planning."
  }


}
