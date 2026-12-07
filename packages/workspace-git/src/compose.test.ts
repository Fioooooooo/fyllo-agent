import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PermanentError } from '@fyllo-agent/core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeRemote, sh, tempDir } from './__tests__/repos.js';
import { type ComposeConfig, checkComposeConfig, composeEnv, composeSource } from './compose.js';
import { gitWorkspace } from './git-workspace.js';

let dir: string;
beforeEach(() => {
  dir = tempDir('compose');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('checkComposeConfig', () => {
  const project = () => {
    const p = join(dir, 'project');
    mkdirSync(join(p, 'db'), { recursive: true });
    writeFileSync(join(p, 'db/init.sql'), 'select 1;');
    mkdirSync(join(dir, 'elsewhere'));
    return p;
  };

  test('a database from an image, with an init script and a named volume, passes', async () => {
    const p = project();
    const config: ComposeConfig = {
      services: {
        db: {
          volumes: [
            { type: 'bind', source: join(p, 'db/init.sql') },
            { type: 'volume', source: 'data' },
            { type: 'tmpfs' },
          ],
          networks: { default: null },
        } as never,
      },
      networks: { default: { name: 'fyllo-x_default', internal: true } },
      volumes: { data: { name: 'fyllo-x_data' } },
    };
    expect(await checkComposeConfig(config, p)).toEqual([]);
  });

  test('refuses what reaches the host, the outside or other projects', async () => {
    const p = project();
    symlinkSync(join(dir, 'elsewhere'), join(p, 'link'));
    const config = {
      services: {
        app: {
          build: { context: p },
          privileged: true,
          network_mode: 'host',
          pid: 'host',
          cap_add: ['SYS_ADMIN'],
          devices: [{ source: '/dev/kvm' }],
          security_opt: ['seccomp=unconfined'],
          ports: [{ target: 80, published: '8080' }],
          container_name: 'fixed',
          networks: { default: null, corp: null },
          volumes: [
            { type: 'bind', source: '/var/run/docker.sock' },
            { type: 'bind', source: join(p, 'link') },
            { type: 'bind', source: join(p, 'db') },
          ],
          volumes_from: ['container:other'],
        },
      },
      networks: { default: {}, corp: { external: true } },
      volumes: { shared: { external: true } },
      secrets: {
        token: { environment: 'GITHUB_TOKEN' },
        key: { file: '/etc/ssh/ssh_host_rsa_key' },
      },
    } as ComposeConfig;
    expect(await checkComposeConfig(config, p)).toEqual([
      'service app: build: use an image; run the code under test in the workspace',
      'service app: privileged',
      'service app: network_mode: host',
      'service app: pid: host',
      'service app: cap_add: SYS_ADMIN',
      'service app: devices',
      'service app: security_opt: seccomp=unconfined',
      'service app: ports: services are reached by name on the project network, not through the host',
      'service app: container_name: names come from the project',
      "service app: network corp: only the project's default network",
      'service app: volumes_from another container',
      "service app: bind mount /var/run/docker.sock: only from the compose file's directory",
      `service app: bind mount ${join(p, 'link')}: only from the compose file's directory`,
      "network corp: only the project's default network",
      'volume shared: external',
      'secrets token: from the environment',
      "secrets key: file /etc/ssh/ssh_host_rsa_key outside the compose file's directory",
    ]);
  });
});

test("composeEnv: how to reach Docker and the compose env, never the engine's secrets", () => {
  process.env.FYLLO_TEST_ENGINE_SECRET = 'engine-secret';
  process.env.DOCKER_HOST = 'unix:///run/user/1000/docker.sock';
  try {
    const env = composeEnv({ GREETING: 'hi' });
    expect(env.GREETING).toBe('hi');
    expect(env.DOCKER_HOST).toBe('unix:///run/user/1000/docker.sock');
    expect(env.PATH).toBe(process.env.PATH);
    expect(Object.values(env)).not.toContain('engine-secret');
    expect(
      Object.keys(env).every((k) => k === 'GREETING' || /^(PATH|HOME|DOCKER_|XDG_)/.test(k)),
    ).toBe(true);
  } finally {
    delete process.env.FYLLO_TEST_ENGINE_SECRET;
    delete process.env.DOCKER_HOST;
  }
});

describe('composeSource', () => {
  test("a repository's compose directory, as it was at the commit; not the checkout's", async () => {
    const remote = makeRemote(dir, {
      'ops/test/compose.yml': 'services: {}\n',
      'ops/test/db/init.sql': 'select 1;',
      'src/app.js': 'x',
    });
    const mirror = join(dir, 'mirror.git');
    sh('git', ['clone', '--bare', '--quiet', remote, mirror]);
    const commit = sh('git', ['rev-parse', 'HEAD'], mirror).trim();
    const ticketDir = join(dir, 'ticket');
    mkdirSync(ticketDir);

    const source = await composeSource(
      { repositoryFile: './ops/test/compose.yml' },
      ticketDir,
      mirror,
      commit,
    );
    expect(source.file).toBe(join(ticketDir, 'compose/project/ops/test/compose.yml'));
    expect(source.directory).toBe(join(ticketDir, 'compose/project/ops/test'));
    expect(readFileSync(join(source.directory, 'db/init.sql'), 'utf8')).toBe('select 1;');
    expect(readFileSync(source.override, 'utf8')).toBe(
      'networks:\n  default:\n    internal: true\n',
    );
    // Only the compose file's directory, nothing else of the repository.
    expect(() => readFileSync(join(ticketDir, 'compose/project/src/app.js'))).toThrow();
    // Idempotent: a second call keeps what is there.
    writeFileSync(join(source.directory, 'marker'), 'kept');
    await composeSource({ repositoryFile: 'ops/test/compose.yml' }, ticketDir, mirror, commit);
    expect(readFileSync(join(source.directory, 'marker'), 'utf8')).toBe('kept');
  });

  test('a compose file the commit lacks is a permanent failure', async () => {
    const remote = makeRemote(dir, { 'a.txt': 'a' });
    const mirror = join(dir, 'mirror.git');
    sh('git', ['clone', '--bare', '--quiet', remote, mirror]);
    const commit = sh('git', ['rev-parse', 'HEAD'], mirror).trim();
    const failure = composeSource(
      { repositoryFile: 'compose.yml' },
      join(dir, 't'),
      mirror,
      commit,
    );
    await expect(failure).rejects.toBeInstanceOf(PermanentError);
    await expect(failure).rejects.toThrow(/no compose file 'compose.yml'/);
  });

  test('a host file is used where it is', async () => {
    const s = await composeSource({ file: '/etc/my-app/compose.yml' }, join(dir, 't'), '', '');
    expect(s).toMatchObject({ file: '/etc/my-app/compose.yml', directory: '/etc/my-app' });
  });
});

test('compose options: a host file by absolute path, or a file inside the repository', () => {
  const make = (compose: unknown) => () =>
    gitWorkspace({
      root: '/x',
      repository: '/y',
      isolation: { container: { image: 'i', compose: compose as never } },
    });
  expect(make({ file: '/etc/app/compose.yml' })).not.toThrow();
  expect(make({ repositoryFile: 'ops/compose.yml' })).not.toThrow();
  for (const bad of [
    { file: 'relative.yml' },
    { repositoryFile: '../x.yml' },
    { repositoryFile: '/abs.yml' },
    {},
    { file: '/a', repositoryFile: 'b' },
  ]) {
    expect(make(bad), JSON.stringify(bad)).toThrow(/compose takes \{ file \}/);
  }
});
