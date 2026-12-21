// The example bug-fix playbook in content/docs/usage/connecting-github.md: it must be the tested file,
// word for word, and it must behave as the guide says.
import { readFileSync } from 'node:fs';
import { allowlistGate, createFramework } from '@fyllo-agent/core';
import { fakeRuntime, fakeWorkspace, memoryStore } from '@fyllo-agent/testing';
import { expect, test } from 'vitest';
import { githubSource } from '../src/github-source.js';
import { fakeGitHub } from '../src/testing/index.js';
import bugfix from './helpers/bugfix-playbook.js';

const REPO = 'acme/app';

test('the guide quotes the example playbook exactly', () => {
  const guide = readFileSync(
    new URL('../../../content/docs/usage/connecting-github.md', import.meta.url),
    'utf8',
  );
  const example = readFileSync(new URL('./helpers/bugfix-playbook.ts', import.meta.url), 'utf8');
  expect(guide).toContain(`\`\`\`ts\n${example}\`\`\``);
});

test('the example playbook on GitHub Triggers: labelled issues in observe mode, mentions wait', async () => {
  let ms = Date.parse('2026-12-01T09:00:00Z');
  const clock = () => new Date(ms);
  const gh = fakeGitHub({ clock });
  const github = githubSource({
    repos: [REPO],
    token: 'test-token',
    fetch: gh.fetch,
    clock,
    pollIntervalMs: 3_600_000,
    agent: { mentions: ['@fyllo'] },
  });
  const fyllo = createFramework({
    store: memoryStore(),
    runtime: fakeRuntime(),
    sources: [github],
    gate: allowlistGate({ github: { humans: ['alice', 'bob'] } }),
    playbooks: [bugfix],
    // Observe mode accepts nothing, so no workspace is prepared and no tool runs.
    workspaces: [fakeWorkspace({ kind: 'git' })],
    tools: github.tools({
      workspace: {
        repositoryName: () => 'app',
        checkout: async () => undefined,
        push: async () => {
          throw new Error('not in observe mode');
        },
      },
    }),
    clock,
  });
  await fyllo.start();
  ms += 10_000;
  const opened = gh.openIssue(REPO, { title: 'Login fails', labels: ['bug'], author: 'alice' });
  const later = gh.openIssue(REPO, { title: 'Crash on save', author: 'alice' });
  ms += 1000;
  gh.label(REPO, later, 'bug', 'bob');
  const question = gh.openIssue(REPO, { title: 'How do I?', author: 'alice' });
  ms += 1000;
  gh.comment(REPO, question, 'bob', '@fyllo is this a bug?');
  gh.openIssue(REPO, { title: 'Spam', labels: ['bug'], author: 'stranger' });
  await github.sync();
  await fyllo.settle();

  // Each labelled issue once: opened with the label, or labelled later. The stranger's isn't.
  const wouldAccept = (await fyllo.decisions({ playbook: 'bugfix' })).filter(
    (d) => d.kind === 'would_accept',
  );
  const issues = [];
  for (const d of wouldAccept) {
    const trigger = await fyllo.trigger(d.triggers[0] as `github:${string}`);
    expect(trigger?.kind).toBe('issue.labeled');
    issues.push(trigger?.data?.number);
  }
  expect(issues.sort()).toEqual([opened, later]);
  const mention = gh.comments(REPO, question)[0];
  expect(await fyllo.disposition(`github:comment/${mention?.id}`)).toMatchObject({
    admission: { strength: 'explicit' },
    routing: { candidates: ['bugfix'] },
  });
  expect(
    (await fyllo.decisions()).filter((d) => d.kind === 'ignore').map((d) => d.reason),
  ).toContain("gate: human 'stranger' is not on the allowlist");
  await fyllo.stop();
});
