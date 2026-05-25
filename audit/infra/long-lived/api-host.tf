data "aws_caller_identity" "current" {}

data "aws_ec2_managed_prefix_list" "cloudfront_origin_facing" {
  name = "com.amazonaws.global.cloudfront.origin-facing"
}

data "aws_ami" "amazon_linux_2023" {
  most_recent = true
  owners      = ["amazon"]

  filter {
    name   = "name"
    values = ["al2023-ami-2023.*-${var.api_host_ami_architecture}"]
  }

  filter {
    name   = "architecture"
    values = [var.api_host_ami_architecture]
  }

  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }
}

locals {
  audit_api_prefix   = "/api"
  api_host_subnet_id = var.api_host_subnet_id != "" ? var.api_host_subnet_id : var.db_subnet_ids[0]
}

data "aws_subnet" "api_host" {
  id = local.api_host_subnet_id
}

resource "aws_ecr_repository" "api" {
  name                 = "${var.name_prefix}-api"
  image_tag_mutability = "MUTABLE"
  force_delete         = true

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "api" {
  repository = aws_ecr_repository.api.name

  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Keep the most recent 25 audit API images"
        selection = {
          tagStatus   = "any"
          countType   = "imageCountMoreThan"
          countNumber = 25
        }
        action = {
          type = "expire"
        }
      }
    ]
  })
}

resource "aws_security_group" "api_host" {
  name        = "${var.name_prefix}-api-host"
  description = "ShipShape audit API origin"
  vpc_id      = data.aws_subnet.api_host.vpc_id

  ingress {
    description     = "HTTP from CloudFront origin-facing network"
    from_port       = 80
    to_port         = 80
    protocol        = "tcp"
    prefix_list_ids = [data.aws_ec2_managed_prefix_list.cloudfront_origin_facing.id]
  }

  egress {
    description = "Outbound internet and AWS API access"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group_rule" "db_ingress_from_api_host" {
  for_each = toset(var.db_security_group_ids)

  type                     = "ingress"
  description              = "PostgreSQL from audit API host"
  from_port                = 5432
  to_port                  = 5432
  protocol                 = "tcp"
  security_group_id        = each.value
  source_security_group_id = aws_security_group.api_host.id
}

resource "aws_iam_role" "api_host" {
  name = "${var.name_prefix}-api-host"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Service = "ec2.amazonaws.com"
        }
        Action = "sts:AssumeRole"
      }
    ]
  })
}

resource "aws_iam_role_policy_attachment" "api_host_ssm" {
  role       = aws_iam_role.api_host.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy_attachment" "api_host_ecr" {
  role       = aws_iam_role.api_host.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly"
}

resource "aws_iam_role_policy_attachment" "api_host_cloudwatch" {
  role       = aws_iam_role.api_host.name
  policy_arn = "arn:aws:iam::aws:policy/CloudWatchAgentServerPolicy"
}

resource "aws_iam_role_policy" "api_host_runtime" {
  name = "${var.name_prefix}-api-host-runtime"
  role = aws_iam_role.api_host.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = local.audit_api_secret_arns
      }
    ]
  })
}

resource "aws_iam_instance_profile" "api_host" {
  name = "${var.name_prefix}-api-host"
  role = aws_iam_role.api_host.name
}

resource "aws_instance" "api_host" {
  ami                         = data.aws_ami.amazon_linux_2023.id
  instance_type               = var.api_host_instance_type
  subnet_id                   = local.api_host_subnet_id
  vpc_security_group_ids      = [aws_security_group.api_host.id]
  iam_instance_profile        = aws_iam_instance_profile.api_host.name
  associate_public_ip_address = true
  user_data_replace_on_change = true

  user_data = templatefile("${path.module}/api-host-user-data.sh.tftpl", {
    aws_region                          = var.aws_region
    artifact_bucket                     = aws_s3_bucket.artifacts.bucket
    log_group_name                      = aws_cloudwatch_log_group.api.name
    audit_index_database_url_secret_arn = var.audit_index_database_url_secret_arn
    audit_gitlab_token_secret_arn       = var.audit_gitlab_token_secret_arn
    audit_gitlab_api_url                = var.audit_gitlab_api_url
    audit_gitlab_project_id             = var.audit_gitlab_project_id
    audit_gitlab_pipeline_ref           = var.audit_gitlab_pipeline_ref
    audit_gitlab_default_ref            = var.audit_gitlab_default_ref
    audit_api_prefix                    = local.audit_api_prefix
  })

  root_block_device {
    volume_size = var.api_host_root_volume_size
    volume_type = "gp3"
    encrypted   = true
  }

  metadata_options {
    http_endpoint = "enabled"
    http_tokens   = "required"
  }

  tags = {
    Name = "${var.name_prefix}-api-host"
  }
}

resource "aws_eip" "api_host" {
  domain = "vpc"

  tags = {
    Name = "${var.name_prefix}-api-host"
  }
}

resource "aws_eip_association" "api_host" {
  instance_id   = aws_instance.api_host.id
  allocation_id = aws_eip.api_host.id
}

resource "aws_cloudfront_cache_policy" "api_disabled" {
  name        = "${var.name_prefix}-api-disabled"
  comment     = "Disable caching for the audit API origin"
  default_ttl = 0
  max_ttl     = 0
  min_ttl     = 0

  parameters_in_cache_key_and_forwarded_to_origin {
    cookies_config {
      cookie_behavior = "none"
    }

    headers_config {
      header_behavior = "none"
    }

    query_strings_config {
      query_string_behavior = "none"
    }
  }
}

resource "aws_cloudfront_origin_request_policy" "api_all_viewer" {
  name    = "${var.name_prefix}-api-all-viewer"
  comment = "Forward viewer request data to the audit API origin"

  cookies_config {
    cookie_behavior = "all"
  }

  headers_config {
    header_behavior = "allViewerAndWhitelistCloudFront"
    headers {
      items = ["CloudFront-Forwarded-Proto"]
    }
  }

  query_strings_config {
    query_string_behavior = "all"
  }
}
