data "aws_ami" "ubuntu" {
  most_recent = true
  owners      = ["099720109477"]

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }
}

data "aws_vpc" "default" {
  default = true
}

data "aws_subnets" "default" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default.id]
  }
}

resource "aws_security_group" "audit_host" {
  count       = length(var.security_group_ids) == 0 ? 1 : 0
  name        = "shipshape-audit-host-${var.run_id}"
  description = "Egress-only security group for ephemeral audit host"
  vpc_id      = data.aws_vpc.default.id

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_iam_role" "audit_host" {
  name = "shipshape-audit-host-${var.run_id}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = "sts:AssumeRole"
      Principal = {
        Service = "ec2.amazonaws.com"
      }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.audit_host.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "audit_host" {
  role = aws_iam_role.audit_host.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = ["s3:PutObject", "s3:GetObject", "s3:ListBucket", "s3:PutObjectTagging"]
        Resource = [
          "arn:aws:s3:::${var.artifact_bucket}",
          "arn:aws:s3:::${var.artifact_bucket}/*"
        ]
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue", "ssm:GetParameter"]
        Resource = var.audit_index_database_url_secret_arn
      }
    ]
  })
}

resource "aws_iam_instance_profile" "audit_host" {
  name = "shipshape-audit-host-${var.run_id}"
  role = aws_iam_role.audit_host.name
}

resource "aws_instance" "audit_host" {
  ami                                  = data.aws_ami.ubuntu.id
  instance_type                        = var.instance_type
  iam_instance_profile                 = aws_iam_instance_profile.audit_host.name
  subnet_id                            = var.subnet_id != "" ? var.subnet_id : data.aws_subnets.default.ids[0]
  vpc_security_group_ids               = length(var.security_group_ids) > 0 ? var.security_group_ids : [aws_security_group.audit_host[0].id]
  associate_public_ip_address          = true
  instance_initiated_shutdown_behavior = "terminate"

  root_block_device {
    volume_size           = var.volume_size_gb
    volume_type           = "gp3"
    delete_on_termination = true
    encrypted             = true
  }

  user_data = templatefile("${path.module}/user-data.sh.tftpl", {
    repo_url               = var.repo_url
    source_bundle_uri      = var.source_bundle_uri
    target_ref             = var.target_ref
    audit_phase            = var.audit_phase
    audit_suites           = var.audit_suites
    audit_allow_incomplete = var.audit_allow_incomplete
    audit_contract_version = var.audit_contract_version
    artifact_bucket        = var.artifact_bucket
    artifact_prefix        = var.artifact_prefix
    db_secret_arn          = var.audit_index_database_url_secret_arn
    aws_region             = var.aws_region
  })

  tags = {
    Name             = "shipshape-audit-${var.run_id}"
    ShipshapeAudit   = "true"
    ShipshapeAuditId = var.run_id
  }
}
