variable "aws_region" {
  description = "AWS region for regional resources."
  type        = string
  default     = "us-east-1"
}

variable "project_name" {
  description = "Project name used in resource names and SSM parameter paths."
  type        = string
  default     = "ship"
}

variable "environment" {
  description = "Environment name used in resource names and SSM parameter paths."
  type        = string
  default     = "lite"
}

variable "app_domain_name" {
  description = "Optional custom app domain, for example ship.example.com. Requires route53_zone_id."
  type        = string
  default     = ""
}

variable "route53_zone_id" {
  description = "Optional Route53 hosted zone ID for app_domain_name."
  type        = string
  default     = ""
}

variable "api_instance_type" {
  description = "EC2 instance type for the single API host."
  type        = string
  default     = "t3.small"
}

variable "api_ami_architecture" {
  description = "AMI architecture for the API host. The default x86_64 matches the GitLab Docker build platform."
  type        = string
  default     = "x86_64"

  validation {
    condition     = contains(["arm64", "x86_64"], var.api_ami_architecture)
    error_message = "api_ami_architecture must be arm64 or x86_64."
  }
}

variable "api_root_volume_size" {
  description = "Root EBS volume size for the API host, in GB."
  type        = number
  default     = 30
}

variable "db_instance_class" {
  description = "RDS PostgreSQL instance class. Start with db.t4g.micro; upgrade to db.t4g.small if needed."
  type        = string
  default     = "db.t4g.micro"
}

variable "db_engine_version" {
  description = "RDS PostgreSQL engine version."
  type        = string
  default     = "16.8"
}

variable "db_allocated_storage" {
  description = "Initial RDS storage in GB."
  type        = number
  default     = 20
}

variable "db_max_allocated_storage" {
  description = "RDS storage autoscaling ceiling in GB."
  type        = number
  default     = 100
}

variable "db_backup_retention_period" {
  description = "RDS backup retention period in days."
  type        = number
  default     = 7
}

variable "db_skip_final_snapshot" {
  description = "Whether to skip a final RDS snapshot on destroy."
  type        = bool
  default     = true
}

variable "db_deletion_protection" {
  description = "Whether to protect the RDS instance from deletion."
  type        = bool
  default     = false
}

variable "cloudfront_price_class" {
  description = "CloudFront price class."
  type        = string
  default     = "PriceClass_100"
}

variable "force_destroy_buckets" {
  description = "Allow Terraform to destroy non-empty S3 buckets. Keep false for safer long-lived environments."
  type        = bool
  default     = false
}

variable "initial_api_image_tag" {
  description = "Optional image tag for the EC2 bootstrap script to deploy after first boot. Leave empty for CI to deploy later."
  type        = string
  default     = ""
}

variable "gitlab_oidc_provider_arn" {
  description = "Optional existing GitLab OIDC provider ARN. When set with gitlab_project_path, Terraform creates a deploy role."
  type        = string
  default     = ""
}

variable "gitlab_oidc_audience" {
  description = "OIDC audience expected from GitLab CI jobs."
  type        = string
  default     = "https://gitlab.com"
}

variable "gitlab_project_path" {
  description = "Optional GitLab project path, for example group/subgroup/project, allowed to assume the deploy role."
  type        = string
  default     = ""
}

variable "gitlab_deploy_ref" {
  description = "Git ref allowed to assume the deploy role."
  type        = string
  default     = "main"
}

variable "alarm_actions" {
  description = "Optional CloudWatch alarm action ARNs, such as an SNS topic."
  type        = list(string)
  default     = []
}
