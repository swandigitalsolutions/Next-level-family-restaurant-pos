import { Validations } from "aws-cdk-lib";
import type { IConstruct } from "constructs";

export interface NagAck {
  id: string;
  reason: string;
  /** Granular findings (e.g. "Resource::*", "Policy::arn:<AWS::Partition>:iam::aws:policy/x"); each is acknowledged as id[finding]. */
  appliesTo?: string[];
}

function ids(a: NagAck): string[] {
  const base = qualify(a.id);
  return a.appliesTo?.length ? a.appliesTo.map((f) => `${base}[${f}]`) : [base];
}

/**
 * Acknowledge cdk-nag findings on a construct (and everything under it), with
 * a written reason. cdk-nag v3 uses CDK's native Validations API; the old
 * NagSuppressions helper is gone. The trailing flag is accepted for call-site
 * readability and ignored: an acknowledgment always covers the subtree.
 */
export const NagSuppressions = {
  addResourceSuppressions(scope: IConstruct | IConstruct[], acks: NagAck[], _applyToChildren?: boolean): void {
    for (const s of Array.isArray(scope) ? scope : [scope]) {
      for (const a of acks) for (const id of ids(a)) Validations.of(s).acknowledge({ id, reason: a.reason });
    }
  },
  addStackSuppressions(scope: IConstruct, acks: NagAck[]): void {
    for (const a of acks) for (const id of ids(a)) Validations.of(scope).acknowledge({ id, reason: a.reason });
  },
};

/** cdk-nag v3 reports rule ids as "<Pack>::<Rule>", e.g. "AwsSolutions::AwsSolutions-IAM5[...]". */
function qualify(id: string): string {
  if (id.includes("::")) return id;
  const pack = id.split("-")[0];
  return `${pack}::${id}`;
}
