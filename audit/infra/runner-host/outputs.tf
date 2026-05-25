output "instance_id" {
  value = aws_instance.audit_host.id
}

output "status_object" {
  value = "s3://${var.artifact_bucket}/${var.artifact_prefix}/host-status.json"
}
