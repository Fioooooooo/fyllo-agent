/**
 * Risk levels and action policies (design 05, "Risk levels"; design 03, "Actions and
 * approvals"), and the rules for tool names (design 02, "Tools").
 */

export const RISKS = ['read', 'draft', 'reversible', 'irreversible'] as const;

/**
 * What a tool call does. `read`: no side effects outside the framework; `draft`: creates
 * something a person reviews before it has effect; `reversible`: changes live state that can
 * be undone; `irreversible`: can't be undone, or has external consequences. Unknown means
 * `irreversible`.
 */
export type Risk = (typeof RISKS)[number];

/**
 * What a worker may do without asking, per risk level. `auto` runs the call, `deny` refuses
 * it. `approve` (a person approves the exact call) is part of the type but not available yet:
 * the playbook can start, but a call that requires approval is denied.
 */
export interface ActionPolicy {
  read: 'auto';
  draft: 'auto' | 'approve';
  reversible: 'auto' | 'approve' | 'deny';
  irreversible: 'approve' | 'deny';
}

/** The policy of a playbook without `actions`: it may create what a person reviews, nothing more. */
export const DEFAULT_ACTIONS: Readonly<ActionPolicy> = Object.freeze({
  read: 'auto',
  draft: 'auto',
  reversible: 'deny',
  irreversible: 'deny',
});

/** What the policy does with a call of this risk. `approve` can't run yet, so it refuses. */
export function actionFor(policy: ActionPolicy, risk: Risk): 'auto' | 'deny' {
  return policy[risk] === 'auto' ? 'auto' : 'deny';
}
