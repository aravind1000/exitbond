terraform {
  required_version = "= 1.16.3"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "= 6.65.0"
    }
  }
}
provider "aws" {
  region              = var.region
  allowed_account_ids = [var.customer_account_id]
  default_tags {
    tags = { Project = "ExitBond", ManagedBy = "customer", Agreement = var.agreement_id }
  }
}
locals {
  prefix = "exitbond/${var.agreement_id}"
  roles = {
    export      = { actions = ["s3:PutObject", "s3:ListMultipartUploadParts", "s3:AbortMultipartUpload"], kms = ["kms:GenerateDataKey", "kms:Decrypt"] }
    restore     = { actions = ["s3:GetObject", "s3:GetObjectVersion"], kms = ["kms:Decrypt"] }
    maintenance = { actions = ["s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"], kms = [] }
  }
}
data "aws_iam_policy_document" "customer_key" {
  statement {
    sid       = "CustomerRetainsAdministration"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${var.customer_account_id}:root", var.customer_admin_role_arn]
    }
  }
  statement {
    sid       = "CustomerIndependentRecovery"
    actions   = ["kms:Decrypt", "kms:DescribeKey"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = [var.customer_recovery_role_arn]
    }
  }
}
resource "aws_kms_key" "artifacts" {
  description             = "Customer-owned ExitBond artifact key ${var.agreement_id}"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy                  = data.aws_iam_policy_document.customer_key.json
  lifecycle { prevent_destroy = true }
}
resource "aws_s3_bucket" "artifacts" {
  bucket              = var.bucket_name
  object_lock_enabled = var.immutable_retention_accepted
  force_destroy       = false
  lifecycle {
    prevent_destroy = true
    precondition {
      condition     = !var.immutable_retention_accepted || var.immutable_retention_days > 0
      error_message = "Immutable retention needs an explicitly accepted positive period."
    }
  }
}
resource "aws_s3_bucket_ownership_controls" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  rule { object_ownership = "BucketOwnerEnforced" }
}
resource "aws_s3_bucket_public_access_block" "artifacts" {
  bucket                  = aws_s3_bucket.artifacts.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
resource "aws_s3_bucket_versioning" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  versioning_configuration { status = "Enabled" }
}
resource "aws_s3_bucket_server_side_encryption_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.artifacts.arn
    }
    bucket_key_enabled = false
  }
}
resource "aws_s3_bucket_object_lock_configuration" "artifacts" {
  count  = var.immutable_retention_accepted ? 1 : 0
  bucket = aws_s3_bucket.artifacts.id
  rule {
    default_retention {
      mode = "COMPLIANCE"
      days = var.immutable_retention_days
    }
  }
  depends_on = [aws_s3_bucket_versioning.artifacts]
}
data "aws_iam_policy_document" "trust" {
  for_each = local.roles
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "AWS"
      identifiers = [var.platform_principals[each.key]]
    }
    condition {
      test     = "StringEquals"
      variable = "sts:ExternalId"
      values   = [var.external_id]
    }
  }
}
resource "aws_iam_role" "access" {
  for_each             = local.roles
  name                 = "exitbond-${var.agreement_id}-${each.key}"
  assume_role_policy   = data.aws_iam_policy_document.trust[each.key].json
  max_session_duration = 3600
}
data "aws_iam_policy_document" "access" {
  for_each = local.roles
  statement {
    actions   = each.value.actions
    resources = ["${aws_s3_bucket.artifacts.arn}/${local.prefix}/*"]
  }
  statement {
    actions = [
      "s3:GetBucketLocation", "s3:GetEncryptionConfiguration", "s3:GetBucketVersioning",
      "s3:GetBucketPublicAccessBlock", "s3:GetBucketOwnershipControls"
    ]
    resources = [aws_s3_bucket.artifacts.arn]
  }
  statement {
    actions   = ["s3:ListBucket", "s3:ListBucketMultipartUploads"]
    resources = [aws_s3_bucket.artifacts.arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = [local.prefix, "${local.prefix}/*"]
    }
  }
  statement {
    actions   = ["iam:GetRole"]
    resources = [aws_iam_role.access[each.key].arn]
  }
  statement {
    actions   = ["kms:DescribeKey"]
    resources = [aws_kms_key.artifacts.arn]
  }
  dynamic "statement" {
    for_each = length(each.value.kms) > 0 ? [1] : []
    content {
      actions   = each.value.kms
      resources = [aws_kms_key.artifacts.arn]
      condition {
        test     = "StringEquals"
        variable = "kms:ViaService"
        values   = ["s3.${var.region}.amazonaws.com"]
      }
      condition {
        test     = "StringLike"
        variable = "kms:EncryptionContext:aws:s3:arn"
        values   = ["${aws_s3_bucket.artifacts.arn}/${local.prefix}/*"]
      }
    }
  }
}
resource "aws_iam_role_policy" "access" {
  for_each = local.roles
  role     = aws_iam_role.access[each.key].id
  policy   = data.aws_iam_policy_document.access[each.key].json
}
data "aws_iam_policy_document" "bucket" {
  statement {
    sid       = "RejectNonConditionalObjectCreation"
    effect    = "Deny"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.artifacts.arn}/${local.prefix}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Null"
      variable = "s3:if-none-match"
      values   = ["true"]
    }
    condition {
      test     = "Bool"
      variable = "s3:ObjectCreationOperation"
      values   = ["true"]
    }
  }
  statement {
    sid       = "RejectInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.artifacts.arn, "${aws_s3_bucket.artifacts.arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
  statement {
    sid       = "CustomerReadsWithoutPlatform"
    actions   = ["s3:GetObject", "s3:GetObjectVersion"]
    resources = ["${aws_s3_bucket.artifacts.arn}/${local.prefix}/*"]
    principals {
      type        = "AWS"
      identifiers = [var.customer_recovery_role_arn]
    }
  }
  statement {
    sid       = "CustomerInventory"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.artifacts.arn]
    principals {
      type        = "AWS"
      identifiers = [var.customer_recovery_role_arn]
    }
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = [local.prefix, "${local.prefix}/*"]
    }
  }
  statement {
    sid       = "RejectExplicitWrongEncryption"
    effect    = "Deny"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.artifacts.arn}/${local.prefix}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Null"
      variable = "s3:x-amz-server-side-encryption"
      values   = ["false"]
    }
    condition {
      test     = "StringNotEquals"
      variable = "s3:x-amz-server-side-encryption"
      values   = ["aws:kms"]
    }
  }
  statement {
    sid       = "RejectExplicitWrongKey"
    effect    = "Deny"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.artifacts.arn}/${local.prefix}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Null"
      variable = "s3:x-amz-server-side-encryption-aws-kms-key-id"
      values   = ["false"]
    }
    condition {
      test     = "StringNotEquals"
      variable = "s3:x-amz-server-side-encryption-aws-kms-key-id"
      values   = [aws_kms_key.artifacts.arn]
    }
  }
}
resource "aws_s3_bucket_policy" "artifacts" {
  bucket     = aws_s3_bucket.artifacts.id
  policy     = data.aws_iam_policy_document.bucket.json
  depends_on = [aws_s3_bucket_public_access_block.artifacts]
}
output "storage_configuration" {
  value = {
    customerAccountId  = var.customer_account_id
    region             = var.region
    allowedRegions     = [var.region]
    bucket             = aws_s3_bucket.artifacts.id
    kmsKeyArn          = aws_kms_key.artifacts.arn
    prefix             = local.prefix
    externalId         = var.external_id
    platformPrincipals = var.platform_principals
    exportRoleArn      = aws_iam_role.access["export"].arn
    restoreRoleArn     = aws_iam_role.access["restore"].arn
    maintenanceRoleArn = aws_iam_role.access["maintenance"].arn
  }
}
