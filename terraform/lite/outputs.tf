output "frontend_bucket_name" {
  description = "S3 bucket for the built web app."
  value       = aws_s3_bucket.frontend.id
}

output "uploads_bucket_name" {
  description = "S3 bucket for uploaded files."
  value       = aws_s3_bucket.uploads.id
}

output "cloudfront_distribution_id" {
  description = "CloudFront distribution ID."
  value       = aws_cloudfront_distribution.app.id
}

output "frontend_url" {
  description = "URL for the deployed app."
  value       = local.app_base_url
}

output "api_instance_id" {
  description = "EC2 instance ID for SSM deployments."
  value       = aws_instance.api.id
}

output "api_instance_public_dns" {
  description = "Public DNS name for the API origin."
  value       = aws_eip.api.public_dns
}

output "api_elastic_ip" {
  description = "Elastic IP address for the API origin."
  value       = aws_eip.api.public_ip
}

output "ecr_repository_url" {
  description = "ECR repository URL for the API image."
  value       = aws_ecr_repository.api.repository_url
}

output "ssm_parameter_prefix" {
  description = "SSM parameter prefix loaded by the API."
  value       = local.ssm_prefix
}

output "database_instance_class" {
  description = "Current RDS instance class."
  value       = aws_db_instance.postgres.instance_class
}

output "gitlab_deploy_role_arn" {
  description = "IAM role ARN for GitLab OIDC deployments when enabled."
  value       = local.create_gitlab_deploy_role ? aws_iam_role.gitlab_deploy[0].arn : null
}
