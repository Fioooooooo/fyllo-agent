import { describe, expect, test } from 'vitest';
import { definePlaybook } from './define-playbook.js';
import type { Playbook } from './playbook.js';

const base: Playbook = {
  id: 'echo',
  version: 1,
  description: 'Echo a message',
  match: (t) => (t.kind === 'message' ? 'start' : 'no'),
  mode: 'auto',
  priority: 'normal',
  instructions: 'Echo it.',
  initialStage: 'received',
  stages: {
    received: { description: 'Read it', next: ['done'] },
    done: { description: 'Done', next: [], terminal: 'done' },
  },
  communication: { ack: 'none', progress: 'none', maxWords: 50 },
};

describe('definePlaybook', () => {
  test('returns the same object, typed', () => {
    const p = definePlaybook(base);
    expect(p).toBe(base);
  });

  test('throws with every problem of the playbook', () => {
    expect(() => definePlaybook({ ...base, version: 0, initialStage: 'nope' })).toThrowError(
      /Invalid playbook:\n- playbook 'echo': version must be a positive integer\n- playbook 'echo': initialStage 'nope' is not a stage/,
    );
  });
});
