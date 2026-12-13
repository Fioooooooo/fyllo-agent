import { describe, expect, test } from 'vitest';
import { allowlistGate } from '../../src/gates/allowlist.js';
import { alice, ci, depbot, mallory, trigger } from '../helpers/fixtures.js';

const gate = allowlistGate({
  chat: { humans: ['alice'], bots: ['dependabot'], systems: 'inferred' },
  strict: { humans: ['alice'], requireMention: true },
});
const ctx = { threadHasLiveTicket: false };

describe('allowlistGate', () => {
  test.each([
    ['listed human, addressed', trigger({ actor: alice }), 'explicit'],
    ['listed human, not addressed', trigger({ actor: alice, addressed: null }), 'inferred'],
    ['unlisted human, addressed', trigger({ actor: mallory }), 'none'],
    ['listed bot', trigger({ actor: depbot }), 'inferred'],
    ['unlisted bot', trigger({ actor: { id: 'x[bot]', kind: 'bot' } }), 'none'],
    ['system with systems: inferred', trigger({ actor: ci, addressed: 'mention' }), 'inferred'],
    ['system without systems', trigger({ source: 'strict', actor: ci }), 'none'],
    ['requireMention, addressed', trigger({ source: 'strict', actor: alice }), 'explicit'],
    ['requireMention, not addressed', trigger({ source: 'strict', addressed: null }), 'none'],
    ['source without an entry', trigger({ source: 'other' }), 'none'],
  ] as const)('%s → %s', (_name, t, strength) => {
    const admission = gate.admit(t, ctx);
    expect(admission.strength).toBe(strength);
    expect(admission.reason).not.toBe('');
  });
});
