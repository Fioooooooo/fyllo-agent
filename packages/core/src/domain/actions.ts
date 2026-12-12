/**
 * Risk levels and action policies (design 05, "Risk levels"; design 03, "Actions and
 * approvals"), and the rules for tool names (design 02, "Tools").
 */

/**
 * What a tool call does. `read`: no side effects outside the framework; `draft`: creates
 * something a person reviews before it has effect; `reversible`: changes live state that can
 * be undone; `irreversible`: can't be undone, or has external consequences. Unknown means
 * `irreversible`.
 */
export type Risk = 'read' | 'draft' | 'reversible' | 'irreversible';

export const RISKS: readonly Risk[] = ['read', 'draft', 'reversible', 'irreversible'];

/**
 * What a worker may do without asking, per risk level. `auto` runs the call, `deny` refuses
 * it. `approve` (a person approves the exact call) is part of the type but not available yet:
 * a playbook that uses it is refused at startup.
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

/** The names of the protocol tools: always present, never replaced. */
export const PROTOCOL_TOOLS: readonly string[] = ['report', 'ack', 'handback', 'read'];
