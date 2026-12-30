// A Worker checks out repositories on demand, fixes one, pushes it and opens its pull request.
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  allowlistGate,
  createFyllo,
  loopRuntime,
  type Playbook,
  withSandbox,
} from '@fyllo-agent/core';
import type { Source, SourceContext } from '@fyllo-agent/core/spi';
import { localSandbox } from '@fyllo-agent/sandbox-local';
import { type ModelStep, memoryStore, scriptedModel } from '@fyllo-agent/testing';
import { gitWorkspace } from '@fyllo-agent/workspace-git';
import { expect, onTestFinished, test } from 'vitest';
import { makeRemote, sh, tempDir } from '../../workspace-git/test/helpers/repos.js';
import { githubSource } from '../src/github-source.js';
import { fakeGitHub } from '../src/testing/index.js';
import { pullRequestTools } from './helpers/pull-request.js';

const call = (name: string, args: Record<string, unknown>): ModelStep => ({
  toolCalls: [{ name, args }],
});

test('clone two repositories, fix one, push it and open its pull request', async () => {
  const root = tempDir('on-demand');
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const app = makeRemote(join(root, 'app'), { 'read.js': 'event.id' });
  const lib = makeRemote(join(root, 'lib'), { 'event.json': '{"id":1}\n' });
  const seed = join(root, 'seed');
  sh('git', ['clone', '-q', lib, seed]);
  writeFileSync(join(seed, 'event.json'), '{"key":1}\n');
  sh('git', ['commit', '-qam', 'rename id'], seed);
  sh('git', ['push', '-q'], seed);

  const git = gitWorkspace({
    resolve: () => ({ repositories: { app: { url: app }, lib: { url: lib } } }),
  });
  const gh = fakeGitHub();
  const github = githubSource({ repos: ['acme/lib'], fetch: gh.fetch, token: 'test-token' });
  let context: SourceContext | undefined;
  const source: Source = {
    id: 'chat',
    kind: 'chat',
    async start(ctx) {
      context = ctx;
    },
    async stop() {},
    async send(msg) {
      return { ok: true, messageId: msg.id };
    },
  };
  const playbook: Playbook = {
    id: 'fix',
    version: 1,
    description: 'Fix a reported bug',
    mode: 'auto',
    priority: 'normal',
    instructions: 'Find the cause and fix it.',
    workspace: 'git',
    match: () => 'start',
    kits: [
      {
        tools: pullRequestTools(github, 'lib', lib, 'trunk', 'acme/lib'),
      },
    ],
    communication: { ack: 'none', progress: 'none', maxWords: 100 },
    stages: {
      triage: { description: 'Find the cause.', next: ['fixed'] },
      fixed: { description: 'A pull request is open.', next: [], terminal: 'done' },
    },
    initialStage: 'triage',
  };
  const model = scriptedModel([
    call('workspace_git', { action: 'clone', repository: 'app' }),
    call('workspace_git', { action: 'clone', repository: 'lib' }),
    call('workspace_exec', { cwd: 'lib', command: `echo '{"id":1}' > event.json` }),
    call('workspace_exec', {
      cwd: 'lib',
      command: 'git -c user.name=Tester -c user.email=tester@example.com commit -qam "Restore id"',
    }),
    () =>
      call('workspace_git', {
        action: 'push',
        repository: 'lib',
        to: { branch: `fyllo/${store.snapshot().tickets[0]?.shortName}` },
      }),
    call('github_open_pr', { repository: 'lib', title: 'Restore id', body: 'Fixes the reader.' }),
    call('report', { state: 'progress', stage: 'fixed', summary: 'PR open', message: 'PR open' }),
    { text: 'Done' },
  ]);
  const store = memoryStore();
  const runtime = loopRuntime(model, { model: { provider: 'test', id: 'test' } });
  const engine = createFyllo({
    runtime,
    store: store.connect(),
    gate: allowlistGate({ chat: { humans: ['reporter'] } }),
    sources: [source],
    playbooks: [playbook],
    workspaces: [
      withSandbox(localSandbox({ root: join(root, 'sandboxes') }), git, { kind: 'git' }),
    ],
  });
  await engine.start();
  onTestFinished(() => engine.stop());
  await context?.receive({
    id: 'chat:1',
    actor: { kind: 'human', id: 'reporter' },
    kind: 'message',
    threads: ['chat:bug'],
    text: 'The reader ignores new events.',
    addressed: 'direct',
    at: new Date(),
    replyTo: [{ source: 'chat', target: 'bug' }],
  });
  await engine.settle();
  while (runtime.busy()) {
    await runtime.idle();
    await engine.settle();
  }

  expect(model.requests[0]?.system.map((s) => s.text).join('\n')).toContain(
    'Repositories: app, lib',
  );
  expect(store.snapshot().tickets[0]).toMatchObject({ stage: 'fixed', outcome: 'done' });
  const branch = sh('git', ['branch', '--list', 'fyllo/*'], lib).trim();
  expect(sh('git', ['show', `${branch}:event.json`], lib)).toContain('"id"');
  expect(sh('git', ['branch', '--list', 'fyllo/*'], app).trim()).toBe('');
  expect(gh.pull('acme/lib', 1)?.title).toBe('Restore id');
}, 15000);
