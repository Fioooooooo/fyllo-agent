// Constraint (design 05, "Credentials"): a workspace holds no secrets. The repository's
// credentials and the application's secrets are used host-side only: not in the environment of
// the worker's commands, not in the checkout's git config, not in any file under the workspace
// root, also after a push. A leak would show in the tool results as [REDACTED] (the framework
// knows the values), so the results must not hold that marker either.
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  allowlistGate,
  createFramework,
  loopRuntime,
  type Playbook,
  REDACTED,
  type ToolDefinition,
  ticketInfo,
  toolInput,
  withSandbox,
} from '@fyllo-agent/core';
import type { ModelMessage } from '@fyllo-agent/core/spi';
import { localSandbox } from '@fyllo-agent/sandbox-local';
import { cliSource, type ModelStep, memoryStore, scriptedModel } from '@fyllo-agent/testing';
import { afterEach, describe, expect, test } from 'vitest';
import { gitWorkspace } from '../src/git-workspace.js';
import { httpRemote, makeRemote, tempDir } from './helpers/repos.js';

const USER = 'agent-bot';
const PASSWORD = 'tok-secret-0123456789';
const API_KEY = 'vault-api-key-0042';

const fixer: Playbook = {
  id: 'fixer',
  version: 1,
  description: 'Fix a bug',
  match: (t) => (t.kind === 'message' && t.text.startsWith('!fix') ? 'start' : 'no'),
  mode: 'auto',
  priority: 'normal',
  instructions: 'Fix it.',
  workspace: 'git',
  tools: ['test_push'],
  initialStage: 'fixing',
  stages: {
    fixing: { description: 'Fix it', next: ['done'] },
    done: { description: 'Done', next: [], terminal: 'done' },
  },
  communication: { ack: 'none', progress: 'none', maxWords: 50 },
};

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

const call = (name: string, args: Record<string, unknown>): ModelStep => ({
  toolCalls: [{ name, args }],
});

/** Every file under `dir` that contains `needle`, symlinks not followed. */
function filesContaining(dir: string, needle: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    if (readFileSync(path).includes(needle)) found.push(path);
  }
  return found;
}

describe('constraint: a workspace holds no secrets', () => {
  test('the environment, git config and files, also after a push', async () => {
    const dir = tempDir('constraint');
    dirs.push(dir);
    makeRemote(join(dir, 'srv'), { 'app.js': 'v1\n' });
    const server = await httpRemote(join(dir, 'srv'), USER, PASSWORD);
    try {
      const ws = gitWorkspace({
        root: join(dir, 'root'),
        repository: server.url('remote.git'),
        credentials: () => ({ username: USER, password: PASSWORD }),
      });
      // Pushing is a host tool, as `github_push_branch` is.
      const testPush: ToolDefinition<Record<string, never>> = {
        name: 'test_push',
        description: "Push the ticket's branch.",
        input: toolInput({ jsonSchema: { type: 'object' }, validate: () => ({ value: {} }) }),
        risk: 'draft',
        async invoke(_args, ctx) {
          const pushed = await ws.push(ctx.ticket, {
            repository: 'remote',
            sandbox: ctx.workspace?.sandbox as import('@fyllo-agent/core/spi').Sandbox,
            signal: ctx.signal,
          });
          return { text: `pushed ${pushed.commit}` };
        },
      };
      const steps: ModelStep[] = [
        call('workspace_exec', { command: 'env | sort' }),
        call('workspace_read_file', { path: '.git/config' }),
        call('workspace_exec', {
          command:
            'ls -la "$HOME"; cat "$HOME/.gitconfig" "$HOME/.git-credentials" 2>/dev/null; true',
        }),
        call('workspace_exec', {
          command:
            'echo v2 > app.js && git -c user.name=W -c user.email=w@example.com commit -qam change',
        }),
        call('test_push', {}),
        call('workspace_exec', { command: 'env | sort; cat .git/config' }),
        { text: 'Done.' },
      ];
      const model = scriptedModel(steps);
      const runtime = loopRuntime(model, { model: { provider: 'test', id: 'm' } });
      const cli = cliSource();
      const store = memoryStore();
      const fyllo = createFramework({
        store,
        runtime,
        sources: [cli],
        gate: allowlistGate({ cli: { humans: ['me'] } }),
        playbooks: [fixer],
        workspaces: [
          withSandbox(localSandbox({ root: join(dir, 'root', 'sandboxes') }), ws, { kind: 'git' }),
        ],
        tools: [testPush],
        secrets: { GIT_PASSWORD: PASSWORD, API_KEY },
      });
      await fyllo.start();
      await cli.say('!fix it');
      for (let i = 0; i < 100; i++) {
        await fyllo.settle();
        if (!runtime.busy()) break;
        await runtime.idle();
      }
      await fyllo.stop();

      const results = (model.requests.at(-1)?.messages ?? []).flatMap((m: ModelMessage) =>
        m.role === 'tool' ? [m.text] : [],
      );
      expect(results).toHaveLength(6);
      expect(results[0]).toMatch(/^Exit code 0 .*HOME=/s); // the commands ran
      expect(results[4]).toMatch(/^pushed [0-9a-f]{40}$/);
      for (const text of results) {
        expect(text).not.toContain(REDACTED);
        expect(text).not.toContain(PASSWORD);
        expect(text).not.toContain(API_KEY);
      }
      // Nothing under the workspace root holds the password: no checkout, home or
      // mirror config.
      expect(filesContaining(join(dir, 'root'), PASSWORD)).toEqual([]);
      expect(filesContaining(join(dir, 'root'), API_KEY)).toEqual([]);
      expect(server.requests.some((r) => r.user === USER)).toBe(true);
      // The ticket never ends here; destroy its checkout.
      const ticket = store.snapshot().tickets[0];
      if (ticket) await ws.release(ticketInfo(ticket), 'destroy');
    } finally {
      await server.close();
    }
  });
});
