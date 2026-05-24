locals {
  api_secrets = concat(
    [{
      name      = "AUDIT_INDEX_DATABASE_URL"
      valueFrom = var.audit_index_database_url_secret_arn
    }],
    var.audit_gitlab_token_secret_arn == "" ? [] : [{
      name      = "AUDIT_GITLAB_TOKEN"
      valueFrom = var.audit_gitlab_token_secret_arn
    }]
  )

  audit_api_secret_arns = compact([
    var.audit_index_database_url_secret_arn,
    var.audit_gitlab_token_secret_arn,
  ])
}

resource "aws_s3_bucket" "artifacts" {
  bucket = var.artifact_bucket_name
}

resource "aws_s3_bucket_versioning" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_public_access_block" "artifacts" {
  bucket                  = aws_s3_bucket.artifacts.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id

  rule {
    id     = "medium-term-human-readable-reports"
    status = "Enabled"

    filter {
      tag {
        key   = "retention_class"
        value = "medium"
      }
    }

    expiration {
      days = 180
    }
  }

  rule {
    id     = "short-term-debug-evidence"
    status = "Enabled"

    filter {
      tag {
        key   = "retention_class"
        value = "short"
      }
    }

    expiration {
      days = 30
    }
  }
}

resource "aws_s3_bucket" "viewer" {
  bucket = var.viewer_bucket_name
}

resource "aws_s3_bucket_public_access_block" "viewer" {
  bucket                  = aws_s3_bucket.viewer.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_cloudfront_origin_access_control" "viewer" {
  name                              = "${var.name_prefix}-viewer"
  description                       = "Private S3 access for the audit viewer"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_function" "viewer_basic_auth" {
  count   = var.viewer_basic_auth_token == "" ? 0 : 1
  name    = "${var.name_prefix}-viewer-basic-auth"
  runtime = "cloudfront-js-2.0"
  publish = true
  comment = "Basic authentication gate for the audit viewer"
  code    = <<-EOT
function handler(event) {
  var request = event.request;
  var headers = request.headers;
  var expected = 'Basic ${var.viewer_basic_auth_token}';

  if (headers.authorization && headers.authorization.value === expected) {
    return request;
  }

  return {
    statusCode: 401,
    statusDescription: 'Unauthorized',
    headers: {
      'www-authenticate': {
        value: 'Basic realm="ShipShape Audit Viewer"'
      },
      'cache-control': {
        value: 'no-store'
      }
    }
  };
}
EOT
}

resource "aws_cloudfront_distribution" "viewer" {
  depends_on = [aws_eip_association.api_host]

  enabled             = true
  default_root_object = "index.html"

  origin {
    domain_name              = aws_s3_bucket.viewer.bucket_regional_domain_name
    origin_id                = "viewer-s3"
    origin_access_control_id = aws_cloudfront_origin_access_control.viewer.id
  }

  origin {
    domain_name = aws_eip.api_host.public_dns
    origin_id   = "audit-api"

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "http-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  ordered_cache_behavior {
    path_pattern             = "${trimprefix(local.audit_api_prefix, "/")}/*"
    allowed_methods          = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods           = ["GET", "HEAD"]
    target_origin_id         = "audit-api"
    viewer_protocol_policy   = "redirect-to-https"
    compress                 = false
    cache_policy_id          = aws_cloudfront_cache_policy.api_disabled.id
    origin_request_policy_id = aws_cloudfront_origin_request_policy.api_all_viewer.id

    dynamic "function_association" {
      for_each = var.viewer_basic_auth_token == "" ? [] : [aws_cloudfront_function.viewer_basic_auth[0].arn]

      content {
        event_type   = "viewer-request"
        function_arn = function_association.value
      }
    }
  }

  default_cache_behavior {
    allowed_methods        = ["GET", "HEAD", "OPTIONS"]
    cached_methods         = ["GET", "HEAD"]
    target_origin_id       = "viewer-s3"
    viewer_protocol_policy = "redirect-to-https"

    forwarded_values {
      query_string = false

      cookies {
        forward = "none"
      }
    }

    dynamic "function_association" {
      for_each = var.viewer_basic_auth_token == "" ? [] : [aws_cloudfront_function.viewer_basic_auth[0].arn]

      content {
        event_type   = "viewer-request"
        function_arn = function_association.value
      }
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }
}

data "aws_iam_policy_document" "viewer_bucket" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.viewer.arn}/*"]

    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.viewer.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "viewer" {
  bucket = aws_s3_bucket.viewer.id
  policy = data.aws_iam_policy_document.viewer_bucket.json
}

resource "aws_db_subnet_group" "audit" {
  name       = "${var.name_prefix}-db"
  subnet_ids = var.db_subnet_ids
}

resource "aws_db_instance" "audit_index" {
  identifier              = "${var.name_prefix}-index"
  engine                  = "postgres"
  engine_version          = "16"
  instance_class          = "db.t4g.micro"
  allocated_storage       = 20
  storage_encrypted       = true
  username                = var.db_username
  password                = var.db_password
  db_name                 = "shipshape_audit"
  db_subnet_group_name    = aws_db_subnet_group.audit.name
  vpc_security_group_ids  = var.db_security_group_ids
  backup_retention_period = 7
  deletion_protection     = var.db_deletion_protection
  skip_final_snapshot     = var.db_skip_final_snapshot
}

resource "aws_sqs_queue" "finding_jobs" {
  name                       = "${var.name_prefix}-finding-jobs"
  visibility_timeout_seconds = 900
}

resource "aws_ecs_cluster" "audit" {
  name = "${var.name_prefix}-cluster"
}

resource "aws_cloudwatch_log_group" "api" {
  name              = "/shipshape/audit/api"
  retention_in_days = 30
}

resource "aws_cloudwatch_log_group" "worker" {
  name              = "/shipshape/audit/worker"
  retention_in_days = 30
}

resource "aws_iam_role" "task_execution" {
  name = "${var.name_prefix}-task-execution"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action = "sts:AssumeRole"
      Effect = "Allow"
      Principal = {
        Service = "ecs-tasks.amazonaws.com"
      }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "task_execution" {
  role       = aws_iam_role.task_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role" "task" {
  name = "${var.name_prefix}-task"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action = "sts:AssumeRole"
      Effect = "Allow"
      Principal = {
        Service = "ecs-tasks.amazonaws.com"
      }
    }]
  })
}

resource "aws_iam_role_policy" "task" {
  role = aws_iam_role.task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:ListBucket"]
        Resource = [aws_s3_bucket.artifacts.arn, "${aws_s3_bucket.artifacts.arn}/*"]
      },
      {
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:SendMessage", "sqs:GetQueueAttributes"]
        Resource = aws_sqs_queue.finding_jobs.arn
      },
      {
        Effect   = "Allow"
        Action   = ["bedrock:InvokeModel", "bedrock:Converse"]
        Resource = "*"
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = local.audit_api_secret_arns
      }
    ]
  })
}

resource "aws_ecs_task_definition" "api" {
  family                   = "${var.name_prefix}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.task.arn

  container_definitions = jsonencode([{
    name         = "audit-api"
    image        = var.api_image
    essential    = true
    portMappings = [{ containerPort = 4178 }]
    secrets      = local.api_secrets
    environment = [
      {
        name  = "AUDIT_ARTIFACT_BUCKET"
        value = aws_s3_bucket.artifacts.bucket
      },
      {
        name  = "AUDIT_INDEX_DATABASE_SSL"
        value = "require"
      },
      {
        name  = "AUDIT_GITLAB_API_URL"
        value = var.audit_gitlab_api_url
      },
      {
        name  = "AUDIT_GITLAB_PROJECT_ID"
        value = var.audit_gitlab_project_id
      },
      {
        name  = "AUDIT_GITLAB_PIPELINE_REF"
        value = var.audit_gitlab_pipeline_ref
      },
      {
        name  = "AUDIT_GITLAB_DEFAULT_REF"
        value = var.audit_gitlab_default_ref
      }
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.api.name
        awslogs-region        = var.aws_region
        awslogs-stream-prefix = "api"
      }
    }
  }])
}

resource "aws_ecs_task_definition" "worker" {
  family                   = "${var.name_prefix}-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.task.arn

  container_definitions = jsonencode([{
    name      = "audit-worker"
    image     = var.worker_image
    essential = true
    secrets = [{
      name      = "AUDIT_INDEX_DATABASE_URL"
      valueFrom = var.audit_index_database_url_secret_arn
    }]
    environment = [
      {
        name  = "AUDIT_ARTIFACT_BUCKET"
        value = aws_s3_bucket.artifacts.bucket
      },
      {
        name  = "AUDIT_FINDING_QUEUE_URL"
        value = aws_sqs_queue.finding_jobs.url
      },
      {
        name  = "AUDIT_INDEX_DATABASE_SSL"
        value = "require"
      }
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.worker.name
        awslogs-region        = var.aws_region
        awslogs-stream-prefix = "worker"
      }
    }
  }])
}
