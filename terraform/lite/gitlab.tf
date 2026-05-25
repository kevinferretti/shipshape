locals {
  create_gitlab_deploy_role = var.gitlab_oidc_provider_arn != "" && var.gitlab_project_path != ""
  gitlab_oidc_host          = local.create_gitlab_deploy_role ? trimprefix(var.gitlab_oidc_provider_arn, "arn:aws:iam::${data.aws_caller_identity.current.account_id}:oidc-provider/") : ""
}

resource "aws_iam_role" "gitlab_deploy" {
  count = local.create_gitlab_deploy_role ? 1 : 0

  name = "${local.name_prefix}-gitlab-deploy"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Federated = var.gitlab_oidc_provider_arn
        }
        Action = "sts:AssumeRoleWithWebIdentity"
        Condition = {
          StringEquals = {
            "${local.gitlab_oidc_host}:aud" = var.gitlab_oidc_audience
          }
          StringLike = {
            "${local.gitlab_oidc_host}:sub" = "project_path:${var.gitlab_project_path}:ref_type:branch:ref:${var.gitlab_deploy_ref}"
          }
        }
      }
    ]
  })
}

resource "aws_iam_role_policy" "gitlab_deploy" {
  count = local.create_gitlab_deploy_role ? 1 : 0

  name = "${local.name_prefix}-gitlab-deploy"
  role = aws_iam_role.gitlab_deploy[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "ecr:GetAuthorizationToken"
        ]
        Resource = "*"
      },
      {
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:CompleteLayerUpload",
          "ecr:DescribeImages",
          "ecr:DescribeRepositories",
          "ecr:InitiateLayerUpload",
          "ecr:PutImage",
          "ecr:UploadLayerPart"
        ]
        Resource = aws_ecr_repository.api.arn
      },
      {
        Effect = "Allow"
        Action = [
          "s3:ListBucket"
        ]
        Resource = aws_s3_bucket.frontend.arn
      },
      {
        Effect = "Allow"
        Action = [
          "s3:DeleteObject",
          "s3:GetObject",
          "s3:PutObject"
        ]
        Resource = "${aws_s3_bucket.frontend.arn}/*"
      },
      {
        Effect = "Allow"
        Action = [
          "cloudfront:CreateInvalidation"
        ]
        Resource = aws_cloudfront_distribution.app.arn
      },
      {
        Effect = "Allow"
        Action = [
          "ssm:SendCommand"
        ]
        Resource = [
          "arn:aws:ec2:${var.aws_region}:${data.aws_caller_identity.current.account_id}:instance/${aws_instance.api.id}",
          "arn:aws:ssm:${var.aws_region}::document/AWS-RunShellScript"
        ]
      },
      {
        Effect = "Allow"
        Action = [
          "ssm:GetCommandInvocation"
        ]
        Resource = "*"
      }
    ]
  })
}
