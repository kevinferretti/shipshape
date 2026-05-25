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

variable "api_host_subnet_id" {
  type        = string
  description = "Subnet ID for the tiny audit API host. Defaults to the first db_subnet_ids entry."
  default     = ""
}

variable "api_host_instance_type" {
  type        = string
  description = "EC2 instance type for the low-traffic audit API origin."
  default     = "t3.micro"
}

variable "api_host_ami_architecture" {
  type        = string
  description = "AMI architecture for the audit API host. The default x86_64 matches the GitLab Docker build platform."
  default     = "x86_64"

  validation {
    condition     = contains(["arm64", "x86_64"], var.api_host_ami_architecture)
    error_message = "api_host_ami_architecture must be arm64 or x86_64."
  }
}

variable "api_host_root_volume_size" {
  type        = number
  description = "Root EBS volume size for the audit API host, in GB."
  default     = 20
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

variable "audit_gitlab_token_secret_arn" {
  type        = string
  description = "Optional Secrets Manager ARN containing AUDIT_GITLAB_TOKEN for website-triggered audit runs."
  default     = ""
}

variable "audit_gitlab_api_url" {
  type        = string
  description = "GitLab API base URL used by the audit API run launcher."
  default     = "https://gitlab.com/api/v4"
}

variable "audit_gitlab_project_id" {
  type        = string
  description = "GitLab project ID or project path used by the audit API run launcher."
  default     = ""
}

variable "audit_gitlab_pipeline_ref" {
  type        = string
  description = "Branch or tag whose .gitlab-ci.yml should create audit pipelines."
  default     = "main"
}

variable "audit_gitlab_default_ref" {
  type        = string
  description = "Default branch/ref shown in the audit viewer commit picker."
  default     = "main"
}
