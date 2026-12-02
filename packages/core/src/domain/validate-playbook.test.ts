import { expect, test } from 'vitest';
import { echoPlaybook } from '../__tests__/fixtures.js';
import { validatePlaybooks } from './validate-playbook.js';

test('a valid playbook has no errors', () => {
  expect(validatePlaybooks([echoPlaybook()])).toEqual([]);
});

test.each([
  ['unknown initial stage', { initialStage: 'nope' }, "initialStage 'nope' is not a stage"],
  ['bad version', { version: 0 }, 'version must be a positive integer'],
  [
    'unknown next stage',
    {
      stages: {
        a: { description: '', next: ['b', 'z'] },
        b: { description: '', next: [], terminal: 'done' },
      },
      initialStage: 'a',
    },
    "stage 'a': next names unknown stage 'z'",
  ],
  [
    'waiting stage',
    { stages: { a: { description: '', next: [] } }, initialStage: 'a' },
    "stage 'a': a non-terminal stage needs next stages",
  ],
  [
    'terminal stage with next',
    { stages: { a: { description: '', next: ['a'], terminal: 'done' } }, initialStage: 'a' },
    "stage 'a': a terminal stage cannot have next stages",
  ],
  [
    'no terminal reachable',
    {
      stages: {
        a: { description: '', next: ['b'] },
        b: { description: '', next: ['a'] },
        c: { description: '', next: [], terminal: 'done' },
      },
      initialStage: 'a',
    },
    "no terminal stage is reachable from 'a'",
  ],
  [
    'template ack without template',
    { communication: { ack: 'template', progress: 'none', maxWords: 10 } },
    "communication.ack is 'template' but ackTemplate is missing",
  ],
] as const)('%s', (_name, overrides, message) => {
  // biome-ignore lint/suspicious/noExplicitAny: table rows are partial playbooks
  expect(validatePlaybooks([echoPlaybook(overrides as any)])).toContain(
    `playbook 'echo': ${message}`,
  );
});

test('duplicate ids are reported', () => {
  expect(validatePlaybooks([echoPlaybook(), echoPlaybook()])).toContain(
    "playbook 'echo': duplicate id",
  );
});
