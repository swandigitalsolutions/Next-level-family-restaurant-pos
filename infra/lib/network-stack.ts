import { Stack, StackProps, RemovalPolicy } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as logs from "aws-cdk-lib/aws-logs";
import { Construct } from "constructs";
import type { EnvConfig } from "./config";

/**
 * VPC across two fixed AZs: public subnets (ALB, the one NAT gateway),
 * private subnets with egress (ECS tasks: Razorpay and AWS APIs go out via
 * NAT), isolated subnets (RDS, EFS mount targets: no route to the internet).
 * All security groups live here so their cross-references never form a cycle
 * between stacks.
 */
export class NetworkStack extends Stack {
  readonly vpc: ec2.Vpc;
  readonly albSg: ec2.SecurityGroup;
  readonly appSg: ec2.SecurityGroup;
  readonly migrateSg: ec2.SecurityGroup;
  readonly dbSg: ec2.SecurityGroup;
  readonly efsSg: ec2.SecurityGroup;

  private readonly fixedAzs: string[];

  /** Fixed AZs: with a concrete account CDK would otherwise look them up (needs credentials at synth). */
  override get availabilityZones(): string[] {
    return this.fixedAzs;
  }

  constructor(scope: Construct, id: string, cfg: EnvConfig, props?: StackProps) {
    super(scope, id, props);
    this.fixedAzs = cfg.azs;

    this.vpc = new ec2.Vpc(this, "Vpc", {
      ipAddresses: ec2.IpAddresses.cidr(cfg.vpcCidr),
      availabilityZones: cfg.azs,
      natGateways: cfg.natGateways,
      subnetConfiguration: [
        { name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24, mapPublicIpOnLaunch: false },
        { name: "app", subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
        { name: "data", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
      gatewayEndpoints: { S3: { service: ec2.GatewayVpcEndpointAwsService.S3 } },
      restrictDefaultSecurityGroup: true,
    });

    const flowLogs = new logs.LogGroup(this, "FlowLogs", {
      retention: cfg.logRetentionDays,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    this.vpc.addFlowLog("FlowLog", {
      destination: ec2.FlowLogDestination.toCloudWatchLogs(flowLogs),
      trafficType: ec2.FlowLogTrafficType.REJECT,
    });

    const sg = (name: string, description: string) =>
      new ec2.SecurityGroup(this, name, { vpc: this.vpc, description, allowAllOutbound: false });

    // Ingress to the ALB (CloudFront origin-facing prefix list only) is added in
    // the app stack, which knows the listener port.
    this.albSg = sg("AlbSg", "ALB: ingress from CloudFront only; egress to app tasks");
    this.appSg = sg("AppSg", "POS app tasks");
    this.migrateSg = sg("MigrateSg", "One-off migration / ops tasks");
    this.dbSg = sg("DbSg", "RDS PostgreSQL: from app and migration tasks only");
    this.efsSg = sg("EfsSg", "EFS photo store: NFS from app and migration tasks only");

    this.albSg.addEgressRule(this.appSg, ec2.Port.tcp(8080), "to app tasks");
    this.appSg.addIngressRule(this.albSg, ec2.Port.tcp(8080), "from ALB");

    for (const [s, who] of [[this.appSg, "app"], [this.migrateSg, "migrate"]] as const) {
      s.addEgressRule(this.dbSg, ec2.Port.tcp(5432), "to PostgreSQL");
      s.addEgressRule(this.efsSg, ec2.Port.tcp(2049), "to EFS");
      // AWS APIs (Secrets Manager via ECS agent, ECR, logs), Razorpay: HTTPS via NAT.
      s.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "HTTPS out (AWS APIs, Razorpay)");
      this.dbSg.addIngressRule(s, ec2.Port.tcp(5432), `from ${who} tasks`);
      this.efsSg.addIngressRule(s, ec2.Port.tcp(2049), `from ${who} tasks`);
    }
  }
}
