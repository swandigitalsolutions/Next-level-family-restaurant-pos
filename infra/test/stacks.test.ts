import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { App, Validations } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { AwsSolutionsChecks } from "cdk-nag";
import { buildPos, type PosStacks } from "../lib/pos";
import { ORIGIN_VERIFY_HEADER } from "../lib/app-stack";

/**
 * The properties that must never regress, asserted on the synthesized
 * CloudFormation for both environments. The account is a dummy; nothing here
 * needs AWS credentials.
 */
/** Every real deployment has a custom domain (HTTPS end to end); tests opt out explicitly. */
const DOMAIN = { domainName: "pos.example.com", hostedZoneId: "Z0000000000", hostedZoneName: "example.com" };
const NO_DOMAIN = { domainName: "", hostedZoneId: "", hostedZoneName: "" };
function build(env: "staging" | "prod", ctx: Record<string, string> = {}): PosStacks {
  const app = new App({ context: { env, account: "111111111111", githubRepo: "example/nextlevel-pos", ...DOMAIN, ...ctx } });
  return buildPos(app);
}
const t = (s: { stack?: unknown } | any) => Template.fromStack(s);

for (const env of ["staging", "prod"] as const) {
  describe(`${env}`, () => {
    const p = build(env);
    const data = t(p.data);
    const app = t(p.app);
    const net = t(p.network);
    const edge = t(p.edge);

    test("RDS: private, encrypted, deletion-protected, backed up, RDS-managed master secret, TLS forced", () => {
      data.hasResourceProperties("AWS::RDS::DBInstance", {
        Engine: "postgres",
        EngineVersion: Match.stringLikeRegexp("^16\\."),
        PubliclyAccessible: false,
        StorageEncrypted: true,
        DeletionProtection: true,
        BackupRetentionPeriod: env === "prod" ? 14 : 7,
        MultiAZ: env === "prod",
        ManageMasterUserPassword: true,
        MasterUserPassword: Match.absent(),
        EnablePerformanceInsights: true,
      });
      data.hasResource("AWS::RDS::DBInstance", { DeletionPolicy: "Snapshot", UpdateReplacePolicy: "Snapshot" });
      data.hasResourceProperties("AWS::RDS::DBParameterGroup", { Parameters: Match.objectLike({ "rds.force_ssl": "1", log_statement: "none" }) });
      data.hasResourceProperties("AWS::Backup::BackupSelection", Match.anyValue());
    });

    test("EFS and secrets are KMS-encrypted; EFS refuses non-TLS access", () => {
      data.hasResourceProperties("AWS::EFS::FileSystem", { Encrypted: true, KmsKeyId: Match.anyValue() });
      const fs = Object.values(data.findResources("AWS::EFS::FileSystem"))[0] as any;
      assert.match(JSON.stringify(fs.Properties.FileSystemPolicy), /aws:SecureTransport/);
      for (const s of Object.values(data.findResources("AWS::SecretsManager::Secret")) as any[]) {
        assert.ok(s.Properties.KmsKeyId, "every secret uses the data key");
      }
    });

    test("every S3 bucket blocks public access and enforces TLS", () => {
      for (const stack of p.all) {
        const tpl = t(stack);
        const buckets = tpl.findResources("AWS::S3::Bucket");
        for (const [id, b] of Object.entries(buckets) as [string, any][]) {
          assert.deepEqual(b.Properties.PublicAccessBlockConfiguration, {
            BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true,
          }, `${stack.stackName}/${id}`);
        }
        const policies = JSON.stringify(tpl.findResources("AWS::S3::BucketPolicy"));
        if (Object.keys(buckets).length) assert.match(policies, /aws:SecureTransport/, `${stack.stackName} bucket policies deny non-TLS`);
      }
    });

    test("database and EFS are reachable only from the app and migrate security groups", () => {
      const ingress = Object.values(net.findResources("AWS::EC2::SecurityGroupIngress")) as any[];
      for (const r of ingress) {
        assert.equal(r.Properties.CidrIp, undefined, "no CIDR ingress in the network stack");
        assert.equal(r.Properties.CidrIpv6, undefined);
      }
      const dbIngress = ingress.filter((r) => r.Properties.FromPort === 5432);
      assert.equal(dbIngress.length, 2, "5432 from app SG and migrate SG only");
      for (const sg of Object.values(net.findResources("AWS::EC2::SecurityGroup")) as any[]) {
        for (const r of sg.Properties.SecurityGroupIngress ?? []) assert.notEqual(r.CidrIp, "0.0.0.0/0", "no open ingress");
      }
    });

    test("ALB lock 1: the only ingress is the CloudFront origin-facing prefix list, on the listener port", () => {
      const ingress = Object.values(app.findResources("AWS::EC2::SecurityGroupIngress")) as any[];
      assert.equal(ingress.length, 1);
      assert.equal(ingress[0].Properties.FromPort, 443);
      assert.ok(ingress[0].Properties.SourcePrefixListId, "source is a prefix list");
      assert.equal(ingress[0].Properties.CidrIp, undefined);
      assert.match(JSON.stringify(app.findResources("Custom::AWS")), /com\.amazonaws\.global\.cloudfront\.origin-facing/);
    });

    test("ALB lock 2: default action is 403; only the secret origin header is forwarded", () => {
      app.hasResourceProperties("AWS::ElasticLoadBalancingV2::Listener", {
        DefaultActions: [Match.objectLike({ Type: "fixed-response", FixedResponseConfig: Match.objectLike({ StatusCode: "403" }) })],
      });
      const rules = Object.values(app.findResources("AWS::ElasticLoadBalancingV2::ListenerRule")) as any[];
      assert.equal(rules.length, 1, "exactly one forwarding rule");
      const cond = rules[0].Properties.Conditions;
      assert.equal(cond.length, 1);
      assert.equal(cond[0].Field, "http-header");
      assert.equal(cond[0].HttpHeaderConfig.HttpHeaderName, ORIGIN_VERIFY_HEADER);
      assert.match(JSON.stringify(cond[0].HttpHeaderConfig.Values), /resolve:secretsmanager/, "value comes from Secrets Manager, not the template");
      assert.equal(rules[0].Properties.Actions[0].Type, "forward");
      // and CloudFront sends that header
      const dist = Object.values(edge.findResources("AWS::CloudFront::Distribution"))[0] as any;
      const origin = dist.Properties.DistributionConfig.Origins[0];
      assert.equal(origin.OriginCustomHeaders[0].HeaderName, ORIGIN_VERIFY_HEADER);
      assert.match(JSON.stringify(origin.OriginCustomHeaders[0].HeaderValue), /resolve:secretsmanager/);
    });

    test("ALB: idle timeout suits WebSockets, invalid headers dropped", () => {
      app.hasResourceProperties("AWS::ElasticLoadBalancingV2::LoadBalancer", {
        LoadBalancerAttributes: Match.arrayWith([
          { Key: "idle_timeout.timeout_seconds", Value: "120" },
          { Key: "routing.http.drop_invalid_header_fields.enabled", Value: "true" },
        ]),
      });
    });

    test("tasks: ARM64, non-root, read-only root, secrets injected (never plain env), fan-out on, proxy hops set", () => {
      const tds = Object.values(app.findResources("AWS::ECS::TaskDefinition")) as any[];
      assert.equal(tds.length, 2, "app + migrate");
      for (const td of tds) {
        assert.equal(td.Properties.RuntimePlatform.CpuArchitecture, "ARM64");
        for (const c of td.Properties.ContainerDefinitions) {
          assert.equal(c.User, "1000:1000", `${c.Name} runs as the node user`);
          assert.equal(c.ReadonlyRootFilesystem, true);
          for (const e of c.Environment ?? []) {
            assert.doesNotMatch(e.Name, /SECRET|PASSWORD|KEY_ID|API_KEYS|TOKEN/i, `${e.Name} must be a secret, not plain env`);
          }
          assert.ok((c.Secrets ?? []).length >= 2, `${c.Name} gets secrets from Secrets Manager`);
        }
      }
      const appC = tds.flatMap((td) => td.Properties.ContainerDefinitions).find((c: any) => c.Name === "app");
      const env = Object.fromEntries(appC.Environment.map((e: any) => [e.Name, e.Value]));
      assert.equal(env.REALTIME_FANOUT, "pg");
      assert.equal(env.TRUST_PROXY, p.cfg.vpcCidr);
      assert.equal(env.TRUST_PROXY_HOPS, "2");
      assert.equal(env.NODE_ENV, "production");
      assert.equal(env.DB_SSL, "true");
      assert.equal(env.WEBSITE_ORDERS_ENABLED, undefined, "website ordering stays off by default");
      assert.deepEqual(appC.Secrets.map((s: any) => s.Name).sort(), ["JWT_SECRET", "POS_APP_SECRET", "WEBSITE_API_KEYS"]);
      const mig = tds.flatMap((td) => td.Properties.ContainerDefinitions).find((c: any) => c.Name === "migrate");
      assert.deepEqual(mig.Command, ["migrate"]);
      assert.deepEqual(mig.Secrets.map((s: any) => s.Name).sort(), ["BOOTSTRAP_ADMIN_SECRET", "DB_ADMIN_SECRET", "POS_APP_SECRET"]);
      for (const td of tds) {
        const vol = td.Properties.Volumes.find((v: any) => v.EFSVolumeConfiguration);
        assert.equal(vol.EFSVolumeConfiguration.TransitEncryption, "ENABLED");
        assert.equal(vol.EFSVolumeConfiguration.AuthorizationConfig.IAM, "ENABLED");
      }
    });

    test("service: circuit breaker with rollback, private subnets, no public IP, desired count per env", () => {
      app.hasResourceProperties("AWS::ECS::Service", {
        DesiredCount: env === "prod" ? 2 : 1,
        DeploymentConfiguration: Match.objectLike({ DeploymentCircuitBreaker: { Enable: true, Rollback: true }, MinimumHealthyPercent: 100 }),
        NetworkConfiguration: { AwsvpcConfiguration: Match.objectLike({ AssignPublicIp: "DISABLED" }) },
      });
      app.hasResourceProperties("AWS::ApplicationAutoScaling::ScalableTarget", { MinCapacity: env === "prod" ? 2 : 1, MaxCapacity: env === "prod" ? 4 : 2 });
    });

    test("edge: WAF is CLOUDFRONT-scoped in us-east-1; dynamic paths are not cached; HTTPS enforced", () => {
      assert.equal(p.edgeGlobal.region, "us-east-1");
      t(p.edgeGlobal).hasResourceProperties("AWS::WAFv2::WebACL", { Scope: "CLOUDFRONT" });
      const cfg = (Object.values(edge.findResources("AWS::CloudFront::Distribution"))[0] as any).Properties.DistributionConfig;
      const CACHING_DISABLED = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad";
      const ALL_VIEWER_EXCEPT_HOST = "b689b0a8-53d0-40ab-baf2-68738e2966ac";
      for (const b of [cfg.DefaultCacheBehavior, ...cfg.CacheBehaviors.filter((x: any) => ["/api/*", "/ws"].includes(x.PathPattern))]) {
        assert.equal(b.CachePolicyId, CACHING_DISABLED, `${b.PathPattern ?? "default"} not cached`);
        assert.equal(b.OriginRequestPolicyId, ALL_VIEWER_EXCEPT_HOST, `${b.PathPattern ?? "default"} forwards headers, cookies, query strings (WebSocket upgrade)`);
        assert.equal(b.ViewerProtocolPolicy, "redirect-to-https");
        assert.equal(b.AllowedMethods.length, 7);
      }
      assert.ok(cfg.WebACLId, "WAF attached");
    });

    /* ── Security's mandatory infra requirements (SECURITY_AUDIT_REPORT.md §6) ── */

    test("SEC 3: ALB appends to X-Forwarded-For (never preserve/remove)", () => {
      app.hasResourceProperties("AWS::ElasticLoadBalancingV2::LoadBalancer", {
        LoadBalancerAttributes: Match.arrayWith([{ Key: "routing.http.xff_header_processing.mode", Value: "append" }]),
      });
    });

    test("SEC 4/5: /api/* and /ws uncached, all viewer headers + query strings forwarded, HSTS >= 180 days, HTTP redirected", () => {
      const dist = (Object.values(edge.findResources("AWS::CloudFront::Distribution"))[0] as any).Properties.DistributionConfig;
      const ws = dist.CacheBehaviors.find((b: any) => b.PathPattern === "/ws");
      const api = dist.CacheBehaviors.find((b: any) => b.PathPattern === "/api/*");
      for (const b of [api, ws]) {
        assert.equal(b.CachePolicyId, "4135ea2d-6df8-44a3-9df3-4b5a84be39ad", "CachingDisabled");
        // AllViewerExceptHostHeader: every viewer header (Authorization, X-Guest-Session, Idempotency-Key,
        // X-Api-Key, X-Razorpay-Signature, Content-Type, Upgrade/Sec-WebSocket-*), all cookies, all query strings.
        assert.equal(b.OriginRequestPolicyId, "b689b0a8-53d0-40ab-baf2-68738e2966ac");
        assert.equal(b.ViewerProtocolPolicy, "redirect-to-https");
        assert.ok(b.ResponseHeadersPolicyId, "HSTS policy attached");
      }
      edge.hasResourceProperties("AWS::CloudFront::ResponseHeadersPolicy", {
        ResponseHeadersPolicyConfig: Match.objectLike({
          SecurityHeadersConfig: Match.objectLike({
            StrictTransportSecurity: Match.objectLike({ Override: true, AccessControlMaxAgeSec: Match.anyValue() }),
          }),
        }),
      });
      const rhp = Object.values(edge.findResources("AWS::CloudFront::ResponseHeadersPolicy"))[0] as any;
      assert.ok(rhp.Properties.ResponseHeadersPolicyConfig.SecurityHeadersConfig.StrictTransportSecurity.AccessControlMaxAgeSec >= 15552000);
    });

    test("SEC 6: no CloudFront or ALB access logs (they keep the /ws?token= query string); WAF logs redact it", () => {
      const dist = (Object.values(edge.findResources("AWS::CloudFront::Distribution"))[0] as any).Properties.DistributionConfig;
      assert.equal(dist.Logging, undefined);
      const lb = Object.values(app.findResources("AWS::ElasticLoadBalancingV2::LoadBalancer"))[0] as any;
      const attrs = Object.fromEntries((lb.Properties.LoadBalancerAttributes ?? []).map((a: any) => [a.Key, a.Value]));
      assert.notEqual(attrs["access_logs.s3.enabled"], "true");
      const logCfg = Object.values(t(p.edgeGlobal).findResources("AWS::WAFv2::LoggingConfiguration"))[0] as any;
      const red = JSON.stringify(logCfg.Properties.RedactedFields);
      for (const f of ["QueryString", "authorization", "x-guest-session", "x-api-key"]) assert.match(red, new RegExp(f));
      const logBucket = Object.entries(data.findResources("AWS::S3::Bucket")).find(([id]) => id.startsWith("AccessLogs"))![1] as any;
      assert.ok(logBucket.Properties.BucketEncryption, "log bucket encrypted");
      assert.ok(logBucket.Properties.LifecycleConfiguration.Rules[0].ExpirationInDays <= 90, "short retention");
    });

    test("SEC 7/8/10: secrets only via ECS secrets; DB TLS verify-full with the RDS CA; no test-only switches; production mode", () => {
      const tds = Object.values(app.findResources("AWS::ECS::TaskDefinition")) as any[];
      const appC = tds.flatMap((td) => td.Properties.ContainerDefinitions).find((c: any) => c.Name === "app");
      const env = Object.fromEntries(appC.Environment.map((e: any) => [e.Name, e.Value]));
      assert.equal(env.NODE_ENV, "production");
      assert.equal(env.DB_SSL, "true");
      assert.equal(env.DB_CA_BUNDLE, "/etc/ssl/certs/rds-global-bundle.pem");
      for (const banned of ["DB_TLS_INSECURE", "ALLOW_DB_SUPERUSER", "ALLOW_MOCK_PAYMENTS", "DATABASE_URL", "JWT_SECRET", "WEBSITE_API_KEYS"]) {
        assert.equal(env[banned], undefined, `${banned} must not be plain env`);
      }
      const secrets = appC.Secrets.map((x: any) => x.Name);
      for (const need of ["JWT_SECRET", "WEBSITE_API_KEYS", "POS_APP_SECRET"]) assert.ok(secrets.includes(need), need);
      // generated lengths satisfy configProblems (JWT >= 32, website keys >= 24)
      const gen = Object.values(data.findResources("AWS::SecretsManager::Secret")).map((x: any) => x.Properties.GenerateSecretString);
      assert.ok(gen.some((g: any) => g?.PasswordLength === 64), "JWT secret 64 chars");
      assert.ok(gen.some((g: any) => g?.PasswordLength === 48), "website keys 48 chars");
      data.hasResourceProperties("AWS::RDS::DBParameterGroup", { Parameters: Match.objectLike({ "rds.force_ssl": "1" }) });
    });

    test("SEC 7: with website ordering on, the Razorpay keys are ECS secrets too", () => {
      const q = build(env, { websiteOrdersEnabled: "true" });
      const appC = (Object.values(t(q.app).findResources("AWS::ECS::TaskDefinition")) as any[])
        .flatMap((td) => td.Properties.ContainerDefinitions).find((c: any) => c.Name === "app");
      const secrets = appC.Secrets.map((x: any) => x.Name);
      for (const k of ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"]) assert.ok(secrets.includes(k), k);
      assert.ok(!appC.Environment.some((e: any) => /RAZORPAY/.test(e.Name)));
    });

    test("SEC 9: WAF rate rules on POST login and POST QR orders; managed rules; body-size exempt only for the photo upload", () => {
      const acl = Object.values(t(p.edgeGlobal).findResources("AWS::WAFv2::WebACL"))[0] as any;
      const rules = acl.Properties.Rules as any[];
      const byName = Object.fromEntries(rules.map((r) => [r.Name, r]));
      for (const [name, path] of [["rate-login", "/api/auth/login"], ["rate-qr-orders", "/api/qr/orders"]]) {
        const sd = JSON.stringify(byName[name].Statement.RateBasedStatement.ScopeDownStatement);
        assert.match(sd, /"Method"/);
        assert.match(sd, /"SearchString":"POST"/);
        assert.match(sd, new RegExp(path.replace(/\//g, "\\/")));
      }
      assert.ok(byName.AWSManagedRulesCommonRuleSet && byName.AWSManagedRulesKnownBadInputsRuleSet);
      const overrides = byName.AWSManagedRulesCommonRuleSet.Statement.ManagedRuleGroupStatement.RuleActionOverrides;
      assert.deepEqual(overrides, [{ Name: "SizeRestrictions_BODY", ActionToUse: { Count: {} } }]);
      const guard = JSON.stringify(byName["body-size-except-photo-upload"]);
      assert.match(guard, /SizeRestrictions_Body/);
      assert.match(guard, /\/api\/callable\/catalogAdmin\/uploadItemImage/);
      assert.ok(byName["body-size-except-photo-upload"].Priority > byName.AWSManagedRulesCommonRuleSet.Priority);
      assert.deepEqual(byName["body-size-except-photo-upload"].Action, { Block: {} });
    });

    test("SEC-04-H2: WAF rate rules URL-decode the path first (/api/qr/%6frders is the same route to the server)", () => {
      const acl = Object.values(t(p.edgeGlobal).findResources("AWS::WAFv2::WebACL"))[0] as any;
      const byName = Object.fromEntries((acl.Properties.Rules as any[]).map((r) => [r.Name, r]));
      for (const name of ["rate-login", "rate-qr-orders"]) {
        assert.ok(byName[name], `${name} exists`);
        const stmts = byName[name].Statement.RateBasedStatement.ScopeDownStatement.AndStatement.Statements as any[];
        const pathMatch = stmts.find((x) => x.ByteMatchStatement?.FieldToMatch?.UriPath);
        const types = (pathMatch.ByteMatchStatement.TextTransformations as any[]).sort((a, b) => a.Priority - b.Priority).map((x) => x.Type);
        assert.equal(types[0], "URL_DECODE", `${name}: URL_DECODE before any other transformation`);
      }
    });

    test("CI role trusts only this repo's GitHub environment", () => {
      const role = Object.values(t(p.ci).findResources("AWS::IAM::Role"))[0] as any;
      const cond = role.Properties.AssumeRolePolicyDocument.Statement[0].Condition;
      assert.equal(cond.StringEquals["token.actions.githubusercontent.com:sub"], `repo:example/nextlevel-pos:environment:${env}`);
      assert.equal(cond.StringEquals["token.actions.githubusercontent.com:aud"], "sts.amazonaws.com");
      t(p.ci).hasResourceProperties("AWS::ECR::Repository", { ImageScanningConfiguration: { ScanOnPush: true }, ImageTagMutability: "IMMUTABLE" });
    });

    test("monitoring: alarms notify SNS; a multi-region CloudTrail with validation", () => {
      const mon = t(p.monitoring);
      const alarms = Object.values(mon.findResources("AWS::CloudWatch::Alarm")) as any[];
      assert.ok(alarms.length >= 10);
      for (const a of alarms) assert.ok(a.Properties.AlarmActions?.length, `${a.Properties.AlarmName} notifies`);
      mon.hasResourceProperties("AWS::CloudTrail::Trail", { IsMultiRegionTrail: true, EnableLogFileValidation: true });
    });
  });
}

describe("options", () => {
  test("SEC-04-H1: prod never synthesizes without a custom domain (CloudFront -> ALB would be plain HTTP)", () => {
    assert.throws(() => build("prod", NO_DOMAIN), /domainName/);
    assert.throws(() => build("prod", { ...NO_DOMAIN, allowHttpOrigin: "true" }), /domainName/, "the opt-out is staging-only");
  });

  test("SEC-04-H1: staging without a domain refuses unless allowHttpOrigin=true is given explicitly", () => {
    assert.throws(() => build("staging", NO_DOMAIN), /allowHttpOrigin/);
    const p = build("staging", { ...NO_DOMAIN, allowHttpOrigin: "true" });
    const dist = (Object.values(t(p.edge).findResources("AWS::CloudFront::Distribution"))[0] as any).Properties.DistributionConfig;
    assert.equal(dist.Origins[0].CustomOriginConfig.OriginProtocolPolicy, "http-only");
    const app = new App({ context: { env: "staging", account: "111111111111", githubRepo: "example/nextlevel-pos", ...NO_DOMAIN, allowHttpOrigin: "true" } });
    buildPos(app);
    Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
    assert.doesNotThrow(() => app.synth(), "opted-out staging still passes cdk-nag");
  });

  test("a custom domain moves the ALB to HTTPS 443 and the origin to HTTPS-only", () => {
    const p = build("prod");
    const app = t(p.app);
    app.hasResourceProperties("AWS::ElasticLoadBalancingV2::Listener", { Port: 443, Protocol: "HTTPS" });
    const ingress = Object.values(app.findResources("AWS::EC2::SecurityGroupIngress")) as any[];
    assert.deepEqual(ingress.map((r) => r.Properties.FromPort), [443]);
    const dist = (Object.values(t(p.edge).findResources("AWS::CloudFront::Distribution"))[0] as any).Properties.DistributionConfig;
    assert.equal(dist.Origins[0].CustomOriginConfig.OriginProtocolPolicy, "https-only");
    assert.deepEqual(dist.Aliases, ["pos.example.com"]);
    t(p.edgeGlobal).hasResourceProperties("AWS::CertificateManager::Certificate", { DomainName: "pos.example.com" });
  });

  test("bootstrap mode starts the service at zero tasks with no autoscaling", () => {
    const p = build("prod", { bootstrap: "true" });
    const app = t(p.app);
    app.hasResourceProperties("AWS::ECS::Service", { DesiredCount: 0 });
    app.resourceCountIs("AWS::ApplicationAutoScaling::ScalableTarget", 0);
  });

  test("cdk-nag AwsSolutions passes (every finding fixed or acknowledged with a reason) for both environments", () => {
    for (const env of ["staging", "prod"] as const) {
      const app = new App({ context: { env, account: "111111111111", githubRepo: "example/nextlevel-pos", ...DOMAIN } });
      buildPos(app);
      Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
      assert.doesNotThrow(() => app.synth(), `${env} synth with cdk-nag`);
    }
  });
});
