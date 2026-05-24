variable "aws_region" {
  type        = string
  description = "AWS region for long-lived audit infrastructure."
}

variable "name_prefix" {
  type        = string
  description = "Prefix for audit infrastructure names."
  default     = "shipshape-audit"
}

variable "artifact_bucket_name" {
  type        = string
  description = "Globally unique S3 bucket name for durable audit evidence."
}

variable "viewer_bucket_name" {
  type        = string
  description = "Globally unique S3 bucket name for the static audit viewer."
}

variable "viewer_basic_auth_token" {
  type        = string
  description = "Base64 encoded username:password value used by the CloudFront Basic Auth gate. Leave empty to disable the gate."
  default     = ""
  sensitive   = true
}

variable "db_subnet_ids" {
  type        = list(string)
  description = "Private subnet IDs for the audit index database."
}

variable "db_security_group_ids" {
  type        = list(string)
  description = "Security groups allowed to reach the audit index database."
}

variable "db_username" {
  type        = string
  description = "Audit index database master username."
  sensitive   = true
}

variable "db_password" {
  type        = string
  description = "Audit index database master password."
  sensitive   = true
}

variable "db_deletion_protection" {
  type        = bool
  description = "Whether to prevent accidental deletion of the audit index database. Enable for durable shared environments."
  default     = false
}

variable "db_skip_final_snapshot" {
  type        = bool
  description = "Whether to skip the final RDS snapshot on destroy. Keep true for low-cost sandbox teardown."
  default     = true
}

variable "api_image" {
  type        = string
  description = "Container image URI for @ship/audit-api."
}

variable "worker_image" {
  type        = string
  description = "Container image URI for @ship/audit-worker."
}

variable "audit_index_database_url_secret_arn" {
  type        = string
  description = "Secrets Manager ARN containing AUDIT_INDEX_DATABASE_URL for API and worker tasks."
}
