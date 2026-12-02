/**
 * Per-environment settings. Defaults live here; anything can be overridden
 * with CDK context, e.g.
 *
 *   npx cdk deploy --all -c env=prod -c account=123456789012 \
 *     -c githubRepo=owner/repo -c alarmEmail=ops@example.com \
 *     -c domainName=pos.example.com -c hostedZoneId=Z123 -c hostedZoneName=example.com
 *
 * No value here is a secret. Secrets are generated into Secrets Manager by the
 * data stack (see docs/aws-migration/ENVIRONMENT_VARIABLES_TEMPLATE.md).
 */
import type { Node } from "constructs";

export type EnvName = "staging" | "prod";

export interface EnvConfig {
  envName: EnvName;
  /** AWS account; from -c account or CDK_DEFAULT_ACCOUNT. Unset = environment-agnostic synth. */
  account?: string;
  region: string;
  /** Fixed AZs so synth never needs a context lookup. */
  azs: string[];
  vpcCidr: string;
  natGateways: number;

  dbInstanceType: string; // e.g. "m7g.large" (without the "db." prefix)
  dbMultiAz: boolean;
  dbAllocatedStorageGb: number;
  dbMaxAllocatedStorageGb: number;
  dbBackupRetentionDays: number;
  dbName: string;
  dbMasterUsername: string;

  appCpu: number;
  appMemoryMiB: number;
  appDesiredCount: number;
  appMaxCount: number;
  /** First deploy only: service at 0 tasks, so migrations can run before anything serves. */
  bootstrap: boolean;
  enableExecuteCommand: boolean;
  /** Website pre-orders + Razorpay (phase 2). Off: the Razorpay secrets are not injected. */
  websiteOrdersEnabled: boolean;

  logRetentionDays: number;
  backupRetentionDays: number;
  alarmEmail?: string;
  createTrail: boolean;

  /**
   * Custom domain. REQUIRED: without it the ALB has no certificate and CloudFront
   * reaches it over plain HTTP across the internet, carrying staff passwords,
   * session tokens and the X-Origin-Verify secret (SEC-04-H1). Prod refuses to
   * synth without one; staging only with an explicit allowHttpOrigin=true.
   */
  domainName?: string;
  /** Staging-only, explicit opt-out of the domain requirement (throwaway test stacks). Never honoured for prod. */
  allowHttpOrigin: boolean;
  hostedZoneId?: string;
  hostedZoneName?: string;
  /** Managed prefix list id of com.amazonaws.global.cloudfront.origin-facing in the region; looked up at deploy time when unset. */
  cloudfrontPrefixListId?: string;

  wafRateLimitPer5Min: number;
  wafLoginRateLimitPer5Min: number;
  wafQrOrderRateLimitPer5Min: number;
  cloudfrontPriceClass: "PriceClass_100" | "PriceClass_200" | "PriceClass_All";

  githubRepo: string;
  /** The GitHub OIDC provider is one per account: create it in one stack only. */
  createOidcProvider: boolean;
}

const BASE = {
  region: "ap-south-1",
  azs: ["ap-south-1a", "ap-south-1b"],
  natGateways: 1,
  dbName: "posdb",
  dbMasterUsername: "posadmin",
  appCpu: 1024,
  appMemoryMiB: 2048,
  bootstrap: false,
  enableExecuteCommand: false,
  allowHttpOrigin: false,
  websiteOrdersEnabled: false,
  logRetentionDays: 30,
  wafRateLimitPer5Min: 6000,
  wafLoginRateLimitPer5Min: 300,
  // One busy restaurant behind one address: about 10 tables ordering a few times each per 5 min.
  wafQrOrderRateLimitPer5Min: 500,
  cloudfrontPriceClass: "PriceClass_200" as const,
  githubRepo: "OWNER/REPO",
};

const DEFAULTS: Record<EnvName, Omit<EnvConfig, "account">> = {
  staging: {
    ...BASE,
    envName: "staging",
    vpcCidr: "10.40.0.0/16",
    dbInstanceType: "t4g.medium",
    dbMultiAz: false,
    dbAllocatedStorageGb: 20,
    dbMaxAllocatedStorageGb: 100,
    dbBackupRetentionDays: 7,
    appDesiredCount: 1,
    appMaxCount: 2,
    backupRetentionDays: 14,
    createTrail: true,
    createOidcProvider: true,
  },
  prod: {
    ...BASE,
    envName: "prod",
    vpcCidr: "10.50.0.0/16",
    dbInstanceType: "m7g.large",
    dbMultiAz: true,
    dbAllocatedStorageGb: 50,
    dbMaxAllocatedStorageGb: 500,
    dbBackupRetentionDays: 14,
    appDesiredCount: 2,
    appMaxCount: 4,
    backupRetentionDays: 35,
    createTrail: true,
    // Same account as staging by default: staging's stack owns the provider.
    createOidcProvider: false,
  },
};

const bool = (v: unknown, d: boolean) => (v === undefined ? d : v === true || v === "true");
const num = (v: unknown, d: number) => (v === undefined ? d : Number(v));
const str = (v: unknown, d?: string) => (v === undefined || v === "" ? d : String(v));

export function loadConfig(node: Node, envOverride?: EnvName): EnvConfig {
  const envName = (envOverride ?? node.tryGetContext("env") ?? "staging") as EnvName;
  if (!(envName in DEFAULTS)) throw new Error(`unknown env "${envName}" (staging | prod)`);
  const d = DEFAULTS[envName];
  const c = (k: string) => node.tryGetContext(k);
  const cfg: EnvConfig = {
    ...d,
    account: str(c("account"), process.env.CDK_DEFAULT_ACCOUNT),
    vpcCidr: str(c("vpcCidr"), d.vpcCidr)!,
    dbInstanceType: str(c("dbInstanceType"), d.dbInstanceType)!,
    dbMultiAz: bool(c("dbMultiAz"), d.dbMultiAz),
    dbAllocatedStorageGb: num(c("dbAllocatedStorageGb"), d.dbAllocatedStorageGb),
    dbMaxAllocatedStorageGb: num(c("dbMaxAllocatedStorageGb"), d.dbMaxAllocatedStorageGb),
    dbBackupRetentionDays: num(c("dbBackupRetentionDays"), d.dbBackupRetentionDays),
    appDesiredCount: num(c("appDesiredCount"), d.appDesiredCount),
    appMaxCount: num(c("appMaxCount"), d.appMaxCount),
    bootstrap: bool(c("bootstrap"), d.bootstrap),
    enableExecuteCommand: bool(c("enableExecuteCommand"), d.enableExecuteCommand),
    websiteOrdersEnabled: bool(c("websiteOrdersEnabled"), d.websiteOrdersEnabled),
    alarmEmail: str(c("alarmEmail")),
    createTrail: bool(c("createTrail"), d.createTrail),
    domainName: str(c("domainName")),
    allowHttpOrigin: bool(c("allowHttpOrigin"), d.allowHttpOrigin),
    hostedZoneId: str(c("hostedZoneId")),
    hostedZoneName: str(c("hostedZoneName")),
    cloudfrontPrefixListId: str(c("cloudfrontPrefixListId")),
    wafRateLimitPer5Min: num(c("wafRateLimitPer5Min"), d.wafRateLimitPer5Min),
    wafLoginRateLimitPer5Min: num(c("wafLoginRateLimitPer5Min"), d.wafLoginRateLimitPer5Min),
    wafQrOrderRateLimitPer5Min: num(c("wafQrOrderRateLimitPer5Min"), d.wafQrOrderRateLimitPer5Min),
    githubRepo: str(c("githubRepo"), d.githubRepo)!,
    createOidcProvider: bool(c("createOidcProvider"), d.createOidcProvider),
  };
  if (!cfg.domainName) {
    // SEC-04-H1: no domain = no ALB certificate = CloudFront -> ALB in plain HTTP.
    if (cfg.envName === "prod") {
      throw new Error("prod needs -c domainName (+ hostedZoneId, hostedZoneName): without it CloudFront reaches the ALB over plain HTTP, exposing passwords, session tokens and the origin secret");
    }
    if (!cfg.allowHttpOrigin) {
      throw new Error(`${cfg.envName} needs -c domainName (+ hostedZoneId, hostedZoneName) for an HTTPS origin; for a throwaway staging stack only, pass -c allowHttpOrigin=true to accept a plain-HTTP CloudFront -> ALB hop`);
    }
  }
  if (cfg.domainName && !(cfg.hostedZoneId && cfg.hostedZoneName)) {
    throw new Error("domainName needs hostedZoneId and hostedZoneName (no context lookups at synth)");
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cfg.githubRepo)) throw new Error(`githubRepo must be owner/name, got "${cfg.githubRepo}"`);
  if (cfg.appDesiredCount < 1 || cfg.appMaxCount < cfg.appDesiredCount) throw new Error("appDesiredCount >= 1 and appMaxCount >= appDesiredCount");
  return cfg;
}

/** Deterministic physical names, so the CI role can be scoped without cross-stack references. */
export function names(cfg: EnvConfig) {
  const p = `pos-${cfg.envName}`;
  return {
    prefix: p,
    cluster: p,
    service: `${p}-app`,
    appFamily: `${p}-app`,
    migrateFamily: `${p}-migrate`,
    appTaskRole: `${p}-app-task`,
    appExecRole: `${p}-app-exec`,
    migrateTaskRole: `${p}-migrate-task`,
    migrateExecRole: `${p}-migrate-exec`,
    ecrRepo: `nextlevel-pos-${cfg.envName}`,
    imageTagParam: `/pos/${cfg.envName}/app/image-tag`,
    appLogGroup: `/pos/${cfg.envName}/app`,
    migrateLogGroup: `/pos/${cfg.envName}/migrate`,
    deployRole: `${p}-github-deploy`,
  };
}
