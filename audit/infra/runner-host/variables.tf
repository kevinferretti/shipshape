variable "aws_region" {
  type        = string
  description = "AWS region for the ephemeral audit host."
}

variable "run_id" {
  type        = string
  description = "Unique GitLab pipeline/job ID for this audit host."
}

variable "repo_url" {
  type        = string
  description = "Optional repository clone URL available to the audit host when source_bundle_uri is not set."
  default     = ""
}

variable "source_bundle_uri" {
  type        = string
  description = "Optional S3 URI for a git bundle containing the target source."
  default     = ""
}

variable "target_ref" {
  type        = string
  description = "Git ref or SHA to audit."
}

variable "audit_phase" {
  type        = string
  description = "Audit phase label."
}

variable "audit_suites" {
  type        = string
  description = "Comma-separated suite list or all."
}

variable "audit_allow_incomplete" {
  type        = string
  description = "Set to 1 to publish incomplete suite evidence without failing the orchestration job."
  default     = "false"
}

variable "audit_contract_version" {
  type        = string
  description = "Required audit contract version."
}

variable "artifact_bucket" {
  type        = string
  description = "S3 bucket where durable audit artifacts are written."
}

variable "artifact_prefix" {
  type        = string
  description = "S3 prefix for this audit host run."
}

variable "audit_index_database_url_secret_arn" {
  type        = string
  description = "Secrets Manager ARN containing AUDIT_INDEX_DATABASE_URL for ingestion."
}

variable "instance_type" {
  type        = string
  description = "Canonical audit host instance type."
  default     = "c7i.large"
}

variable "volume_size_gb" {
  type        = number
  description = "Audit host root volume size."
  default     = 80
}

variable "subnet_id" {
  type        = string
  description = "Subnet for the audit host. Leave empty to use the default VPC subnet."
  default     = ""
}

variable "security_group_ids" {
  type        = list(string)
  description = "Security groups for the audit host. Leave empty to create an egress-only group in the default VPC."
  default     = []
}
