import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from "aws-cdk-lib";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as iam from "aws-cdk-lib/aws-iam";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { NagSuppressions } from "./nag";
import { Construct } from "constructs";
import { names, type EnvConfig } from "./config";

/**
 * The image registry and the GitHub Actions deploy identity.
 *
 * The ECR repository and the image-tag parameter live here, not in the app
 * stack, because an image must be pushed BEFORE the ECS service can be
 * created. The app stack reads the tag from SSM at deploy time, so a later
 * infrastructure deploy keeps whatever image CI last released instead of
 * reverting it.
 *
 * GitHub Actions authenticates with OIDC: no AWS keys are stored anywhere. The
 * role trusts only `repo:<githubRepo>:environment:<env>` (a GitHub environment,
 * which can require a manual approval for prod).
 */
export class CiStack extends Stack {
  readonly repository: ecr.Repository;
  readonly imageTag: ssm.StringParameter;
  readonly deployRole: iam.Role;

  constructor(scope: Construct, id: string, cfg: EnvConfig, props?: StackProps) {
    super(scope, id, props);
    const n = names(cfg);

    this.repository = new ecr.Repository(this, "Repo", {
      repositoryName: n.ecrRepo,
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      encryption: ecr.RepositoryEncryption.KMS,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [{ description: "keep the last 50 images", maxImageCount: 50 }],
    });

    this.imageTag = new ssm.StringParameter(this, "ImageTag", {
      parameterName: n.imageTagParam,
      description: "Image tag currently released to ECS; written by the deploy workflow after a successful rollout",
      stringValue: "none-yet",
    });

    const providerArn = `arn:${this.partition}:iam::${this.account}:oidc-provider/token.actions.githubusercontent.com`;
    if (cfg.createOidcProvider) {
      new iam.OidcProviderNative(this, "GithubOidc", {
        url: "https://token.actions.githubusercontent.com",
        clientIds: ["sts.amazonaws.com"],
      });
    }

    this.deployRole = new iam.Role(this, "DeployRole", {
      roleName: n.deployRole,
      description: `GitHub Actions deploy for ${cfg.githubRepo} (${cfg.envName})`,
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(providerArn, {
        StringEquals: {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": `repo:${cfg.githubRepo}:environment:${cfg.envName}`,
        },
      }),
    });
    if (cfg.createOidcProvider) this.deployRole.node.addDependency(this.node.findChild("GithubOidc"));

    const arn = (service: string, resource: string) => `arn:${this.partition}:${service}:${this.region}:${this.account}:${resource}`;
    const role = (name: string) => `arn:${this.partition}:iam::${this.account}:role/${name}`;

    this.repository.grantPullPush(this.deployRole);
    this.deployRole.addToPolicy(new iam.PolicyStatement({
      sid: "TaskDefinitions",
      // RegisterTaskDefinition / DescribeTaskDefinition do not support resource-level permissions.
      actions: ["ecs:RegisterTaskDefinition", "ecs:DescribeTaskDefinition"],
      resources: ["*"],
    }));
    this.deployRole.addToPolicy(new iam.PolicyStatement({
      sid: "RunMigration",
      actions: ["ecs:RunTask"],
      resources: [arn("ecs", `task-definition/${n.migrateFamily}:*`)],
      conditions: { ArnEquals: { "ecs:cluster": arn("ecs", `cluster/${n.cluster}`) } },
    }));
    this.deployRole.addToPolicy(new iam.PolicyStatement({
      sid: "WatchTasksAndService",
      actions: ["ecs:DescribeTasks", "ecs:DescribeServices", "ecs:UpdateService"],
      resources: [arn("ecs", `task/${n.cluster}/*`), arn("ecs", `service/${n.cluster}/${n.service}`)],
    }));
    this.deployRole.addToPolicy(new iam.PolicyStatement({
      sid: "PassTaskRoles",
      actions: ["iam:PassRole"],
      resources: [n.appTaskRole, n.appExecRole, n.migrateTaskRole, n.migrateExecRole].map(role),
      conditions: { StringEquals: { "iam:PassedToService": "ecs-tasks.amazonaws.com" } },
    }));
    this.deployRole.addToPolicy(new iam.PolicyStatement({
      sid: "ReleasedImageTag",
      actions: ["ssm:GetParameter", "ssm:PutParameter"],
      resources: [this.imageTag.parameterArn],
    }));
    this.deployRole.addToPolicy(new iam.PolicyStatement({
      sid: "ReadMigrationLogs",
      actions: ["logs:GetLogEvents", "logs:FilterLogEvents"],
      resources: [arn("logs", `log-group:${n.migrateLogGroup}:*`)],
    }));
    this.deployRole.addToPolicy(new iam.PolicyStatement({
      sid: "ReadStackOutputs",
      actions: ["cloudformation:DescribeStacks"],
      resources: [arn("cloudformation", `stack/Pos*-${cfg.envName}/*`)],
    }));
    const acct = cfg.account ?? "<AWS::AccountId>"; // how cdk-nag renders the ARN
    NagSuppressions.addResourceSuppressions(this.deployRole, [
      { id: "AwsSolutions-IAM5", appliesTo: [
        "Resource::*",
        `Resource::arn:<AWS::Partition>:ecs:${cfg.region}:${acct}:task-definition/${n.migrateFamily}:*`,
        `Resource::arn:<AWS::Partition>:ecs:${cfg.region}:${acct}:task/${n.cluster}/*`,
        `Resource::arn:<AWS::Partition>:logs:${cfg.region}:${acct}:log-group:${n.migrateLogGroup}:*`,
        `Resource::arn:<AWS::Partition>:cloudformation:${cfg.region}:${acct}:stack/Pos*-${cfg.envName}/*`,
      ], reason: "Wildcards are bounded: ecs:RegisterTaskDefinition/DescribeTaskDefinition and ecr:GetAuthorizationToken have no resource-level permissions; task-definition revisions (:*), the cluster's task ids and the log streams are not known in advance. Everything else is a named ARN." },
    ], true);

    new CfnOutput(this, "DeployRoleArn", { value: this.deployRole.roleArn });
    new CfnOutput(this, "RepositoryUri", { value: this.repository.repositoryUri });
  }
}
