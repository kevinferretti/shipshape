output "artifact_bucket" {
  value = aws_s3_bucket.artifacts.bucket
}

output "viewer_bucket" {
  value = aws_s3_bucket.viewer.bucket
}

output "viewer_cloudfront_domain" {
  value = aws_cloudfront_distribution.viewer.domain_name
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
