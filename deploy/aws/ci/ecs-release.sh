#!/usr/bin/env bash
# Release one image to one environment on ECS (called by .github/workflows/deploy.yml).
#
#   ecs-release.sh <env> <image-uri-with-tag>
#
# 1. clone the current migrate task definition with the new image, run it once
#    (RunTask, private subnets, migrate SG), wait, fail on a non-zero exit;
# 2. clone the app task definition with the new image and update the service;
#    the ECS circuit breaker rolls back by itself if the new tasks fail health;
# 3. wait for a COMPLETED rollout, then record the tag in SSM so a later
#    `cdk deploy` keeps this image.
# Needs: aws CLI v2, jq; credentials of the pos-<env>-github-deploy role.
set -euo pipefail
ENV=${1:?env}; IMAGE=${2:?image}
TAG=${IMAGE##*:}
CLUSTER=pos-$ENV; SERVICE=pos-$ENV-app; APP_FAMILY=pos-$ENV-app; MIG_FAMILY=pos-$ENV-migrate
PARAM=/pos/$ENV/app/image-tag
log() { echo "::notice::$*"; echo "[release $(date -u +%T)] $*"; }

out() { aws cloudformation describe-stacks --stack-name "PosApp-$ENV" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
SUBNETS=$(out TaskSubnets); MIG_SG=$(out MigrateSecurityGroup)

# Copy a registered task definition, swapping the image of every container.
clone() {
  aws ecs describe-task-definition --task-definition "$1" --query taskDefinition --output json \
    | jq --arg img "$IMAGE" 'del(.taskDefinitionArn,.revision,.status,.requiresAttributes,.compatibilities,.registeredAt,.registeredBy,.deregisteredAt)
        | .containerDefinitions |= map(.image = $img)' > "/tmp/$1.json"
  aws ecs register-task-definition --cli-input-json "file:///tmp/$1.json" --query taskDefinition.taskDefinitionArn --output text
}

log "migrate: registering $MIG_FAMILY with $TAG"
MIG_TD=$(clone "$MIG_FAMILY")
TASK=$(aws ecs run-task --cluster "$CLUSTER" --task-definition "$MIG_TD" --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[${SUBNETS}],securityGroups=[${MIG_SG}],assignPublicIp=DISABLED}" \
  --started-by "github-${GITHUB_RUN_ID:-manual}" --query 'tasks[0].taskArn' --output text)
if [ -z "$TASK" ] || [ "$TASK" = None ]; then echo "run-task returned no task"; exit 1; fi
log "migrate: task $TASK"
aws ecs wait tasks-stopped --cluster "$CLUSTER" --tasks "$TASK"
CODE=$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK" --query 'tasks[0].containers[0].exitCode' --output text)
REASON=$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK" --query 'tasks[0].stoppedReason' --output text)
TASK_ID=${TASK##*/}
aws logs get-log-events --log-group-name "/pos/$ENV/migrate" --log-stream-name "migrate/migrate/$TASK_ID" \
  --query 'events[].message' --output text 2>/dev/null | tr '\t' '\n' | tail -60 || true
[ "$CODE" = 0 ] || { echo "::error::migration failed (exit $CODE, $REASON); the service was NOT updated"; exit 1; }
log "migrate: done"

log "app: registering $APP_FAMILY with $TAG"
APP_TD=$(clone "$APP_FAMILY")
aws ecs update-service --cluster "$CLUSTER" --service "$SERVICE" --task-definition "$APP_TD" --query 'service.deployments[0].id' --output text
log "app: waiting for the rollout (circuit breaker rolls back on failure)"
for i in $(seq 1 90); do
  STATE=$(aws ecs describe-services --cluster "$CLUSTER" --services "$SERVICE" \
    --query "services[0].deployments[?taskDefinition=='$APP_TD'].rolloutState | [0]" --output text)
  case "$STATE" in
    COMPLETED) log "app: rollout COMPLETED"; break ;;
    FAILED) echo "::error::rollout FAILED; ECS rolled back to the previous task definition"; exit 1 ;;
  esac
  [ "$i" = 90 ] && { echo "::error::rollout did not complete in 30 minutes"; exit 1; }
  sleep 20
done
aws ssm put-parameter --name "$PARAM" --value "$TAG" --type String --overwrite >/dev/null
log "released $TAG to $ENV"
