import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from "aws-cdk-lib";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as ssm from "aws-cdk-lib/aws-ssm";
import * as cr from "aws-cdk-lib/custom-resources";
import { NagSuppressions } from "./nag";
import { Construct } from "constructs";
import { names, type EnvConfig } from "./config";
import type { DataStack } from "./data-stack";
import type { NetworkStack } from "./network-stack";

export const ORIGIN_VERIFY_HEADER = "X-Origin-Verify";
const CONTAINER_PORT = 8080;

/**
 * The POS server on ECS Fargate (ARM64) behind an ALB that only CloudFront can
 * use, plus the one-off migration task definition.
 *
 * Why the ALB must be CloudFront-only: the server takes the client address
 * from X-Forwarded-For with TRUST_PROXY=<VPC CIDR> and TRUST_PROXY_HOPS=2
 * (CloudFront appends the viewer, the ALB appends CloudFront). Anyone who could
 * reach the ALB directly could write that header and forge the address the
 * login lockout and rate limits key on. Two independent locks:
 *   1. the ALB security group admits only the CloudFront origin-facing
 *      managed prefix list, on the one listener port;
 *   2. the listener's default action is a fixed 403; only requests carrying
 *      the secret X-Origin-Verify header (added by CloudFront) are forwarded.
 */
export class AppStack extends Stack {
  readonly alb: elbv2.ApplicationLoadBalancer;
  readonly service: ecs.FargateService;
  readonly targetGroup: elbv2.ApplicationTargetGroup;
  readonly cluster: ecs.Cluster;
  readonly originDomainName: string;
  readonly originProtocolHttps: boolean;
  readonly appLogGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, cfg: EnvConfig, net: NetworkStack, data: DataStack, props?: StackProps) {
    super(scope, id, props);
    const n = names(cfg);
    const prod = cfg.envName === "prod";
    const https = Boolean(cfg.domainName);
    this.originProtocolHttps = https;
    const listenerPort = https ? 443 : 80;

    /* ── lock 1: ALB reachable from CloudFront only ───────────────────── */
    let prefixListId = cfg.cloudfrontPrefixListId;
    if (!prefixListId) {
      const lookup = new cr.AwsCustomResource(this, "CloudFrontPrefixList", {
        onUpdate: {
          service: "EC2",
          action: "describeManagedPrefixLists",
          parameters: { Filters: [{ Name: "prefix-list-name", Values: ["com.amazonaws.global.cloudfront.origin-facing"] }] },
          physicalResourceId: cr.PhysicalResourceId.of("cloudfront-origin-facing"),
          outputPaths: ["PrefixLists.0.PrefixListId"],
        },
        policy: cr.AwsCustomResourcePolicy.fromStatements([
          new iam.PolicyStatement({ actions: ["ec2:DescribeManagedPrefixLists"], resources: ["*"] }),
        ]),
        installLatestAwsSdk: false,
      });
      prefixListId = lookup.getResponseField("PrefixLists.0.PrefixListId");
      NagSuppressions.addResourceSuppressions(lookup, [
        { id: "AwsSolutions-IAM5", appliesTo: ["Resource::*"], reason: "ec2:DescribeManagedPrefixLists has no resource-level permissions." },
      ], true);
    }
    new ec2.CfnSecurityGroupIngress(this, "AlbFromCloudFront", {
      groupId: net.albSg.securityGroupId,
      ipProtocol: "tcp",
      fromPort: listenerPort,
      toPort: listenerPort,
      sourcePrefixListId: prefixListId,
      description: "CloudFront origin-facing addresses only",
    });

    /* ── ALB ───────────────────────────────────────────────────────────── */
    this.alb = new elbv2.ApplicationLoadBalancer(this, "Alb", {
      vpc: net.vpc,
      internetFacing: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroup: net.albSg,
      // Longer than the server's 30 s WebSocket heartbeat and CloudFront's 60 s
      // origin keep-alive, so neither an idle till socket nor a pooled CloudFront
      // connection is cut by the ALB first.
      idleTimeout: Duration.seconds(120),
      dropInvalidHeaderFields: true,
      desyncMitigationMode: elbv2.DesyncMitigationMode.DEFENSIVE,
      deletionProtection: prod,
    });
    // Security requirement: append (the default) so the ALB adds CloudFront's
    // address and TRUST_PROXY_HOPS=2 lands on the viewer. Never preserve/remove.
    this.alb.setAttribute("routing.http.xff_header_processing.mode", "append");
    // No ALB access logs: their request field keeps the query string, i.e. the
    // WebSocket session token. WAF logs + the app's redacted request log cover it.
    NagSuppressions.addResourceSuppressions(this.alb, [
      { id: "AwsSolutions-ELB2", reason: "Access logs off on purpose: the ALB log's request field always includes the query string, which carries the WebSocket session token (/ws?token=). Requests are logged by WAF (query string redacted) and by the app (token redacted, security.ts logSafeRequest)." },
    ]);

    let certificate: acm.ICertificate | undefined;
    if (https) {
      const zone = route53.HostedZone.fromHostedZoneAttributes(this, "Zone", { hostedZoneId: cfg.hostedZoneId!, zoneName: cfg.hostedZoneName! });
      this.originDomainName = `origin.${cfg.domainName}`;
      certificate = new acm.Certificate(this, "OriginCert", {
        domainName: this.originDomainName,
        validation: acm.CertificateValidation.fromDns(zone),
      });
      new route53.ARecord(this, "OriginRecord", {
        zone,
        recordName: this.originDomainName,
        target: route53.RecordTarget.fromAlias(new targets.LoadBalancerTarget(this.alb)),
      });
    } else {
      this.originDomainName = this.alb.loadBalancerDnsName;
    }

    const listener = this.alb.addListener("Listener", {
      port: listenerPort,
      protocol: https ? elbv2.ApplicationProtocol.HTTPS : elbv2.ApplicationProtocol.HTTP,
      certificates: certificate ? [certificate] : undefined,
      sslPolicy: https ? elbv2.SslPolicy.RECOMMENDED_TLS : undefined,
      open: false, // ingress comes only from the CloudFront prefix-list rule above
      // ── lock 2: anything without the origin secret is refused here
      defaultAction: elbv2.ListenerAction.fixedResponse(403, { contentType: "text/plain", messageBody: "Forbidden" }),
    });

    this.targetGroup = new elbv2.ApplicationTargetGroup(this, "AppTargets", {
      vpc: net.vpc,
      port: CONTAINER_PORT,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      deregistrationDelay: Duration.seconds(30),
      healthCheck: {
        path: "/api/health",
        healthyHttpCodes: "200",
        interval: Duration.seconds(15),
        timeout: Duration.seconds(5),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
    });
    listener.addAction("FromCloudFront", {
      priority: 10,
      conditions: [
        elbv2.ListenerCondition.httpHeader(ORIGIN_VERIFY_HEADER, [data.originVerifySecret.secretValue.unsafeUnwrap()]),
      ],
      action: elbv2.ListenerAction.forward([this.targetGroup]),
    });

    /* ── ECS ───────────────────────────────────────────────────────────── */
    this.cluster = new ecs.Cluster(this, "Cluster", {
      clusterName: n.cluster,
      vpc: net.vpc,
      containerInsightsV2: ecs.ContainerInsights.ENABLED,
    });

    const repo = ecr.Repository.fromRepositoryName(this, "Repo", n.ecrRepo);
    const imageTag = ssm.StringParameter.valueForStringParameter(this, n.imageTagParam);
    const image = ecs.ContainerImage.fromEcrRepository(repo, imageTag);

    this.appLogGroup = new logs.LogGroup(this, "AppLogs", { logGroupName: n.appLogGroup, retention: cfg.logRetentionDays, removalPolicy: RemovalPolicy.RETAIN });
    const migrateLogs = new logs.LogGroup(this, "MigrateLogs", { logGroupName: n.migrateLogGroup, retention: cfg.logRetentionDays, removalPolicy: RemovalPolicy.RETAIN });

    const execRole = (id: string, roleName: string) =>
      new iam.Role(this, id, {
        roleName,
        assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com"),
        description: "ECS agent: pull the image, write logs, read the injected secrets",
      });
    const taskRole = (id: string, roleName: string) =>
      new iam.Role(this, id, {
        roleName,
        assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com"),
        description: "Runtime identity of the container: EFS mount only",
      });

    const efsVolume = (td: ecs.FargateTaskDefinition, role: iam.Role) => {
      td.addVolume({
        name: "assets",
        efsVolumeConfiguration: {
          fileSystemId: data.fileSystem.fileSystemId,
          transitEncryption: "ENABLED",
          authorizationConfig: { accessPointId: data.accessPoint.accessPointId, iam: "ENABLED" },
        },
      });
      td.addVolume({ name: "tmp" });
      data.fileSystem.grant(role, "elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite");
    };
    const mounts = (c: ecs.ContainerDefinition) => {
      c.addMountPoints(
        { containerPath: "/data/assets", sourceVolume: "assets", readOnly: false },
        { containerPath: "/tmp", sourceVolume: "tmp", readOnly: false },
      );
    };

    const dbEnv = {
      DB_HOST: data.db.dbInstanceEndpointAddress,
      DB_PORT: data.db.dbInstanceEndpointPort,
      DB_NAME: cfg.dbName,
      DB_SSL: "true", // DATABASE_URL gets ?sslmode=verify-full (entrypoint), verified against:
      DB_CA_BUNDLE: "/etc/ssl/certs/rds-global-bundle.pem", // the Amazon RDS global CA, baked into the image
      ASSETS_DIR: "/data/assets",
      RESTAURANT_TZ: "Asia/Kolkata",
      AWS_REGION: this.region,
    };

    /* Secrets are consumed by ARN from here, so the grants are identity policies
       on this stack's roles; the data key's policy (account root) allows that. */
    const sec = (id: string, s: { secretArn: string }) => secretsmanager.Secret.fromSecretCompleteArn(this, id, s.secretArn);
    const appDbSecret = sec("AppDbSecretRef", data.appDbSecret);
    const jwtSecret = sec("JwtSecretRef", data.jwtSecret);
    const websiteKeysSecret = sec("WebsiteKeysSecretRef", data.websiteKeysSecret);
    const razorpaySecret = sec("RazorpaySecretRef", data.razorpaySecret);
    const bootstrapAdminSecret = sec("BootstrapAdminSecretRef", data.bootstrapAdminSecret);
    const masterSecret = sec("MasterSecretRef", data.masterSecret);
    const decrypt = new iam.PolicyStatement({
      sid: "DecryptInjectedSecrets",
      actions: ["kms:Decrypt"],
      resources: [data.key.keyArn],
      conditions: { StringEquals: { "kms:ViaService": `secretsmanager.${this.region}.amazonaws.com` } },
    });

    /* the server */
    const appExec = execRole("AppExecRole", n.appExecRole);
    const appTask = taskRole("AppTaskRole", n.appTaskRole);
    const appTd = new ecs.FargateTaskDefinition(this, "AppTask", {
      family: n.appFamily,
      cpu: cfg.appCpu,
      memoryLimitMiB: cfg.appMemoryMiB,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.ARM64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
      executionRole: appExec,
      taskRole: appTask,
    });
    efsVolume(appTd, appTask);
    appExec.addToPolicy(decrypt);
    const appSecrets: Record<string, ecs.Secret> = {
      POS_APP_SECRET: ecs.Secret.fromSecretsManager(appDbSecret),
      JWT_SECRET: ecs.Secret.fromSecretsManager(jwtSecret),
      WEBSITE_API_KEYS: ecs.Secret.fromSecretsManager(websiteKeysSecret),
    };
    const websiteEnv: Record<string, string> = {};
    if (cfg.websiteOrdersEnabled) {
      websiteEnv.WEBSITE_ORDERS_ENABLED = "true";
      websiteEnv.PAYMENT_PROVIDER = "razorpay";
      appSecrets.RAZORPAY_KEY_ID = ecs.Secret.fromSecretsManager(razorpaySecret, "key_id");
      appSecrets.RAZORPAY_KEY_SECRET = ecs.Secret.fromSecretsManager(razorpaySecret, "key_secret");
      appSecrets.RAZORPAY_WEBHOOK_SECRET = ecs.Secret.fromSecretsManager(razorpaySecret, "webhook_secret");
    }
    const app = appTd.addContainer("app", {
      image,
      essential: true,
      user: "1000:1000",
      readonlyRootFilesystem: true,
      command: ["serve"],
      portMappings: [{ containerPort: CONTAINER_PORT, protocol: ecs.Protocol.TCP }],
      environment: {
        ...dbEnv,
        NODE_ENV: "production",
        HOST: "0.0.0.0",
        PORT: String(CONTAINER_PORT),
        DB_POOL_MAX: "20",
        // Cross-task WebSocket fan-out (Postgres LISTEN/NOTIFY): required with >1 task.
        REALTIME_FANOUT: "pg",
        // Client address = 2 hops left of the ALB (CloudFront, then the ALB). Safe only
        // because the ALB is CloudFront-only (security group + origin secret, above).
        TRUST_PROXY: cfg.vpcCidr,
        TRUST_PROXY_HOPS: "2",
        RESTAURANT_NAME: "Next Level Family Restaurant",
        ...(cfg.domainName ? { PUBLIC_ASSET_BASE_URL: `https://${cfg.domainName}` } : {}),
        ...websiteEnv,
      },
      secrets: appSecrets,
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: "app", logGroup: this.appLogGroup }),
      healthCheck: {
        command: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"],
        interval: Duration.seconds(30),
        timeout: Duration.seconds(5),
        retries: 3,
        startPeriod: Duration.seconds(60),
      },
      stopTimeout: Duration.seconds(30),
    });
    mounts(app);

    this.service = new ecs.FargateService(this, "Service", {
      serviceName: n.service,
      cluster: this.cluster,
      taskDefinition: appTd,
      desiredCount: cfg.bootstrap ? 0 : cfg.appDesiredCount,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { enable: true, rollback: true },
      healthCheckGracePeriod: Duration.seconds(90),
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [net.appSg],
      assignPublicIp: false,
      platformVersion: ecs.FargatePlatformVersion.LATEST,
      enableExecuteCommand: cfg.enableExecuteCommand,
      propagateTags: ecs.PropagatedTagSource.SERVICE,
    });
    this.service.attachToApplicationTargetGroup(this.targetGroup);

    if (!cfg.bootstrap) {
      const scaling = this.service.autoScaleTaskCount({ minCapacity: cfg.appDesiredCount, maxCapacity: cfg.appMaxCount });
      scaling.scaleOnCpuUtilization("Cpu", { targetUtilizationPercent: 60, scaleOutCooldown: Duration.seconds(60), scaleInCooldown: Duration.seconds(300) });
      scaling.scaleOnMemoryUtilization("Memory", { targetUtilizationPercent: 75, scaleOutCooldown: Duration.seconds(60), scaleInCooldown: Duration.seconds(300) });
    }

    /* the one-off migration / ops task (RunTask from the deploy workflow) */
    const migExec = execRole("MigrateExecRole", n.migrateExecRole);
    const migTask = taskRole("MigrateTaskRole", n.migrateTaskRole);
    const migTd = new ecs.FargateTaskDefinition(this, "MigrateTask", {
      family: n.migrateFamily,
      cpu: 512,
      memoryLimitMiB: 1024,
      ephemeralStorageGiB: 30, // room for a restored dump
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.ARM64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
      executionRole: migExec,
      taskRole: migTask,
    });
    efsVolume(migTd, migTask);
    migExec.addToPolicy(decrypt);
    const mig = migTd.addContainer("migrate", {
      image,
      essential: true,
      user: "1000:1000",
      readonlyRootFilesystem: true,
      command: ["migrate"],
      environment: { ...dbEnv, NODE_ENV: "production", SEED_MENU: "true" },
      secrets: {
        DB_ADMIN_SECRET: ecs.Secret.fromSecretsManager(masterSecret),
        POS_APP_SECRET: ecs.Secret.fromSecretsManager(appDbSecret),
        BOOTSTRAP_ADMIN_SECRET: ecs.Secret.fromSecretsManager(bootstrapAdminSecret),
      },
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: "migrate", logGroup: migrateLogs }),
    });
    mounts(mig);

    for (const td of [appTd, migTd]) {
      NagSuppressions.addResourceSuppressions(td, [
        { id: "AwsSolutions-ECS2", reason: "Only non-secret configuration is in environment variables; every secret is injected from Secrets Manager via `secrets`." },
        { id: "AwsSolutions-IAM5", reason: "ecr:GetAuthorizationToken has no resource-level permissions; log-stream ARNs end in a wildcard by design." },
      ], true);
    }
    NagSuppressions.addResourceSuppressions([appExec, migExec], [
      { id: "AwsSolutions-IAM5", appliesTo: ["Resource::*"], reason: "ecr:GetAuthorizationToken has no resource-level permissions; log-stream ARNs end in a wildcard by design." },
    ], true);
    new CfnOutput(this, "AlbDnsName", { value: this.alb.loadBalancerDnsName });
    new CfnOutput(this, "ClusterName", { value: this.cluster.clusterName });
    new CfnOutput(this, "ServiceName", { value: this.service.serviceName });
    new CfnOutput(this, "MigrateTaskFamily", { value: n.migrateFamily });
    new CfnOutput(this, "TaskSubnets", { value: net.vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }).subnetIds.join(",") });
    new CfnOutput(this, "MigrateSecurityGroup", { value: net.migrateSg.securityGroupId });
  }
}
