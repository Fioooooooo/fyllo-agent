import type { SourceId } from '../domain/common.js';
import type { Admission, Gate } from '../domain/gate.js';

export interface AllowlistEntry {
  /** Human actor ids (as the Source reports them) who may originate work. */
  humans?: string[];
  /** Bot actor ids whose events may become inferred work. */
  bots?: string[];
  /** How to admit `system` actors (monitoring). Default `none`. Systems are never `explicit`. */
  systems?: 'inferred' | 'none';
  /** Listed humans who don't address the agent are `none` instead of `inferred`. */
  requireMention?: boolean;
}

/**
 * A Gate built from per-Source allowlists.
 *
 * - Listed humans are `explicit` when they address the agent, otherwise `inferred`
 *   (or `none` with `requireMention`).
 * - Listed bots are `inferred`. Systems are `inferred` when `systems: 'inferred'`.
 * - Everyone else, and every Source without an entry, is `none`.
 */
export function allowlistGate(config: Record<SourceId, AllowlistEntry>): Gate {
  return {
    admit(trigger): Admission {
      const entry = config[trigger.source];
      if (!entry)
        return { strength: 'none', reason: `source '${trigger.source}' has no allowlist` };
      const { actor } = trigger;

      switch (actor.kind) {
        case 'human': {
          if (!entry.humans?.includes(actor.id)) {
            return { strength: 'none', reason: `human '${actor.id}' is not on the allowlist` };
          }
          if (trigger.addressed) {
            return {
              strength: 'explicit',
              reason: `listed human '${actor.id}' addressed the agent`,
            };
          }
          if (entry.requireMention) {
            return {
              strength: 'none',
              reason: `listed human '${actor.id}' did not address the agent`,
            };
          }
          return { strength: 'inferred', reason: `listed human '${actor.id}'` };
        }
        case 'bot':
          return entry.bots?.includes(actor.id)
            ? { strength: 'inferred', reason: `listed bot '${actor.id}'` }
            : { strength: 'none', reason: `bot '${actor.id}' is not on the allowlist` };
        case 'system':
          return entry.systems === 'inferred'
            ? { strength: 'inferred', reason: `system actor on '${trigger.source}'` }
            : { strength: 'none', reason: `system actors on '${trigger.source}' are not admitted` };
      }
    },
  };
}
