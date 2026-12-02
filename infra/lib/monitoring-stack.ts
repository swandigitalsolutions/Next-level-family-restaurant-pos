import { Duration, RemovalPolicy, Stack, StackProps } from "aws-cdk-lib";
import * as cloudtrail from "aws-cdk-lib/aws-cloudtrail";
import * as cw from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as kms from "aws-cdk-lib/aws-kms";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subs from "aws-cdk-lib/aws-sns-subscriptions";
import { Construct } from "constructs";
import { names, type EnvConfig } from "./config";
import type { AppStack } from "./app-stack";
import type { DataStack } from "./data-stack";

/**
 * Alarms -> SNS (email), one dashboard, and a multi-region CloudTrail trail to
 * an encrypted bucket with log-file validation.
 */
export class MonitoringStack extends Stack {
  readonly topic: sns.Topic;
  readonly alarms: cw.Alarm[] = [];

  constructor(scope: Construct, id: string, cfg: EnvConfig, app: AppStack, data: DataStack, props?: StackProps) {
    super(scope, id, props);
    const n = names(cfg);

    const key = new kms.Key(this, "AlarmKey", {
      alias: `alias/${n.prefix}-alarms`,
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    key.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal("cloudwatch.amazonaws.com")],
      actions: ["kms:Decrypt", "kms:GenerateDataKey*"],
      resources: ["*"],
    }));
    this.topic = new sns.Topic(this, "Alarms", { topicName: `${n.prefix}-alarms`, masterKey: key, enforceSSL: true });
    if (cfg.alarmEmail) this.topic.addSubscription(new subs.EmailSubscription(cfg.alarmEmail));

    const action = new cwActions.SnsAction(this.topic);
    const alarm = (id: string, metric: cw.IMetric, threshold: number, desc: string, op = cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD, periods = 3, missing = cw.TreatMissingData.NOT_BREACHING) => {
      const a = new cw.Alarm(this, id, {
        alarmName: `${n.prefix}-${id}`,
        alarmDescription: desc,
        metric,
        threshold,
        evaluationPeriods: periods,
        datapointsToAlarm: Math.min(periods, 2),
        comparisonOperator: op,
        treatMissingData: missing,
      });
      a.addAlarmAction(action);
      a.addOkAction(action);
      this.alarms.push(a);
      return a;
    };
    const M1 = Duration.minutes(1);
    const M5 = Duration.minutes(5);
    const alb = app.alb.metrics;
    const tg = app.targetGroup.metrics;

    alarm("alb-5xx", alb.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, { period: M5, statistic: "Sum" }), 10, "Load balancer returned 5xx (no healthy task, or tasks refusing)");
    alarm("target-5xx", alb.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, { period: M5, statistic: "Sum" }), 10, "The POS server answered 5xx");
    alarm("unhealthy-targets", tg.unhealthyHostCount({ period: M1, statistic: "Maximum" }), 1, "A task fails /api/health");
    alarm("healthy-targets-low", tg.healthyHostCount({ period: M1, statistic: "Minimum" }), 1, "No healthy task behind the load balancer: the POS is down",
      cw.ComparisonOperator.LESS_THAN_THRESHOLD, 2, cfg.bootstrap ? cw.TreatMissingData.NOT_BREACHING : cw.TreatMissingData.BREACHING);
    alarm("response-time-p95", alb.targetResponseTime({ period: M5, statistic: "p95" }), 2, "p95 response time above 2 s");
    alarm("ecs-cpu", app.service.metricCpuUtilization({ period: M5 }), 85, "Service CPU above 85%");
    alarm("ecs-memory", app.service.metricMemoryUtilization({ period: M5 }), 85, "Service memory above 85%");
    alarm("rds-cpu", data.db.metricCPUUtilization({ period: M5 }), 80, "RDS CPU above 80%");
    alarm("rds-free-storage", data.db.metricFreeStorageSpace({ period: M5 }), 5 * 1024 ** 3, "RDS free storage below 5 GiB", cw.ComparisonOperator.LESS_THAN_THRESHOLD);
    alarm("rds-free-memory", data.db.metricFreeableMemory({ period: M5 }), 256 * 1024 ** 2, "RDS freeable memory below 256 MiB", cw.ComparisonOperator.LESS_THAN_THRESHOLD);
    alarm("rds-connections", data.db.metricDatabaseConnections({ period: M5 }), 120, "More than 120 DB connections (2 tasks x DB_POOL_MAX 20 + LISTEN + ops is ~45)");
    alarm("rds-read-latency", data.db.metric("ReadLatency", { period: M5, statistic: "Average" }), 0.05, "RDS read latency above 50 ms");
    alarm("rds-write-latency", data.db.metric("WriteLatency", { period: M5, statistic: "Average" }), 0.05, "RDS write latency above 50 ms");

    new cw.Dashboard(this, "Dashboard", {
      dashboardName: `${n.prefix}`,
      widgets: [
        [
          new cw.GraphWidget({ title: "Requests / 5xx", left: [alb.requestCount({ period: M1 })], right: [alb.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, { period: M1 }), alb.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, { period: M1 })] }),
          new cw.GraphWidget({ title: "Response time", left: [alb.targetResponseTime({ statistic: "p50" }), alb.targetResponseTime({ statistic: "p95" })] }),
          new cw.GraphWidget({ title: "Healthy / unhealthy tasks", left: [tg.healthyHostCount(), tg.unhealthyHostCount()] }),
        ],
        [
          new cw.GraphWidget({ title: "ECS CPU / memory %", left: [app.service.metricCpuUtilization(), app.service.metricMemoryUtilization()] }),
          new cw.GraphWidget({ title: "RDS CPU % / connections", left: [data.db.metricCPUUtilization()], right: [data.db.metricDatabaseConnections()] }),
          new cw.GraphWidget({ title: "RDS free storage / memory", left: [data.db.metricFreeStorageSpace()], right: [data.db.metricFreeableMemory()] }),
        ],
        [new cw.AlarmStatusWidget({ title: "Alarms", alarms: this.alarms, width: 24 })],
      ],
    });

    if (cfg.createTrail) {
      const trailBucket = new s3.Bucket(this, "TrailBucket", {
        encryption: s3.BucketEncryption.S3_MANAGED, // log files themselves are SSE-KMS with the trail key
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        enforceSSL: true,
        versioned: true,
        serverAccessLogsBucket: data.logBucket,
        serverAccessLogsPrefix: "s3/cloudtrail/",
        lifecycleRules: [{ transitions: [{ storageClass: s3.StorageClass.GLACIER_INSTANT_RETRIEVAL, transitionAfter: Duration.days(90) }], expiration: Duration.days(730) }],
        removalPolicy: RemovalPolicy.RETAIN,
      });
      const trailKey = new kms.Key(this, "TrailKey", { alias: `alias/${n.prefix}-cloudtrail`, enableKeyRotation: true, removalPolicy: RemovalPolicy.RETAIN });
      new cloudtrail.Trail(this, "Trail", {
        trailName: `${n.prefix}-trail`,
        bucket: trailBucket,
        encryptionKey: trailKey,
        isMultiRegionTrail: true,
        includeGlobalServiceEvents: true,
        enableFileValidation: true,
        sendToCloudWatchLogs: true,
        cloudWatchLogsRetention: 90,
      });
    }
  }
}

