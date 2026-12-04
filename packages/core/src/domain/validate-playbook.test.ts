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

test('tools and actions: a valid list and policy have no errors', () => {
  const playbook = echoPlaybook({
    tools: ['issue_lookup', 'github_open_pr'],
    actions: { read: 'auto', draft: 'auto', reversible: 'auto', irreversible: 'deny' },
  });
  expect(validatePlaybooks([playbook])).toEqual([]);
});

test.each([
  [
    'a badly named tool',
    { tools: ['github.open_pr'] },
    "tools: 'github.open_pr': a tool name must match ^[a-zA-Z0-9_-]{1,64}$ (letters, digits, _ and -)",
  ],
  [
    'a protocol tool',
    { tools: ['report'] },
    "tools: 'report' is a protocol tool; every worker has it already",
  ],
  ['a tool listed twice', { tools: ['a', 'a'] }, "tools: 'a' is listed twice"],
  [
    'approve, before approvals exist',
    { actions: { read: 'auto', draft: 'approve', reversible: 'deny', irreversible: 'deny' } },
    "actions.draft is 'approve', but approvals are not available yet; use 'auto'",
  ],
  [
    'approve for irreversible',
    { actions: { read: 'auto', draft: 'auto', reversible: 'deny', irreversible: 'approve' } },
    "actions.irreversible is 'approve', but approvals are not available yet; use 'deny'",
  ],
  [
    'auto for irreversible',
    { actions: { read: 'auto', draft: 'auto', reversible: 'deny', irreversible: 'auto' } },
    "actions.irreversible must be 'deny'",
  ],
  [
    'a missing level',
    { actions: { read: 'auto', draft: 'auto', irreversible: 'deny' } },
    "actions.reversible must be 'auto' or 'deny'",
  ],
  [
    'an unknown key',
    {
      actions: {
        read: 'auto',
        draft: 'auto',
        reversible: 'deny',
        irreversible: 'deny',
        autoAllow: () => true,
      },
    },
    'actions.autoAllow is not supported',
  ],
] as const)('tools and actions: %s', (_name, overrides, message) => {
  // biome-ignore lint/suspicious/noExplicitAny: table rows are partial playbooks, some invalid on purpose
  expect(validatePlaybooks([echoPlaybook(overrides as any)])).toEqual([
    `playbook 'echo': ${message}`,
  ]);
});
