import { Tags, type App, type Stack } from "aws-cdk-lib";
import { loadConfig, type EnvConfig, type EnvName } from "./config";
import { NetworkStack } from "./network-stack";
import { DataStack } from "./data-stack";
import { CiStack } from "./ci-stack";
import { AppStack } from "./app-stack";
import { EdgeGlobalStack, EdgeStack } from "./edge-stack";
import { MonitoringStack } from "./monitoring-stack";
import { NagSuppressions } from "./nag";

export interface PosStacks {
  cfg: EnvConfig;
  network: NetworkStack;
  data: DataStack;
  ci: CiStack;
  app: AppStack;
  edgeGlobal: EdgeGlobalStack;
  edge: EdgeStack;
  monitoring: MonitoringStack;
  all: Stack[];
}

/** Builds every stack of one environment into `app`. */
export function buildPos(app: App, envName?: EnvName): PosStacks {
  const cfg = loadConfig(app.node, envName);
  const e = cfg.envName;
  const env = { account: cfg.account, region: cfg.region };
  const useast1 = { account: cfg.account, region: "us-east-1" };
  const desc = (what: string) => `Next Level POS (${e}): ${what}`;

  const network = new NetworkStack(app, `PosNetwork-${e}`, cfg, { env, description: desc("network") });
  const data = new DataStack(app, `PosData-${e}`, cfg, network, { env, description: desc("data (RDS, EFS, secrets, backup)") });
  const ci = new CiStack(app, `PosCi-${e}`, cfg, { env, description: desc("ECR + GitHub OIDC deploy role") });
  const appStack = new AppStack(app, `PosApp-${e}`, cfg, network, data, { env, description: desc("ECS Fargate service + ALB") });
  appStack.addStackDependency(ci, "the image repository and released-tag parameter must exist first");
  const edgeGlobal = new EdgeGlobalStack(app, `PosEdgeGlobal-${e}`, cfg, { env: useast1, description: desc("WAF + CloudFront certificate (us-east-1)"), crossRegionReferences: true });
  const edge = new EdgeStack(app, `PosEdge-${e}`, cfg, appStack, data, edgeGlobal, { env, description: desc("CloudFront"), crossRegionReferences: true });
  const monitoring = new MonitoringStack(app, `PosMonitoring-${e}`, cfg, appStack, data, { env, description: desc("alarms, dashboard, CloudTrail") });

  const all = [network, data, ci, appStack, edgeGlobal, edge, monitoring];
  // CDK's own singleton Lambdas (log retention, AwsCustomResource provider).
  for (const s of all) {
    for (const c of s.node.children) {
      if (/^(LogRetention|AWS679f53fac002430cb0da5b7982bd2287)/.test(c.node.id)) {
        NagSuppressions.addResourceSuppressions(c, [
          { id: "AwsSolutions-IAM4", appliesTo: ["Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"], reason: "CDK-managed singleton Lambda (log retention / custom-resource provider) uses the AWS basic execution policy for its own logs." },
          { id: "AwsSolutions-IAM5", appliesTo: ["Resource::*"], reason: "CDK-managed log-retention Lambda must manage retention on log groups it cannot name in advance." },
          { id: "AwsSolutions-L1", reason: "CDK-managed singleton Lambda; its runtime is chosen by aws-cdk-lib." },
        ]);
      }
    }
  }
  for (const s of all) {
    Tags.of(s).add("environment", e);
  }
  return { cfg, network, data, ci, app: appStack, edgeGlobal, edge, monitoring, all };
}
