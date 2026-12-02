# AWS cost estimate, ap-south-1 (Mumbai)

> **Estimate only.** Prepared 1 Dec 2026 from AWS on-demand list prices for ap-south-1 as known to the author (USD, excluding GST/taxes, no free tier, no Savings Plans). Prices were **not** checked live: there was no AWS account or pricing API access. Confirm with the AWS Pricing Calculator before committing. Figures are rounded; usage assumptions are stated so they can be redone.

Assumptions: 730 h/month; one restaurant; ~50 GB/month CloudFront egress and ~5 M requests in prod (tills + guest QR menus + photos), a tenth of that in staging; 5 GB/month of logs per environment; database well under its allocated storage.

## Production (`-c env=prod`)

| Line | Basis | USD / month |
|---|---|---|
| ECS Fargate arm64, 2 tasks × 1 vCPU / 2 GB | ≈ $0.032/vCPU-h + $0.0035/GB-h | ≈ 58 |
| RDS PostgreSQL db.m7g.large Multi-AZ | ≈ $0.36/h for the pair | ≈ 265 |
| RDS gp3 storage 50 GB Multi-AZ | ≈ $0.26/GB-month (×2 AZs) | ≈ 13 |
| RDS backup storage beyond the free 100 % | PITR 14 d + snapshots | ≈ 3–8 |
| Performance Insights | 7-day retention | 0 |
| NAT gateway ×1 | ≈ $0.056/h + $0.056/GB processed (~20 GB) | ≈ 42 |
| Public IPv4 (ALB ×2, NAT ×1) | $0.005/h each | ≈ 11 |
| Application Load Balancer | ≈ $0.024/h + LCUs (low) | ≈ 22–28 |
| CloudFront | India egress ≈ $0.17/GB × 50 GB + HTTPS requests ≈ $0.012/10 k × 5 M | ≈ 15 |
| AWS WAF | $5 web ACL + 7 rules × $1 + $0.60/M requests | ≈ 15 |
| EFS (photos, < 1 GB, Elastic throughput) | storage + low read/write | ≈ 1–3 |
| Secrets Manager | 6 secrets + RDS-managed master × $0.40 | ≈ 3 |
| KMS | 3 customer keys × $1 + requests | ≈ 3–4 |
| CloudWatch | logs ingest ~5 GB (≈ $0.67/GB) + storage, 13 alarms, 1 dashboard, Container Insights (enhanced) | ≈ 15–25 |
| CloudTrail | first management-event trail free; CloudWatch Logs copy + S3 | ≈ 2–4 |
| AWS Backup | RDS + EFS daily (35 d) + monthly cold copies | ≈ 5–10 |
| ECR | ~3 GB of images | < 1 |
| S3 (access logs, dumps, trail) | a few GB | ≈ 1 |
| Route 53 (only with a custom domain) | hosted zone + queries | ≈ 1 |
| **Total (prod)** | | **≈ USD 475–520 / month** (≈ INR 40–44 k at ₹85/USD) |

## Staging (`-c env=staging`)

| Line | Basis | USD / month |
|---|---|---|
| ECS Fargate arm64, 1 task × 1 vCPU / 2 GB | | ≈ 29 |
| RDS db.t4g.medium single-AZ + 20 GB gp3 | ≈ $0.07/h + storage | ≈ 55 |
| NAT gateway ×1 (low traffic) | | ≈ 41 |
| Public IPv4 ×3 | | ≈ 11 |
| ALB | | ≈ 20 |
| CloudFront (low traffic) | | ≈ 1–2 |
| WAF | | ≈ 12 |
| EFS, Secrets, KMS, ECR, S3 | | ≈ 8 |
| CloudWatch, CloudTrail (second trail in the same account bills management events ≈ $2/100 k), Backup | | ≈ 10–18 |
| **Total (staging)** | | **≈ USD 190–215 / month** |

## Biggest levers

1. **RDS Multi-AZ m7g.large is ~55 % of prod.** A 1-year RDS Reserved Instance (no upfront) cuts it by roughly a third; `db.t4g.large` Multi-AZ would roughly halve it, at the cost of burstable CPU (measured load fits; see `docs/audit/CLOUD_CAPACITY_AND_DEPLOYMENT.md`).
2. **NAT gateway** (~$42 each env) exists only for outbound internet (Razorpay, phase 2). Interface VPC endpoints instead would cost more at this scale; keep it.
3. **Staging**: stop RDS and set the service to 0 tasks between test sessions (saves ~$70); or share one account and set `-c createTrail=false` for staging.
4. **Compute Savings Plan** (1 year) on Fargate: ~20 % off ~$58.
5. Fargate Spot is not recommended for the till floor (interruptions).

Not included: data transfer from AWS to the restaurant beyond CloudFront, support plan, Razorpay fees, domain registration, GST.
