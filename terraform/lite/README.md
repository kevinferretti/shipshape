# Ship Lite AWS Deployment

This Terraform stack is the intentionally small AWS deployment for getting Ship live without the heavier Elastic Beanstalk/Aurora/GovCloud setup.

## Shape

- CloudFront as the single public app URL
- S3 private bucket for the Vite web build
- One EC2 API host running the Dockerized Express/WebSocket API
- Single-AZ RDS PostgreSQL, defaulting to `db.t4g.micro`
- S3 private uploads bucket
- SSM Parameter Store for runtime config
- ECR for API images
- Optional GitLab OIDC deploy role

There is no NAT Gateway, no ALB, no autoscaling group, and no Aurora cluster.

## Cost Controls

The default database is:

```hcl
db_instance_class = "db.t4g.micro"
```

With the defaults in `us-east-1`, expect roughly **$35-$45/month before meaningful traffic**:

| Item | Default | Approx. monthly |
| --- | --- | ---: |
| API EC2 | `t3.small` | about $15 |
| API EBS | 30 GB gp3 | $2.40 |
| RDS PostgreSQL | `db.t4g.micro` Single-AZ | $11.68 |
| RDS storage | 20 GB gp3 | $2.30 |
| Public IPv4 | one attached Elastic IP | $3.65 |
| CloudWatch alarms | four standard alarms | $0.40 |
| S3, ECR, CloudFront, logs | low traffic/storage | usually a few dollars |

The main variable costs are CloudFront data transfer, S3 uploads, ECR image storage, and CloudWatch log ingestion. The API host defaults to `t3.small`/`x86_64` so images built by normal amd64 GitLab runners run without multi-architecture Docker builds.

To upgrade later:

```hcl
db_instance_class = "db.t4g.small"
```

Then run `terraform apply`. RDS will resize the instance with a brief restart. `db.t4g.small` is about $23.36/month for compute in `us-east-1`, so the upgrade adds about $11.68/month. Storage starts at 20 GB and can autoscale up to `db_max_allocated_storage`.

## Bootstrap

```bash
cd terraform/lite
terraform init
terraform apply
```

For a custom domain, set:

```hcl
app_domain_name = "ship.example.com"
route53_zone_id = "Z..."
```

CloudFront certificates are created in `us-east-1` automatically when both values are set.

## GitLab CI Variables

Set these in GitLab after `terraform apply`:

| Variable | Source |
| --- | --- |
| `LITE_CD_ENABLED` | `true` |
| `AWS_DEFAULT_REGION` | Terraform `aws_region`, usually `us-east-1` |
| `AWS_ROLE_ARN` | Terraform `gitlab_deploy_role_arn`, or your manually-created role |
| `GITLAB_OIDC_AUDIENCE` | Usually `https://gitlab.com` |
| `LITE_ECR_REPOSITORY_URL` | Terraform `ecr_repository_url` |
| `LITE_EC2_INSTANCE_ID` | Terraform `api_instance_id` |
| `LITE_FRONTEND_BUCKET` | Terraform `frontend_bucket_name` |
| `LITE_CLOUDFRONT_DISTRIBUTION_ID` | Terraform `cloudfront_distribution_id` |
| `LITE_FRONTEND_URL` | Terraform `frontend_url` |

If you want Terraform to create the GitLab deploy role, provide:

```hcl
gitlab_oidc_provider_arn = "arn:aws:iam::<account-id>:oidc-provider/gitlab.com"
gitlab_project_path     = "group/subgroup/project"
gitlab_deploy_ref       = "main"
```
