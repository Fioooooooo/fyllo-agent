import type { Trigger } from './trigger.js';

export type Strength = 'explicit' | 'inferred' | 'none';

/** The Gate's answer: does this Trigger's actor have authority, and how much? */
export type Admission =
  /** A person with authority asked. */
  | { strength: 'explicit'; reason: string }
  /** May become work under a playbook in `observe` or `auto` mode. */
  | { strength: 'inferred'; reason: string }
  | { strength: 'none'; reason: string };

export interface GateContext {
  /** A live Ticket subscribes to one of the Trigger's Threads. */
  threadHasLiveTicket: boolean;
}

/** Pure and synchronous: no LLM, no network. */
export interface Gate {
  admit(trigger: Trigger, ctx: GateContext): Admission;
}
