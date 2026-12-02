#!/usr/bin/env node
/**
 * Next Level POS on AWS. One app, two environments (-c env=staging|prod):
 *
 *   PosNetwork-<env>     VPC, subnets, NAT, flow logs, security groups      ap-south-1
 *   PosData-<env>        RDS PG16, secrets, EFS, AWS Backup, dump bucket   ap-south-1
 *   PosCi-<env>          ECR, released-image-tag parameter, GitHub OIDC role ap-south-1
 *   PosApp-<env>         ECS cluster/service/tasks, ALB (CloudFront-only)  ap-south-1
 *   PosEdgeGlobal-<env>  WAF web ACL, CloudFront certificate               us-east-1
 *   PosEdge-<env>        CloudFront distribution, DNS                      ap-south-1
 *   PosMonitoring-<env>  alarms -> SNS, dashboard, CloudTrail              ap-south-1
 *
 * cdk-nag AwsSolutions checks run on every synth; an unsuppressed finding fails it.
 */
import { App, Tags, Validations } from "aws-cdk-lib";
import { AwsSolutionsChecks } from "cdk-nag";
import { buildPos } from "../lib/pos";

const app = new App();
buildPos(app);
Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
Tags.of(app).add("project", "nextlevel-pos");
app.synth();
