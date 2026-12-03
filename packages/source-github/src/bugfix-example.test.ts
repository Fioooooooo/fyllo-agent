// The example bug-fix playbook in docs/usage/connecting-github.md: it must be the tested file,
// word for word, and it must behave as the guide says.
import { readFileSync } from 'node:fs';
import { allowlistGate, createFramework } from '@fyllo-agent/core';
import { fakeRuntime, memoryStore } from '@fyllo-agent/testing';
import { expect, test } from 'vitest';
import bugfix from './__tests__/bugfix-playbook.js';
import { githubSource } from './github-source.js';
import { fakeGitHub } from './testing/index.js';

const REPO = 'acme/app';

test('the guide quotes the example playbook exactly', () => {
  const guide = readFileSync(
    new URL('../../../docs/usage/connecting-github.md', import.meta.url),
    'utf8',
  );
  const example = readFileSync(new URL('./__tests__/bugfix-playbook.ts', import.meta.url), 'utf8');
  expect(guide).toContain(`\`\`\`ts\n${example}\`\`\``);
});

test('the example playbook on GitHub Triggers: labelled issues in observe mode, mentions wait', async () => {
  let ms = Date.parse('2026-12-01T09:00:00Z');
  const clock = () => new Date(ms);
  const gh = fakeGitHub({ clock });
  const github = githubSource({
    repos: [REPO],
    auth: { token: 'test-token' },
    fetch: gh.fetch,
    baseUrl: gh.baseUrl,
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

  const wouldAccept = await fyllo.decisions({ kinds: ['would_accept'], playbook: 'bugfix' });
  // `later` was labelled before the Source first saw it: its issue.opened already carries the
  // label, and the issue.labeled follows, so it shows twice (as the guide says).
  expect(wouldAccept.flatMap((d) => d.triggers).sort()).toEqual([
    `github:${REPO}#${opened}`,
    `github:${REPO}#${later}`,
    expect.stringMatching(/^github:event\//),
  ]);
  const mention = gh.comments(REPO, question)[0];
  expect(await fyllo.disposition(`github:comment/${mention?.id}`)).toMatchObject({
    admission: { strength: 'explicit' },
    routing: { candidates: ['bugfix'] },
  });
  expect((await fyllo.decisions({ kinds: ['ignore'] })).map((d) => d.reason).sort()).toContain(
    "gate: human 'stranger' is not on the allowlist",
  );
  await fyllo.stop();
});
