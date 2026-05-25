output "artifact_bucket" {
  value = aws_s3_bucket.artifacts.bucket
}

output "viewer_bucket" {
  value = aws_s3_bucket.viewer.bucket
}

output "viewer_cloudfront_domain" {
  value = aws_cloudfront_distribution.viewer.domain_name
}

output "viewer_cloudfront_url" {
  value = "https://${aws_cloudfront_distribution.viewer.domain_name}"
}

output "audit_api_url" {
  value = "https://${aws_cloudfront_distribution.viewer.domain_name}${local.audit_api_prefix}"
}

output "audit_api_instance_id" {
  value = aws_instance.api_host.id
}

output "audit_api_ecr_repository_url" {
  value = aws_ecr_repository.api.repository_url
}

output "audit_index_endpoint" {
  value = aws_db_instance.audit_index.address
}

output "finding_queue_url" {
  value = aws_sqs_queue.finding_jobs.url
}

output "ecs_cluster_name" {
  value = aws_ecs_cluster.audit.name
}
