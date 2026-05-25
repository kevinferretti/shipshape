resource "aws_cloudwatch_metric_alarm" "api_cpu_high" {
  alarm_name          = "${local.name_prefix}-api-cpu-high"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3
  metric_name         = "CPUUtilization"
  namespace           = "AWS/EC2"
  period              = 300
  statistic           = "Average"
  threshold           = 80
  alarm_description   = "API host CPU is above 80% for 15 minutes."
  alarm_actions       = var.alarm_actions

  dimensions = {
    InstanceId = aws_instance.api.id
  }
}

locals {
  db_metric_identifier = coalesce(aws_db_instance.postgres.identifier, "${local.name_prefix}-postgres")
}

resource "aws_cloudwatch_metric_alarm" "db_cpu_high" {
  alarm_name          = "${local.name_prefix}-db-cpu-high"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3
  metric_name         = "CPUUtilization"
  namespace           = "AWS/RDS"
  period              = 300
  statistic           = "Average"
  threshold           = 80
  alarm_description   = "PostgreSQL CPU is above 80% for 15 minutes."
  alarm_actions       = var.alarm_actions

  dimensions = {
    DBInstanceIdentifier = local.db_metric_identifier
  }
}

resource "aws_cloudwatch_metric_alarm" "db_memory_low" {
  alarm_name          = "${local.name_prefix}-db-memory-low"
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = 3
  metric_name         = "FreeableMemory"
  namespace           = "AWS/RDS"
  period              = 300
  statistic           = "Average"
  threshold           = 104857600
  alarm_description   = "PostgreSQL freeable memory is below 100 MB for 15 minutes."
  alarm_actions       = var.alarm_actions

  dimensions = {
    DBInstanceIdentifier = local.db_metric_identifier
  }
}

resource "aws_cloudwatch_metric_alarm" "db_connections_high" {
  alarm_name          = "${local.name_prefix}-db-connections-high"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3
  metric_name         = "DatabaseConnections"
  namespace           = "AWS/RDS"
  period              = 300
  statistic           = "Average"
  threshold           = 50
  alarm_description   = "PostgreSQL has more than 50 open connections for 15 minutes."
  alarm_actions       = var.alarm_actions

  dimensions = {
    DBInstanceIdentifier = local.db_metric_identifier
  }
}
