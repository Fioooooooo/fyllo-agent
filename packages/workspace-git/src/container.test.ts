// Containers. The `docker run` arguments are checked always; the rest runs against a real Docker
// daemon only when started on purpose:
//
//   FYLLO_DOCKER=1 [FYLLO_DOCKER_IMAGE=node:24-slim] pnpm vitest run packages/workspace-git
//
// The image needs sh and GNU grep (Debian-based images have both). It is pulled when missing.
// Pushing from a container needs git in the image; those tests run when one is named:
//
//   FYLLO_DOCKER=1 FYLLO_DOCKER_GIT_IMAGE=node:24 pnpm vitest run packages/workspace-git
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  PermanentError,
  type SecretResolver,
  shortNameFor as shortName,
  silentLogger,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from '@fyllo-agent/core';
import { workspaceContract } from '@fyllo-agent/testing/contract';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { makeRemote, sh, tempDir, ticket } from './__tests__/repos.js';
import { CONTAINER_HOME, CONTAINER_WORKDIR, containerName, runArgs } from './container.js';
import { type GitWorkspace, gitWorkspace } from './git-workspace.js';
import { GitPushError } from './push.js';

const LIVE = process.env.FYLLO_DOCKER === '1';
const IMAGE = process.env.FYLLO_DOCKER_IMAGE ?? 'node:24.22.3-slim';
const GIT_IMAGE = process.env.FYLLO_DOCKER_GIT_IMAGE;

describe('runArgs', () => {
  test('a locked-down, idle container with the checkout and home mounted', () => {
    const args = runArgs({
      name: 'fyllo-bugfix-x-abc123',
      workspace: 'git-bugfix-x-abc123',
      root: '/srv/ws',
      repo: '/srv/ws/tickets/bugfix-x-abc123/repo',
      home: '/srv/ws/tickets/bugfix-x-abc123/home',
      env: { NODE_ENV: 'test', HOME: '/root' },
      user: '1000:1000',
      options: { image: 'node:24-slim' },
      network: 'none',
    });
    expect(args).toEqual([
      'run',
      '--detach',
      '--name',
      'fyllo-bugfix-x-abc123',
      '--label',
      'fyllo.workspace=git-bugfix-x-abc123',
      '--label',
      'fyllo.root=/srv/ws',
      '--init',
      '--user',
      '1000:1000',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--cpus',
      '2',
      '--memory',
      '4g',
      '--pids-limit',
      '1024',
      '--network',
      'none',
      '--pull',
      'missing',
      '--mount',
      `type=bind,source=/srv/ws/tickets/bugfix-x-abc123/repo,target=${CONTAINER_WORKDIR}`,
      '--mount',
      `type=bind,source=/srv/ws/tickets/bugfix-x-abc123/home,target=${CONTAINER_HOME}`,
      '--workdir',
      CONTAINER_WORKDIR,
      '--env',
      'LANG=C.UTF-8',
      '--env',
      'TERM=dumb',
      '--env',
      'NODE_ENV=test',
      // The provider's own variables come last: an application's env can't move HOME.
      '--env',
      `HOME=${CONTAINER_HOME}`,
      '--env',
      'GIT_TERMINAL_PROMPT=0',
      '--env',
      'GIT_CONFIG_NOSYSTEM=1',
      '--entrypoint',
      'sh',
      'node:24-slim',
      '-c',
      'trap "exit 0" TERM INT; while :; do sleep 3600 & wait $!; done',
    ]);
  });

  test('limits and the network are configurable', () => {
    const args = runArgs({
      name: 'n',
      workspace: 'w',
      root: '/r',
      repo: '/r/repo',
      home: '/r/home',
      env: {},
      user: '1:1',
      options: { image: 'i', network: 'fyllo-egress', cpus: 0.5, memory: '1g', pidsLimit: 64 },
      network: 'fyllo-egress',
    });
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    expect([value('--network'), value('--cpus'), value('--memory'), value('--pids-limit')]).toEqual(
      ['fyllo-egress', '0.5', '1g', '64'],
    );
  });
});

const dockerJson = (...args: string[]) =>
  JSON.parse(execFileSync('docker', args, { encoding: 'utf8' })) as unknown;
const containerState = (name: string): string | undefined => {
  try {
    return execFileSync('docker', ['inspect', '--format', '{{.State.Status}}', name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
};

describe.skipIf(!LIVE)('containers (live: FYLLO_DOCKER=1)', () => {
  const FILES = {
    'src/app.js': 'export const greet = () => "helo";\n',
    'README.md': '# app\n',
  };

  workspaceContract('gitWorkspace in containers', async () => {
    const dir = tempDir('ccontract');
    const ws = gitWorkspace({
      root: join(dir, 'root'),
      repository: makeRemote(dir, FILES),
      isolation: { container: { image: IMAGE } },
    });
    return {
      provider: ws,
      cleanup: async () => {
        for (const k of ['a', 'b', 'never']) await ws.release(contractTicket(k), 'destroy');
        rmSync(dir, { recursive: true, force: true });
      },
    };
  });

  let dir: string;
  let ws: GitWorkspace;
  const t = ticket('ctr');
  let repo: string;
  const secrets: SecretResolver = {
    get: async (n) => {
      throw new Error(`no secret ${n}`);
    },
  };

  beforeAll(async () => {
    dir = tempDir('container');
    ws = gitWorkspace({
      root: join(dir, 'root'),
      repository: makeRemote(dir, FILES),
      isolation: { container: { image: IMAGE, memory: '512m', cpus: 1, pidsLimit: 256 } },
      env: { APP_MODE: 'test' },
    });
    repo = (await ws.prepare(t, new AbortController().signal)).cwd as string;
  }, 300_000);

  afterAll(async () => {
    await ws?.release(t, 'destroy');
    rmSync(dir, { recursive: true, force: true });
  });

  async function call(
    name: string,
    args: Record<string, unknown>,
    signal = new AbortController().signal,
  ): Promise<ToolResult> {
    const tool = ws.tools.find((x) => x.name === name) as ToolDefinition;
    const v = await tool.input['~standard'].validate(args);
    if (v.issues) throw new Error(JSON.stringify(v.issues));
    const handle = await ws.prepare(t, new AbortController().signal);
    const ctx: ToolContext = {
      ticket: t,
      workspace: handle,
      signal,
      log: silentLogger,
      secrets,
      sources: {
        read: async (resource: string) => ({ resource, error: 'not_found' as const, message: '' }),
      },
    };
    return tool.invoke(v.value, ctx);
  }

  test('the container: as the host user, no capabilities, limits, no network, mounts', () => {
    const [info] = dockerJson('inspect', containerName(t.shortName)) as {
      Config: { User: string; Labels: Record<string, string> };
      HostConfig: {
        CapDrop: string[];
        SecurityOpt: string[];
        NanoCpus: number;
        Memory: number;
        PidsLimit: number;
        NetworkMode: string;
        Privileged: boolean;
      };
      Mounts: { Source: string; Destination: string }[];
      State: { Running: boolean };
    }[];
    expect(info?.State.Running).toBe(true);
    expect(info?.Config.User).toBe(`${process.getuid?.()}:${process.getgid?.()}`);
    expect(info?.Config.Labels['fyllo.workspace']).toBe(`git-${t.shortName}`);
    expect(info?.HostConfig).toMatchObject({
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      NanoCpus: 1e9,
      Memory: 512 * 1024 * 1024,
      PidsLimit: 256,
      NetworkMode: 'none',
      Privileged: false,
    });
    expect(info?.Mounts.map((m) => [m.Source, m.Destination]).sort()).toEqual(
      [
        [repo, CONTAINER_WORKDIR],
        [join(dirname(repo), 'home'), CONTAINER_HOME],
      ].sort(),
    );
  });

  test('commands run in the container, in the checkout, as the host user', async () => {
    const r = await call('workspace_exec', {
      command: 'pwd; id -u; cat src/app.js; echo made > made.txt; echo $HOME $APP_MODE',
    });
    expect(r.text).toMatch(/^Exit code 0 after/);
    expect(r.text).toContain(`${CONTAINER_WORKDIR}\n${process.getuid?.()}\n`);
    expect(r.text).toContain(FILES['src/app.js']);
    expect(r.text).toContain(`${CONTAINER_HOME} test\n`);
    // Written through the mount, owned by the host user: the host can push and delete it.
    expect(readFileSync(join(repo, 'made.txt'), 'utf8')).toBe('made\n');
    expect(statSync(join(repo, 'made.txt')).uid).toBe(process.getuid?.());
  });

  test("the engine's environment doesn't reach the container", async () => {
    process.env.FYLLO_TEST_ENGINE_SECRET = 'engine-secret-value-456';
    try {
      const r = await call('workspace_exec', { command: 'env' });
      expect(r.text).not.toContain('engine-secret-value-456');
    } finally {
      delete process.env.FYLLO_TEST_ENGINE_SECRET;
    }
  });

  test('no network, no host files', async () => {
    const r = await call('workspace_exec', {
      command:
        'cat /proc/net/route | wc -l; ls /home; test -e /var/run/docker.sock && echo SOCKET || echo no-socket',
    });
    expect(r.text).toContain('no-socket');
    // Only the header line: no route anywhere.
    expect(r.text).toMatch(/\n1\n/);
  });

  test('search runs in the container', async () => {
    expect((await call('workspace_search', { pattern: 'hel+o' })).text).toBe(
      'src/app.js:1:export const greet = () => "helo";',
    );
    expect((await call('workspace_search', { pattern: 'nothing-like-this' })).text).toBe(
      'No matches.',
    );
    expect((await call('workspace_search', { pattern: 'a(' })).text).toMatch(/^Search failed/);
  });

  test('a background process keeps running between commands', async () => {
    await call('workspace_exec', { command: 'sleep 300 > /dev/null 2>&1 & echo $! > bg.pid' });
    const r = await call('workspace_exec', { command: 'kill -0 "$(cat bg.pid)" && echo alive' });
    expect(r.text).toContain('alive');
  });

  test('the time limit stops the command and its children inside the container', async () => {
    const started = Date.now();
    const r = await call('workspace_exec', {
      command: 'echo $$ > main.pid; sleep 400 & echo $! > child.pid; sleep 500',
      timeoutSeconds: 1,
    });
    expect(Date.now() - started).toBeLessThan(8000);
    expect(r.text).toMatch(/^Stopped at the time limit of 1 s\./);
    const check = await call('workspace_exec', {
      command:
        'sleep 1; for f in main child; do kill -0 "$(cat $f.pid)" 2>/dev/null && echo "$f alive" || echo "$f gone"; done',
    });
    expect(check.text).toContain('main gone\nchild gone\n');
  });

  test('an interrupted turn stops the command', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 500);
    const r = await call('workspace_exec', { command: 'sleep 30' }, ac.signal);
    expect(r.text).toMatch(/^Stopped: the turn was interrupted\./);
  });

  test('a container that stopped or vanished is brought back', async () => {
    const name = containerName(t.shortName);
    execFileSync('docker', ['stop', '--time', '1', name]);
    expect((await call('workspace_exec', { command: 'echo back' })).text).toContain('back');
    execFileSync('docker', ['rm', '--force', name]);
    // The next tool call's prepare (every launch prepares) or the exec itself recreates it.
    expect((await call('workspace_exec', { command: 'cat made.txt' })).text).toContain('made');
  });

  test('keep stops the container and keeps the files; prepare starts it again', async () => {
    const k = ticket('keep');
    const handle = await ws.prepare(k, new AbortController().signal);
    writeFileSync(join(handle.cwd as string, 'work.txt'), 'kept');
    await ws.release(k, 'keep');
    expect(containerState(containerName(k.shortName))).toBe('exited');
    expect(readFileSync(join(handle.cwd as string, 'work.txt'), 'utf8')).toBe('kept');
    await ws.prepare(k, new AbortController().signal);
    expect(containerState(containerName(k.shortName))).toBe('running');
    await ws.release(k, 'destroy');
    expect(containerState(containerName(k.shortName))).toBeUndefined();
    expect(existsSync(handle.cwd as string)).toBe(false);
  });

  test('a missing image is a permanent failure', async () => {
    const bad = gitWorkspace({
      root: join(dir, 'root-bad'),
      repository: makeRemote(tempDir('badimg'), FILES),
      isolation: { container: { image: 'fyllo-test/does-not-exist:never' } },
    });
    const b = ticket('badimage');
    await expect(bad.prepare(b, new AbortController().signal)).rejects.toBeInstanceOf(
      PermanentError,
    );
    await bad.release(b, 'destroy');
  }, 120_000);
});

describe.skipIf(!LIVE)('docker compose (live: FYLLO_DOCKER=1)', () => {
  const SERVER =
    "const fs=require('fs');require('http').createServer((q,s)=>s.end(fs.readFileSync('/greeting.txt','utf8').trim()+'|'+process.env.SECRET)).listen(8080)";
  // `${…}` here are compose variables, filled in by docker compose, not by JavaScript.
  const COMPOSE = [
    'services:',
    '  web:',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a compose variable
    '    image: ${IMAGE}',
    `    command: ["node", "-e", ${JSON.stringify(SERVER)}]`,
    '    environment:',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a compose variable
    '      SECRET: "${FYLLO_TEST_ENGINE_SECRET:-not-set}"',
    '    volumes:',
    '      - ./greeting.txt:/greeting.txt:ro',
    '',
  ].join('\n');
  const FETCH =
    'for i in $(seq 1 40); do node -e "fetch(\'http://web:8080\').then(r=>r.text()).then(t=>{console.log(t)})" 2>/dev/null && exit 0; sleep 0.5; done; echo unreachable';

  let dir: string;
  let ws: GitWorkspace;
  const t = ticket('compose');
  const project = containerName(t.shortName);
  const states = () =>
    execFileSync(
      'docker',
      [
        'ps',
        '-a',
        '--filter',
        `label=com.docker.compose.project=${project}`,
        '--format',
        '{{.State}}',
      ],
      { encoding: 'utf8' },
    )
      .trim()
      .split('\n')
      .filter((x) => x !== '');

  beforeAll(() => {
    dir = tempDir('compose-live');
    process.env.FYLLO_TEST_ENGINE_SECRET = 'engine-secret-789';
    ws = gitWorkspace({
      root: join(dir, 'root'),
      repository: makeRemote(dir, {
        'ops/compose.yml': COMPOSE,
        'ops/greeting.txt': 'hello from base\n',
        'src/app.js': 'x',
      }),
      isolation: {
        container: { image: IMAGE, compose: { repositoryFile: 'ops/compose.yml', env: { IMAGE } } },
      },
    });
  });

  afterAll(async () => {
    delete process.env.FYLLO_TEST_ENGINE_SECRET;
    await ws?.release(t, 'destroy');
    rmSync(dir, { recursive: true, force: true });
  });

  async function exec(command: string): Promise<string> {
    const handle = await ws.prepare(t, new AbortController().signal);
    const tool = ws.tools.find((x) => x.name === 'workspace_exec') as ToolDefinition;
    const ctx: ToolContext = {
      ticket: t,
      workspace: handle,
      signal: new AbortController().signal,
      log: silentLogger,
      secrets: { get: async () => '' },
      sources: {
        read: async (resource: string) => ({ resource, error: 'not_found' as const, message: '' }),
      },
    };
    return (await tool.invoke({ command, timeoutSeconds: 60 }, ctx)).text;
  }

  test('the services run next to the container, reachable by name, from the base commit', async () => {
    const handle = await ws.prepare(t, new AbortController().signal);
    expect(handle.describe).toContain('reachable by name: web.');
    expect(states()).toEqual(['running']);
    // The engine's secret isn't filled into the compose file.
    expect(await exec(FETCH)).toContain('hello from base|not-set');
    // The worker's change to the checkout doesn't reach the services.
    writeFileSync(join(handle.cwd as string, 'ops/greeting.txt'), 'changed by the worker\n');
    expect(await exec(FETCH)).toContain('hello from base|not-set');
  }, 300_000);

  test('the container is only on the project network, which is internal', () => {
    const networks = Object.keys(
      (dockerJson(
        'inspect',
        '--format',
        '{{json .NetworkSettings.Networks}}',
        project,
      ) as object) ?? {},
    );
    expect(networks).toEqual([`${project}_default`]);
    const [net] = dockerJson('network', 'inspect', `${project}_default`) as { Internal: boolean }[];
    expect(net?.Internal).toBe(true);
  });

  test('keep stops the services; prepare starts them again; destroy removes the project', async () => {
    await ws.release(t, 'keep');
    expect(states()).toEqual(['exited']);
    await ws.prepare(t, new AbortController().signal);
    expect(states()).toEqual(['running']);
    await ws.release(t, 'destroy');
    expect(states()).toEqual([]);
    expect(() =>
      execFileSync('docker', ['network', 'inspect', `${project}_default`], { stdio: 'ignore' }),
    ).toThrow();
  }, 300_000);

  test('a compose file that breaks the rules is refused before anything starts', async () => {
    const d = tempDir('compose-bad');
    const bad = gitWorkspace({
      root: join(d, 'root'),
      repository: makeRemote(d, {
        'compose.yml': `services:\n  x:\n    image: ${IMAGE}\n    privileged: true\n    ports: ["8080:8080"]\n`,
      }),
      isolation: { container: { image: IMAGE, compose: { repositoryFile: 'compose.yml' } } },
    });
    const b = ticket('badcompose');
    const failure = bad.prepare(b, new AbortController().signal);
    await expect(failure).rejects.toBeInstanceOf(PermanentError);
    await expect(failure).rejects.toThrow(/privileged[\s\S]*ports/);
    expect(containerState(containerName(b.shortName))).toBeUndefined();
    await bad.release(b, 'destroy');
    rmSync(d, { recursive: true, force: true });
  }, 120_000);
});

describe.skipIf(!LIVE || !GIT_IMAGE)(
  'pushing from a container (live: FYLLO_DOCKER=1, FYLLO_DOCKER_GIT_IMAGE)',
  () => {
    let dir: string;
    let remote: string;
    let ws: GitWorkspace;
    const tickets = [ticket('pushok'), ticket('gitdir'), ticket('alternates')];

    beforeAll(() => {
      dir = tempDir('cpush');
      remote = makeRemote(dir, { 'app.js': 'v1\n' });
      ws = gitWorkspace({
        root: join(dir, 'root'),
        repository: remote,
        isolation: { container: { image: GIT_IMAGE as string } },
      });
    });

    afterAll(async () => {
      for (const k of tickets) await ws?.release(k, 'destroy');
      rmSync(dir, { recursive: true, force: true });
    });

    /** Runs a command in the ticket's container, as the worker's commands run. */
    const inContainer = (shortName: string, command: string) =>
      execFileSync('docker', ['exec', containerName(shortName), 'sh', '-c', command], {
        encoding: 'utf8',
      });
    const branches = () => sh('git', ['for-each-ref', '--format=%(refname)'], remote).trim();

    test('a commit made in the container is pushed', async () => {
      const t = tickets[0] as (typeof tickets)[number];
      await ws.prepare(t, new AbortController().signal);
      inContainer(t.shortName, 'echo v2 > app.js && git commit --quiet -am v2');
      const result = await ws.push(t, { signal: new AbortController().signal });
      expect(result).toMatchObject({ created: true, branch: `fyllo/${t.shortName}` });
      expect(sh('git', ['show', `fyllo/${t.shortName}:app.js`], remote)).toBe('v2\n');
    }, 300_000);

    // A host-side fetch from the checkout followed both redirects (design 02, v0.26). Made in
    // the container, the bundle can reach only what the container sees.
    function secretRepo(branch: string): { path: string; commit: string } {
      const path = join(dir, `secret-${branch.replace(/\W/g, '-')}`);
      sh('git', ['init', '--quiet', '-b', branch, path]);
      writeFileSync(join(path, 'secret.txt'), 'private\n');
      sh('git', ['add', '-A'], path);
      sh('git', ['commit', '--quiet', '-m', 'private'], path);
      return { path, commit: sh('git', ['rev-parse', 'HEAD'], path).trim() };
    }

    test("a .git file pointing at another repository on the host doesn't get it pushed", async () => {
      const t = tickets[1] as (typeof tickets)[number];
      const repo = (await ws.prepare(t, new AbortController().signal)).cwd as string;
      const secret = secretRepo(`fyllo/${t.shortName}`);
      rmSync(join(repo, '.git'), { recursive: true, force: true });
      writeFileSync(join(repo, '.git'), `gitdir: ${secret.path}/.git\n`);
      const error = await ws.push(t, { signal: new AbortController().signal }).catch((e) => e);
      expect(error).toBeInstanceOf(GitPushError);
      expect(error.code).toBe('bundle');
      expect(branches()).not.toContain(t.shortName);
    }, 300_000);

    test("alternates pointing at another repository on the host don't get it pushed", async () => {
      const t = tickets[2] as (typeof tickets)[number];
      const repo = (await ws.prepare(t, new AbortController().signal)).cwd as string;
      const secret = secretRepo('main');
      writeFileSync(join(repo, '.git/objects/info/alternates'), `${secret.path}/.git/objects\n`);
      writeFileSync(join(repo, `.git/refs/heads/fyllo/${t.shortName}`), `${secret.commit}\n`);
      const error = await ws.push(t, { signal: new AbortController().signal }).catch((e) => e);
      expect(error).toBeInstanceOf(GitPushError);
      expect(branches()).not.toContain(t.shortName);
      expect(() => sh('git', ['cat-file', '-e', secret.commit], remote)).toThrow();
    }, 300_000);
  },
);

/** The contract suite's tickets, to remove their containers afterwards. */
function contractTicket(key: string) {
  const id = `01CONTRACT${key.toUpperCase().padStart(6, '0')}`;
  const title = `Contract ticket ${key}`;
  return { ...ticket(key), id, title, shortName: shortName('contract', title, id) };
}
