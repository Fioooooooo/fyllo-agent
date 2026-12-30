import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CredentialBinding,
  CredentialRequest,
  Sandbox,
  SandboxExecResult,
} from '@fyllo-agent/core/spi';
import { TEST_TICKET, toolContext } from '@fyllo-agent/testing';
import { expect, onTestFinished, test, vi } from 'vitest';
import { deferred } from '../../testing/test/helpers/run-fixtures.js';
import { gitWorkspace } from '../src/index.js';
import { httpRemote, makeRemote, pushBranch } from './helpers/repos.js';
import { directory, local, tools } from './helpers/workspace.js';

const https = { type: 'https', username: 'alice', password: 'example-pass' } as const;
const ssh = { type: 'ssh', privateKeyPath: '/host/private' } as const;
const app = { url: 'https://example.com/app.git', credentials: https };
const lib = { url: 'git@example.com:lib.git', credentials: ssh };
const identityFile = "/sandbox/key's file";
const authorization = 'Basic placeholder-value';
const push = { action: 'push', to: { branch: 'next' } } as const;

function credentials(
  get: (request: CredentialRequest) => CredentialBinding,
  cleanup = async () => {},
): NonNullable<Sandbox['withCredentials']> {
  return async (request, _, use) => {
    const value = await use(get(request) as Parameters<typeof use>[0]);
    await cleanup();
    return { operation: { status: 'returned', value }, cleanup: { status: 'completed' } };
  };
}

function result(output = '', exitCode = 0): SandboxExecResult {
  return { output, exitCode, signal: null, durationMs: 1, totalChars: output.length };
}

test('a real HTTP remote sees credentials only for clone, fetch and push; they never reach the checkout', async () => {
  const root = directory();
  const remote = makeRemote(root, { a: 'a' });
  pushBranch(remote, 'next', { b: 'b' });
  const server = await httpRemote(root, https.username, https.password);
  onTestFinished(() => server.close());
  const url = server.url('remote.git');
  const ws = await local({ app: { url, credentials: https }, lib });
  const order: string[] = [];
  const remoteLimits: number[] = [];
  const requests: CredentialRequest[] = [];
  const basic = Buffer.from(`${https.username}:${https.password}`).toString('base64');
  ws.sandbox.withCredentials = credentials(
    (request) => {
      requests.push(request);
      order.push('prepare');
      return { type: 'https', authorization: `Basic ${basic}` };
    },
    async () => {
      order.push('cleanup');
    },
  );
  const run = ws.sandbox.exec;
  ws.sandbox.exec = async (argv, opts) => {
    if (opts.env) {
      order.push('remote');
      remoteLimits.push(opts.timeoutMs);
    }
    if (argv.includes('checkout') || argv.includes('switch')) order.push('local');
    return run(argv, opts);
  };
  await ws.prepare();
  expect(server.requests).toEqual([]);
  expect((await ws.git({ action: 'clone', repository: 'app' })).isError).toBeUndefined();
  expect(
    (await ws.git({ action: 'switch', repository: 'app', to: { branch: 'next' } })).isError,
  ).toBeUndefined();
  expect(
    (await ws.git({ action: 'fetch', repository: 'app', from: { branch: 'next' } })).isError,
  ).toBeUndefined();
  expect(
    (await ws.git({ ...push, repository: 'app', to: { branch: 'fix' } })).isError,
  ).toBeUndefined();
  await ws.exec({ cwd: 'app', command: 'git status; printf "%s" "$GIT_REQUEST_HEADER"' });
  expect(remoteLimits).toEqual(Array(4).fill(600_000));
  expect(order).toEqual([
    'prepare',
    'remote',
    'cleanup',
    'local',
    'prepare',
    'remote',
    'cleanup',
    'local',
    'prepare',
    'remote',
    'cleanup',
    'prepare',
    'remote',
    'cleanup',
  ]);
  expect(requests).toEqual(
    Array(4).fill({
      type: 'https',
      origin: new URL(url).origin,
      auth: { type: 'basic', username: https.username, password: https.password },
    }),
  );
  expect(server.requests.length).toBeGreaterThan(0);
  expect(server.requests.every((r) => r.user === 'alice')).toBe(true);
  expect(readFileSync(join(ws.repos, 'app/.git/config'), 'utf8')).not.toMatch(
    /extraheader|example-pass|alice/i,
  );
}, 15000);

test('Git diagnostics preserve ordinary usernames and keep credentials out of logs', async () => {
  const credentialsForApp = { ...https, username: 'git' };
  const ws = await local({ app: { ...app, credentials: credentialsForApp } });
  ws.sandbox.withCredentials = credentials(() => ({ type: 'https', authorization }));
  const run = ws.sandbox.exec;
  ws.sandbox.exec = (args, opts) =>
    args.includes('clone')
      ? Promise.resolve(result(`fatal: not a git repository: ${https.password}`, 128))
      : run(args, opts);
  const warn = vi.fn();
  const failure = await ws.git({ action: 'clone' }, { ...ws.ctx, log: { ...ws.ctx.log, warn } });
  expect(failure.text).toBe('Clone: Exit code 128.\nfatal: not a git repository: [REDACTED]');
  expect(warn).toHaveBeenCalledOnce();
  expect(JSON.stringify(warn.mock.calls)).toContain('Clone');
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/example-pass|placeholder-value|fatal/);
});

test('SSH binds one quoted identity; both host and sandbox paths are redacted on failure', async () => {
  const ws = await local({ app, lib });
  const requests: CredentialRequest[] = [];
  ws.sandbox.withCredentials = credentials((request) => {
    requests.push(request);
    return { type: 'ssh', identityFile };
  });
  const run = ws.sandbox.exec;
  let env: Record<string, string> | undefined;
  ws.sandbox.exec = async (argv, opts) => {
    if (!argv.includes('clone')) return run(argv, opts);
    env = opts.env;
    return result(`denied: ${identityFile} ${ssh.privateKeyPath} ${https.password}`, 128);
  };
  const failure = await ws.git({ action: 'clone', repository: 'lib' });
  expect(requests).toEqual([
    { type: 'ssh', auth: { type: 'privateKey', path: ssh.privateKeyPath } },
  ]);
  expect(env).toEqual({ GIT_SSH_COMMAND: "ssh -i '/sandbox/key'\\''s file'" });
  expect(failure.isError).toBe(true);
  expect(failure.text).toContain('denied');
  expect(failure.text).not.toMatch(/sandbox\/key|host\/private|example-pass/);
});

test('unavailable credentials fail before Git starts, leaving other repositories usable', async () => {
  const ws = await local({ app, lib: { url: makeRemote(directory(), { file: 'ok' }) } });
  const exec = vi.spyOn(ws.sandbox, 'exec');
  expect((await ws.git({ action: 'clone', repository: 'app' })).text).toContain('does not support');
  ws.sandbox.withCredentials = async () => ({
    operation: { status: 'notStarted', error: new Error(https.password) },
    cleanup: { status: 'completed' },
  });
  const failure = await ws.git({ action: 'clone', repository: 'app' });
  expect(failure.text).toContain('not started');
  expect(failure.text).not.toContain(https.password);
  expect(exec.mock.calls.some(([args]) => args.includes('clone'))).toBe(false);
  expect((await ws.git({ action: 'clone', repository: 'lib' })).isError).toBeUndefined();
});

function pushSandbox(remote: () => Promise<SandboxExecResult>) {
  const ws = gitWorkspace({ resolve: () => ({ repositories: { app } }) });
  const sandbox: Sandbox = {
    readFile: vi.fn(),
    writeFile: vi.fn(),
    async exec(args) {
      if (args.includes('rev-parse')) return result('true\n\n');
      if (args.includes('config')) return result(app.url);
      if (args.includes('push')) return remote();
      return result();
    },
  };
  const ctx = toolContext({ workspace: { id: TEST_TICKET.id, env: {}, describe: '', sandbox } });
  return { ws, sandbox, ctx, ...tools(ws, ctx) };
}

test('failure labels can contain both Git credentials and values redacted by the host', async () => {
  const { sandbox, git, ctx } = pushSandbox(async () => result('rejected', 1));
  sandbox.withCredentials = credentials(() => ({ type: 'https', authorization }));
  const warn = vi.fn();
  await git(
    { action: 'push', to: { branch: `fix/${https.password}/private-value` } },
    {
      ...ctx,
      redact: (text) => text.replaceAll('private-value', '[REDACTED]'),
      log: { ...ctx.log, warn },
    },
  );
  expect(warn).toHaveBeenCalledWith('Git operation failed', {
    action: 'push',
    step: 'Push HEAD to fix/[REDACTED]/[REDACTED]: Exit code 1.',
  });
});

test('preserve a confirmed push when cleanup fails, without returning backend diagnostics or bindings', async () => {
  const { sandbox, git } = pushSandbox(async () =>
    result(`*\tHEAD:refs/heads/next\t[new branch]\n${authorization} ${https.password}`),
  );
  const bind = credentials(() => ({ type: 'https', authorization }));
  sandbox.withCredentials = async (req, opts, use) => ({
    ...(await bind(req, opts, use)),
    cleanup: { status: 'failed', error: new Error('raw backend error') },
  });
  const failure = await git(push);
  expect(failure.isError).toBe(true);
  expect(failure.text).toMatch(/Push to next succeeded.*cleanup failed/);
  expect(failure.text).not.toMatch(/raw backend|placeholder-value|example-pass/);
});

test('push interruption or a lost reply reports an unknown outcome without retrying', async () => {
  const remote = vi.fn(async () => ({ ...result(), stopped: 'timeout' as const }));
  const { sandbox, git } = pushSandbox(remote);
  sandbox.withCredentials = credentials(() => ({ type: 'https', authorization }));
  expect((await git(push)).text).toMatch(/Timed out.*unknown/);
  expect(remote).toHaveBeenCalledTimes(1);
  sandbox.withCredentials = async () => ({
    operation: { status: 'threw', error: new Error(https.password) },
    cleanup: { status: 'completed' },
  });
  const failure = await git(push);
  expect(failure.text).toContain('outcome unknown');
  expect(failure.text).not.toContain(https.password);
});

test('only the same ticket waits through cleanup; cancellation removes a waiter, release drains the queue', async () => {
  const { ws, sandbox, ctx, git, exec } = pushSandbox(async () => result());
  const entered = deferred();
  const resume = deferred();
  sandbox.withCredentials = credentials(
    () => ({ type: 'https', authorization }),
    async () => {
      entered.resolve();
      await resume.promise;
    },
  );
  const inFlight = git(push);
  await entered.promise;
  const execute = vi.spyOn(sandbox, 'exec');
  const controller = new AbortController();
  const queued = exec({ command: 'cancelled' }, { ...ctx, signal: controller.signal });
  const waiting = exec({ command: 'after' });
  const prepare = ws.prepare(TEST_TICKET, { sandbox, signal: ctx.signal });
  const released = vi.fn();
  const release = ws.release(TEST_TICKET, 'keep').then(released);
  controller.abort();
  expect(await queued).toMatchObject({ isError: true, text: expect.stringContaining('Cancelled') });
  await exec({ command: 'other' }, { ...ctx, ticket: { ...TEST_TICKET, id: 'other' } });
  expect(execute.mock.calls.map(([a]) => a.at(-1))).toEqual(['other']);
  expect(released).not.toHaveBeenCalled();
  resume.resolve();
  await Promise.all([inFlight, waiting, prepare, release]);
  expect(execute.mock.calls.map(([a]) => a.at(-1))).toEqual(['other', 'after', 'repos']);
  expect(released).toHaveBeenCalledTimes(1);
});

test('cancelling after checkout cleans the temporary path with an independent signal', async () => {
  const ws = await local({ app: { url: makeRemote(directory(), { file: 'ok' }) } });
  const run = ws.sandbox.exec;
  const controller = new AbortController();
  ws.sandbox.exec = async (args, opts) => {
    const value = await run(args, opts);
    if (args.includes('checkout')) controller.abort();
    return value;
  };
  const failed = await ws.git({ action: 'clone' }, { ...ws.ctx, signal: controller.signal });
  expect(failed.text).toContain('Cancelled');
  expect(readdirSync(ws.repos)).toEqual([]);
  expect(readdirSync(join(ws.work, '.fyllo'))).toEqual([]);
});
