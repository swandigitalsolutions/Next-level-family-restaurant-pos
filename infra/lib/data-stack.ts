import { Duration, RemovalPolicy, Stack, StackProps, CfnOutput } from "aws-cdk-lib";
import * as backup from "aws-cdk-lib/aws-backup";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as efs from "aws-cdk-lib/aws-efs";
import * as events from "aws-cdk-lib/aws-events";
import * as iam from "aws-cdk-lib/aws-iam";
import * as kms from "aws-cdk-lib/aws-kms";
import * as rds from "aws-cdk-lib/aws-rds";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { NagSuppressions } from "./nag";
import { Construct } from "constructs";
import { names, type EnvConfig } from "./config";
import type { NetworkStack } from "./network-stack";

/**
 * Everything that holds state: RDS PostgreSQL 16, the EFS photo store, the
 * application secrets, AWS Backup, and the encrypted bucket for migration dumps.
 * Deletion protection and RETAIN/SNAPSHOT removal policies throughout: deleting
 * this stack must never delete the restaurant's bills.
 */
export class DataStack extends Stack {
  readonly key: kms.Key;
  readonly db: rds.DatabaseInstance;
  readonly masterSecret: secretsmanager.ISecret;
  readonly appDbSecret: secretsmanager.Secret;
  readonly jwtSecret: secretsmanager.Secret;
  readonly websiteKeysSecret: secretsmanager.Secret;
  readonly razorpaySecret: secretsmanager.Secret;
  readonly bootstrapAdminSecret: secretsmanager.Secret;
  readonly originVerifySecret: secretsmanager.Secret;
  readonly fileSystem: efs.FileSystem;
  readonly accessPoint: efs.AccessPoint;
  readonly migrationBucket: s3.Bucket;
  readonly logBucket: s3.Bucket;

  constructor(scope: Construct, id: string, cfg: EnvConfig, net: NetworkStack, props?: StackProps) {
    super(scope, id, props);
    const n = names(cfg);
    const prod = cfg.envName === "prod";

    this.key = new kms.Key(this, "DataKey", {
      alias: `alias/${n.prefix}-data`,
      description: `POS ${cfg.envName}: RDS, EFS, secrets, backups, migration dumps`,
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    /* ── S3: server access logs + migration dumps ─────────────────────── */
    this.logBucket = new s3.Bucket(this, "AccessLogs", {
      encryption: s3.BucketEncryption.S3_MANAGED, // log delivery cannot write SSE-KMS
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_PREFERRED, // CloudFront standard logs need ACLs
      versioned: true,
      lifecycleRules: [{ expiration: Duration.days(365), noncurrentVersionExpiration: Duration.days(30) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    NagSuppressions.addResourceSuppressions(this.logBucket, [
      { id: "AwsSolutions-S1", reason: "This IS the access-log bucket; logging it to itself would loop." },
    ]);

    this.migrationBucket = new s3.Bucket(this, "MigrationDumps", {
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: this.key,
      bucketKeyEnabled: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: true,
      serverAccessLogsBucket: this.logBucket,
      serverAccessLogsPrefix: "s3/migration-dumps/",
      lifecycleRules: [{ expiration: Duration.days(90), noncurrentVersionExpiration: Duration.days(7) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });

    /* ── RDS PostgreSQL 16 ─────────────────────────────────────────────── */
    const engine = rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16_13 });
    const params = new rds.ParameterGroup(this, "PgParams", {
      engine,
      description: `POS ${cfg.envName} PostgreSQL 16`,
      parameters: {
        "rds.force_ssl": "1",
        shared_preload_libraries: "pg_stat_statements",
        "pg_stat_statements.track": "top",
        log_min_duration_statement: "500",
        log_lock_waits: "1",
        log_temp_files: "10240",
        // Never 'ddl'/'all': ALTER ROLE ... PASSWORD would be logged (the migrate job
        // sends a SCRAM verifier anyway, but the rule stays).
        log_statement: "none",
        password_encryption: "scram-sha-256",
        idle_in_transaction_session_timeout: "300000",
      },
    });

    this.db = new rds.DatabaseInstance(this, "Postgres", {
      engine,
      instanceType: new ec2.InstanceType(cfg.dbInstanceType),
      vpc: net.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [net.dbSg],
      publiclyAccessible: false,
      multiAz: cfg.dbMultiAz,
      databaseName: cfg.dbName,
      credentials: rds.Credentials.fromUsername(cfg.dbMasterUsername),
      manageMasterUserPassword: true, // RDS-managed secret, rotated by RDS
      parameterGroup: params,
      storageType: rds.StorageType.GP3,
      allocatedStorage: cfg.dbAllocatedStorageGb,
      maxAllocatedStorage: cfg.dbMaxAllocatedStorageGb,
      storageEncrypted: true,
      storageEncryptionKey: this.key,
      backupRetention: Duration.days(cfg.dbBackupRetentionDays),
      preferredBackupWindow: "20:30-21:30", // 02:00-03:00 IST, after closing
      preferredMaintenanceWindow: "Mon:21:45-Mon:22:45",
      deletionProtection: true,
      removalPolicy: RemovalPolicy.SNAPSHOT,
      copyTagsToSnapshot: true,
      autoMinorVersionUpgrade: true,
      enablePerformanceInsights: true,
      performanceInsightEncryptionKey: this.key,
      monitoringInterval: Duration.seconds(60),
      cloudwatchLogsExports: ["postgresql", "upgrade"],
      cloudwatchLogsRetention: cfg.logRetentionDays,
      caCertificate: rds.CaCertificate.RDS_CA_RSA2048_G1,
      port: 5432,
    });
    const cfnDb = this.db.node.defaultChild as rds.CfnDBInstance;
    cfnDb.masterUserSecret = { kmsKeyId: this.key.keyArn };
    // Imported without its key on purpose: consumers in other stacks get identity
    // policies (see AppStack), never an edit to this stack's key policy (a cycle).
    this.masterSecret = secretsmanager.Secret.fromSecretCompleteArn(this, "MasterSecret", cfnDb.attrMasterUserSecretSecretArn);
    NagSuppressions.addResourceSuppressions(this.db, [
      { id: "AwsSolutions-RDS11", reason: "Default port 5432: the database is in isolated subnets reachable only from the app/migrate security groups; a non-default port adds no protection." },
      { id: "AwsSolutions-IAM4", reason: "AmazonRDSEnhancedMonitoringRole is the AWS-managed policy for the RDS enhanced-monitoring role.", appliesTo: ["Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AmazonRDSEnhancedMonitoringRole"] },
      ...(cfg.dbMultiAz ? [] : [{ id: "AwsSolutions-RDS3", reason: "Staging runs single-AZ to halve its cost; production is Multi-AZ (config dbMultiAz)." }]),
      { id: "AwsSolutions-SMG4", reason: "The master password is RDS-managed (manageMasterUserPassword) and rotated by RDS itself." },
    ], true);

    /* ── secrets ───────────────────────────────────────────────────────── */
    const secret = (id: string, description: string, opts: secretsmanager.SecretProps["generateSecretString"]) =>
      new secretsmanager.Secret(this, id, {
        secretName: `${n.prefix}/${id.replace(/Secret$/, "").replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase()}`,
        description,
        encryptionKey: this.key,
        generateSecretString: opts,
        removalPolicy: RemovalPolicy.RETAIN,
      });
    const urlSafe = { excludeCharacters: " \"'\\/@:?#[]%&=+`{}|<>^,;$", passwordLength: 40 };
    this.appDbSecret = secret("AppDbSecret", "PostgreSQL pos_app role (the server connects as this; the migrate job sets its password from here)", {
      ...urlSafe,
      secretStringTemplate: JSON.stringify({ username: "pos_app" }),
      generateStringKey: "password",
    });
    this.jwtSecret = secret("JwtSecret", "JWT_SECRET: signs staff and QR guest sessions; changing it signs everyone out", {
      excludePunctuation: true,
      passwordLength: 64,
    });
    this.websiteKeysSecret = secret("WebsiteApiKeysSecret", "WEBSITE_API_KEYS: comma-separated keys for the public website API", {
      excludePunctuation: true,
      passwordLength: 48,
    });
    this.razorpaySecret = secret("RazorpaySecret", "Razorpay key_id / key_secret / webhook_secret. Placeholders until website ordering goes live.", {
      secretStringTemplate: JSON.stringify({ key_id: "SET_ME", key_secret: "SET_ME" }),
      generateStringKey: "webhook_secret",
      excludePunctuation: true,
    });
    this.bootstrapAdminSecret = secret("BootstrapAdminSecret", "Password of the first 'admin' account, created by the migrate job only while no admin exists. Change it after the first sign-in.", {
      secretStringTemplate: JSON.stringify({ username: "admin" }),
      generateStringKey: "password",
      excludeCharacters: " \"'\\`",
      passwordLength: 24,
    });
    this.originVerifySecret = secret("OriginVerifySecret", "X-Origin-Verify header value: CloudFront adds it, the ALB forwards only requests that carry it", {
      excludePunctuation: true,
      passwordLength: 48,
    });
    for (const s of [this.appDbSecret, this.jwtSecret, this.websiteKeysSecret, this.razorpaySecret, this.bootstrapAdminSecret, this.originVerifySecret]) {
      NagSuppressions.addResourceSuppressions(s, [
        { id: "AwsSolutions-SMG4", reason: "Application secret without a rotation Lambda; rotation is a documented manual procedure (PRODUCTION_OPERATIONS_GUIDE.md: rotate, re-run migrate for pos_app, roll the service)." },
      ]);
    }

    /* ── EFS: dish photos and uploads (ASSETS_DIR) ─────────────────────── */
    this.fileSystem = new efs.FileSystem(this, "Assets", {
      vpc: net.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroup: net.efsSg,
      encrypted: true,
      kmsKey: this.key,
      performanceMode: efs.PerformanceMode.GENERAL_PURPOSE,
      throughputMode: efs.ThroughputMode.ELASTIC,
      lifecyclePolicy: efs.LifecyclePolicy.AFTER_30_DAYS,
      outOfInfrequentAccessPolicy: efs.OutOfInfrequentAccessPolicy.AFTER_1_ACCESS,
      enableAutomaticBackups: false, // the AWS Backup plan below covers it
      allowAnonymousAccess: false,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // Only TLS mounts (ECS sets transitEncryption ENABLED).
    this.fileSystem.addToResourcePolicy(new iam.PolicyStatement({
      effect: iam.Effect.DENY,
      principals: [new iam.AnyPrincipal()],
      actions: ["*"],
      conditions: { Bool: { "aws:SecureTransport": "false" } },
    }));
    // uid/gid 1000 is the image's `node` user.
    this.accessPoint = this.fileSystem.addAccessPoint("AssetsAp", {
      path: "/pos-assets",
      posixUser: { uid: "1000", gid: "1000" },
      createAcl: { ownerUid: "1000", ownerGid: "1000", permissions: "750" },
    });

    /* ── AWS Backup: RDS snapshots beyond PITR, EFS ────────────────────── */
    const vault = new backup.BackupVault(this, "Vault", {
      backupVaultName: `${n.prefix}-vault`,
      encryptionKey: this.key,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const plan = new backup.BackupPlan(this, "Plan", { backupPlanName: `${n.prefix}-daily`, backupVault: vault });
    plan.addRule(new backup.BackupPlanRule({
      ruleName: "daily",
      scheduleExpression: events.Schedule.cron({ hour: "22", minute: "0" }), // 03:30 IST
      deleteAfter: Duration.days(cfg.backupRetentionDays),
      startWindow: Duration.hours(1),
      completionWindow: Duration.hours(4),
    }));
    if (prod) {
      plan.addRule(new backup.BackupPlanRule({
        ruleName: "monthly",
        scheduleExpression: events.Schedule.cron({ day: "1", hour: "22", minute: "30" }),
        moveToColdStorageAfter: Duration.days(30),
        deleteAfter: Duration.days(400),
      }));
    }
    plan.addSelection("Resources", {
      resources: [backup.BackupResource.fromRdsDatabaseInstance(this.db), backup.BackupResource.fromEfsFileSystem(this.fileSystem)],
    });
    NagSuppressions.addResourceSuppressions(plan, [
      { id: "AwsSolutions-IAM4", reason: "AWSBackupServiceRolePolicyForBackup/Restores are the AWS-managed policies for the AWS Backup service role.", appliesTo: ["Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup", "Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForRestores"] },
    ], true);

    new CfnOutput(this, "DbEndpoint", { value: this.db.dbInstanceEndpointAddress });
    new CfnOutput(this, "MasterSecretArn", { value: cfnDb.attrMasterUserSecretSecretArn });
    new CfnOutput(this, "BootstrapAdminSecretName", { value: this.bootstrapAdminSecret.secretName });
    new CfnOutput(this, "MigrationBucketName", { value: this.migrationBucket.bucketName });
  }
}
