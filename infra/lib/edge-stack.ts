import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from "aws-cdk-lib";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as logs from "aws-cdk-lib/aws-logs";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import * as wafv2 from "aws-cdk-lib/aws-wafv2";
import { NagSuppressions } from "./nag";
import { Construct } from "constructs";
import { names, type EnvConfig } from "./config";
import { ORIGIN_VERIFY_HEADER, type AppStack } from "./app-stack";
import type { DataStack } from "./data-stack";

/**
 * us-east-1 half of the edge: the WAF web ACL (CLOUDFRONT scope) and, with a
 * custom domain, the CloudFront certificate. Both MUST live in us-east-1.
 */
export class EdgeGlobalStack extends Stack {
  readonly webAclArn: string;
  readonly certificate?: acm.ICertificate;

  constructor(scope: Construct, id: string, cfg: EnvConfig, props?: StackProps) {
    super(scope, id, props);
    const n = names(cfg);

    const managed = (name: string, priority: number, overrides: wafv2.CfnWebACL.RuleActionOverrideProperty[] = []): wafv2.CfnWebACL.RuleProperty => ({
      name,
      priority,
      overrideAction: { none: {} },
      statement: { managedRuleGroupStatement: { vendorName: "AWS", name, ruleActionOverrides: overrides.length ? overrides : undefined } },
      visibilityConfig: { sampledRequestsEnabled: true, cloudWatchMetricsEnabled: true, metricName: name },
    });

    const acl = new wafv2.CfnWebACL(this, "WebAcl", {
      name: `${n.prefix}-edge`,
      scope: "CLOUDFRONT",
      defaultAction: { allow: {} },
      visibilityConfig: { sampledRequestsEnabled: true, cloudWatchMetricsEnabled: true, metricName: `${n.prefix}-edge` },
      rules: [
        managed("AWSManagedRulesAmazonIpReputationList", 0),
        // Dish photos are uploaded as base64 JSON (up to 20 MB on one route); the
        // common rule set's 8 KB body limit would block every upload, so that one
        // rule only counts. The server enforces its own body limits.
        managed("AWSManagedRulesCommonRuleSet", 1, [{ name: "SizeRestrictions_BODY", actionToUse: { count: {} } }]),
        managed("AWSManagedRulesKnownBadInputsRuleSet", 2),
        {
          name: "rate-login",
          priority: 3,
          action: { block: {} },
          statement: {
            rateBasedStatement: {
              limit: cfg.wafLoginRateLimitPer5Min,
              aggregateKeyType: "IP",
              scopeDownStatement: {
                byteMatchStatement: {
                  fieldToMatch: { uriPath: {} },
                  positionalConstraint: "STARTS_WITH",
                  searchString: "/api/auth/login",
                  textTransformations: [{ priority: 0, type: "LOWERCASE" }],
                },
              },
            },
          },
          visibilityConfig: { sampledRequestsEnabled: true, cloudWatchMetricsEnabled: true, metricName: "rate-login" },
        },
        {
          // Whole restaurant (tills + guests on its Wi-Fi) shares one public address:
          // keep this generous; the server's own per-route limits do the fine work.
          name: "rate-all",
          priority: 4,
          action: { block: {} },
          statement: { rateBasedStatement: { limit: cfg.wafRateLimitPer5Min, aggregateKeyType: "IP" } },
          visibilityConfig: { sampledRequestsEnabled: true, cloudWatchMetricsEnabled: true, metricName: "rate-all" },
        },
      ],
    });
    this.webAclArn = acl.attrArn;

    // WAF requires the log group name to start with aws-waf-logs-.
    const wafLogs = new logs.LogGroup(this, "WafLogs", {
      logGroupName: `aws-waf-logs-${n.prefix}`,
      retention: cfg.logRetentionDays,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    new wafv2.CfnLoggingConfiguration(this, "WafLogging", {
      resourceArn: acl.attrArn,
      logDestinationConfigs: [wafLogs.logGroupArn],
      redactedFields: [{ singleHeader: { Name: "authorization" } }, { queryString: {} }],
    });

    if (cfg.domainName) {
      const zone = route53.HostedZone.fromHostedZoneAttributes(this, "Zone", { hostedZoneId: cfg.hostedZoneId!, zoneName: cfg.hostedZoneName! });
      this.certificate = new acm.Certificate(this, "Cert", {
        domainName: cfg.domainName,
        validation: acm.CertificateValidation.fromDns(zone),
      });
    }
  }
}

/**
 * CloudFront in front of the ALB (single origin: the container serves the SPA,
 * /api, /ws and photos). Dynamic paths are never cached and get every viewer
 * header, cookie and query string (WebSocket upgrade included); Vite's hashed
 * files, fonts and dish photos are cached at the edge per the server's own
 * Cache-Control.
 */
export class EdgeStack extends Stack {
  readonly distribution: cloudfront.Distribution;

  constructor(scope: Construct, id: string, cfg: EnvConfig, app: AppStack, data: DataStack, global: EdgeGlobalStack, props?: StackProps) {
    super(scope, id, props);
    const n = names(cfg);

    const origin = new origins.HttpOrigin(app.originDomainName, {
      protocolPolicy: app.originProtocolHttps ? cloudfront.OriginProtocolPolicy.HTTPS_ONLY : cloudfront.OriginProtocolPolicy.HTTP_ONLY,
      originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
      customHeaders: { [ORIGIN_VERIFY_HEADER]: data.originVerifySecret.secretValue.unsafeUnwrap() },
      readTimeout: Duration.seconds(60),
      keepaliveTimeout: Duration.seconds(60),
      connectionAttempts: 3,
      connectionTimeout: Duration.seconds(10),
    });

    const headers = new cloudfront.ResponseHeadersPolicy(this, "Headers", {
      responseHeadersPolicyName: `${n.prefix}-headers`,
      comment: "HSTS at the edge; the server sets CSP and the other security headers itself",
      securityHeadersBehavior: {
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), includeSubdomains: false, override: true },
        contentTypeOptions: { override: false },
      },
    });

    const dynamic: cloudfront.AddBehaviorOptions = {
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      responseHeadersPolicy: headers,
      compress: false, // the server compresses JSON and serves pre-compressed bundles
    };
    const cached: cloudfront.AddBehaviorOptions = {
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
      cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED, // honours the server's Cache-Control
      responseHeadersPolicy: headers,
      compress: true,
    };

    this.distribution = new cloudfront.Distribution(this, "Cdn", {
      comment: `Next Level POS ${cfg.envName}`,
      defaultBehavior: { origin, ...dynamic },
      additionalBehaviors: {
        "/api/*": { origin, ...dynamic },
        "/ws": { origin, ...dynamic },
        "/assets/*": { origin, ...cached },
        "/fonts/*": { origin, ...cached },
      },
      domainNames: cfg.domainName ? [cfg.domainName] : undefined,
      certificate: global.certificate,
      minimumProtocolVersion: cfg.domainName ? cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021 : undefined,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: cloudfront.PriceClass[cfg.cloudfrontPriceClass === "PriceClass_100" ? "PRICE_CLASS_100" : cfg.cloudfrontPriceClass === "PriceClass_All" ? "PRICE_CLASS_ALL" : "PRICE_CLASS_200"],
      webAclId: global.webAclArn,
      enableLogging: true,
      logBucket: data.logBucket,
      logFilePrefix: `cloudfront/${cfg.envName}/`,
      enableIpv6: true,
    });

    if (cfg.domainName) {
      const zone = route53.HostedZone.fromHostedZoneAttributes(this, "Zone", { hostedZoneId: cfg.hostedZoneId!, zoneName: cfg.hostedZoneName! });
      for (const [id, Rec] of [["A", route53.ARecord], ["AAAA", route53.AaaaRecord]] as const) {
        new Rec(this, `Alias${id}`, { zone, recordName: cfg.domainName, target: route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(this.distribution)) });
      }
    }

    NagSuppressions.addResourceSuppressions(this.distribution, [
      { id: "AwsSolutions-CFR1", reason: "No geo restriction: guests (including visitors from abroad) order from the QR menu; WAF and the server's rate limits cover abuse." },
      ...(cfg.domainName ? [] : [
        { id: "AwsSolutions-CFR4", reason: "Without a custom domain the default *.cloudfront.net certificate is used, whose minimum TLS version CloudFront fixes; with -c domainName the distribution uses TLSv1.2_2021." },
      ]),
      ...(app.originProtocolHttps ? [] : [
        { id: "AwsSolutions-CFR5", reason: "Without a custom domain the ALB has no certificate, so CloudFront reaches it over HTTP inside AWS's network; the ALB accepts only CloudFront's prefix list plus the secret origin header. With -c domainName the origin is HTTPS-only (TLSv1.2)." },
      ]),
    ]);

    new CfnOutput(this, "DistributionDomainName", { value: this.distribution.distributionDomainName });
    new CfnOutput(this, "Url", { value: `https://${cfg.domainName ?? this.distribution.distributionDomainName}` });
  }
}
