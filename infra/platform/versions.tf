terraform {
  required_version = "= 1.16.3"
  required_providers {
    aws = { source = "hashicorp/aws", version = "= 6.65.0" }
  }
}
provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_ids[var.environment]]
  default_tags { tags = { Product = "ExitBond", Environment = var.environment, ManagedBy = "Terraform" } }
}
data "aws_caller_identity" "current" {}
data "aws_availability_zones" "available" { state = "available" }
locals {
  name      = "exitbond-${var.environment}"
  services  = { web = 4311, api = 4310, identity = 8080, worker = 0 }
  namespace = "${local.name}.internal"
}
