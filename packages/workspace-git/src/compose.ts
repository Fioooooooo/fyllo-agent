import { execFile, spawn } from 'node:child_process';
import { mkdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { PermanentError } from '@fyllo-agent/core';
import { DockerError } from './container.js';
import { git } from './git.js';
import { confine } from './input.js';

/**
 * A docker compose project per ticket: services the worker's commands use (a database, a
 * cache), next to the ticket's container. The compose file is the application's or the
 * reviewed repository's, never the checkout's: the worker could edit that one.
 */
export type ComposeOptions = (
  | {
      /** A compose file on the host, from the application's configuration. */
      file: string;
    }
  | {
      /**
       * A compose file in the repository, e.g. `docker-compose.test.yml`, read at the commit
       * the ticket's work started from (reviewed code, like a CI configuration). Its directory
       * at that commit is copied aside, so relative paths in it work.
       */
      repositoryFile: string;
    }
) & {
  /**
   * Variables for `${…}` in the compose file. Compose runs with a clean environment, never
   * the engine's, so nothing else is filled in. Not secrets: they reach the services.
   */
  env?: Record<string, string>;
  /** How long `up` waits for the services to run (and be healthy, if they say how). Default 120. */
  waitSeconds?: number;
};

/** The project's network, which the ticket's container joins. */
export function projectNetwork(project: string): string {
  return `${project}_default`;
}

/** Compose's own variables from the host's environment: where Docker is, nothing else. */
const DOCKER_VARS = [
  'PATH',
  'HOME',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
  'XDG_RUNTIME_DIR',
];

/**
 * The environment `docker compose` runs with: how to reach Docker, and the compose `env`.
 * Compose fills `${…}` from its environment, so the engine's (which holds secrets) must not be it.
 */
export function composeEnv(env: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of DOCKER_VARS) {
    const v = process.env[k];
    if (v !== undefined) out[k] = v;
  }
  return { ...env, ...out };
}

/** Where a ticket's compose project comes from, once resolved. */
export interface ComposeProject {
  /** `fyllo-<short name>`. */
  name: string;
  /** The compose file. */
  file: string;
  /** Where relative paths in it resolve. */
  directory: string;
  /** Our override: the project network is internal. */
  override: string;
  env: Record<string, string>;
  waitSeconds: number;
  docker: string;
}

/** An override that makes the project's network internal: services reach each other, nothing else. */
const OVERRIDE = 'networks:\n  default:\n    internal: true\n';

/**
 * Prepares what `docker compose` reads for a ticket, under `dir` (the ticket's directory, never
 * mounted into a container): our override, and for a `repositoryFile` its directory at
 * `commit`, extracted from the mirror. Idempotent; built aside and renamed.
 */
export async function composeSource(
  options: ComposeOptions,
  dir: string,
  mirror: string,
  commit: string,
): Promise<{ file: string; directory: string; override: string }> {
  const base = join(dir, 'compose');
  const override = join(base, 'override.yml');
  if ('file' in options) {
    await mkdir(base, { recursive: true });
    await writeFile(override, OVERRIDE);
    return { file: options.file, directory: dirname(options.file), override };
  }
  const path = confine(options.repositoryFile) as string; // checked by gitWorkspace
  const sub = dirname(path);
  const project = join(base, 'project');
  const result = { file: join(project, path), directory: join(project, sub), override };
  if (await exists(result.file)) return result;

  const tmp = `${project}.tmp`;
  await rm(tmp, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });
  const kind = (
    await git(['cat-file', '-t', `${commit}:${path}`], { cwd: mirror }).catch(() => '')
  ).trim();
  if (kind !== 'blob') {
    throw new PermanentError(
      `gitWorkspace: the repository has no compose file '${path}' at ${commit.slice(0, 7)}`,
    );
  }
  await extract(mirror, commit, sub, tmp);
  await rm(project, { recursive: true, force: true });
  await rename(tmp, project);
  await writeFile(override, OVERRIDE);
  return result;
}

/** `git archive <commit> -- <sub> | tar -x -C <dest>`. */
function extract(mirror: string, commit: string, sub: string, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const archive = spawn('git', ['archive', '--format=tar', commit, '--', sub], {
      cwd: mirror,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const tar = spawn('tar', ['-x', '-C', dest], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    archive.stderr.on('data', (c) => {
      err += c;
    });
    tar.stderr.on('data', (c) => {
      err += c;
    });
    archive.stdout.pipe(tar.stdin);
    archive.on('error', reject);
    tar.on('error', reject);
    tar.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`extracting the compose directory failed: ${err.trim()}`));
    });
  });
}

function compose(p: ComposeProject, args: string[], signal?: AbortSignal): Promise<string> {
  const files = ['-f', p.file, '-f', p.override, '--project-directory', p.directory];
  return new Promise((resolve, reject) => {
    execFile(
      p.docker,
      ['compose', '-p', p.name, ...files, ...args],
      { env: composeEnv(p.env), signal, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        reject(
          new DockerError(
            `docker compose ${args[0]} failed: ${stderr.trim() || error.message}`,
            stderr,
          ),
        );
      },
    );
  });
}

/**
 * Checks the project and starts it: `config` (the file as compose will run it, with our
 * override), the rules below, then `up --detach --wait`. A file that breaks a rule is a
 * permanent failure. Returns the service names.
 */
export async function composeUp(p: ComposeProject, signal?: AbortSignal): Promise<string[]> {
  let config: ComposeConfig;
  try {
    config = JSON.parse(await compose(p, ['config', '--format', 'json'], signal)) as ComposeConfig;
  } catch (e) {
    if (e instanceof DockerError) throw new PermanentError(`gitWorkspace: ${e.message}`);
    throw e;
  }
  const problems = await checkComposeConfig(config, p.directory);
  if (problems.length > 0) {
    throw new PermanentError(
      `gitWorkspace: the compose file ${p.file} is refused:\n- ${problems.join('\n- ')}`,
    );
  }
  await compose(p, ['up', '--detach', '--wait', '--wait-timeout', String(p.waitSeconds)], signal);
  return Object.keys(config.services ?? {}).sort();
}

/** Stops the project's services; keeps them for a later `up`. */
export async function composeStop(p: ComposeProject): Promise<void> {
  await compose(p, ['stop']);
}

/** Removes the project: its containers, network and volumes. */
export async function composeDown(p: ComposeProject): Promise<void> {
  await compose(p, ['down', '--volumes', '--remove-orphans', '--timeout', '5']);
}

/** The parts of `docker compose config --format json` the rules look at. */
export interface ComposeConfig {
  services?: Record<string, ComposeService>;
  networks?: Record<string, { external?: unknown; name?: string; internal?: boolean } | null>;
  volumes?: Record<string, { external?: unknown; name?: string } | null>;
  secrets?: Record<string, { file?: string; environment?: string; external?: unknown } | null>;
  configs?: Record<string, { file?: string; environment?: string; external?: unknown } | null>;
}

interface ComposeService {
  build?: unknown;
  privileged?: boolean;
  network_mode?: string;
  networks?: Record<string, unknown> | null;
  pid?: string;
  ipc?: string;
  uts?: string;
  userns_mode?: string;
  cgroup?: string;
  cap_add?: string[];
  devices?: unknown[];
  security_opt?: string[];
  ports?: unknown[];
  container_name?: string;
  volumes?: { type?: string; source?: string }[];
  volumes_from?: string[];
}

/**
 * What a ticket's compose project may not do, checked on the normalized config. Its services
 * run next to the worker's container and must stay as contained as it: nothing of the host
 * (privileged, host namespaces, added capabilities, devices, bind mounts from outside the
 * project's directory), nothing visible from outside (published ports, fixed container names),
 * nothing shared with other projects (external networks and volumes), and only the default
 * network, which our override makes internal. Images only: building would run the repository's
 * Dockerfiles on the Docker daemon.
 */
export async function checkComposeConfig(
  config: ComposeConfig,
  directory: string,
): Promise<string[]> {
  const problems: string[] = [];
  const realDir = await realpath(directory).catch(() => directory);
  const inside = async (source: string) => {
    const real = await realpath(source).catch(() => undefined);
    return real !== undefined && (real === realDir || real.startsWith(realDir + sep));
  };

  for (const [name, s] of Object.entries(config.services ?? {})) {
    const no = (what: string) => problems.push(`service ${name}: ${what}`);
    if (s.build !== undefined) no('build: use an image; run the code under test in the workspace');
    if (s.privileged) no('privileged');
    if (s.network_mode !== undefined) no(`network_mode: ${s.network_mode}`);
    for (const ns of ['pid', 'ipc', 'uts', 'userns_mode', 'cgroup'] as const) {
      if (s[ns] !== undefined) no(`${ns}: ${s[ns]}`);
    }
    if (s.cap_add?.length) no(`cap_add: ${s.cap_add.join(', ')}`);
    if (s.devices?.length) no('devices');
    for (const opt of s.security_opt ?? []) {
      if (/unconfined|disable/i.test(opt)) no(`security_opt: ${opt}`);
    }
    if (s.ports?.length)
      no('ports: services are reached by name on the project network, not through the host');
    if (s.container_name !== undefined) no('container_name: names come from the project');
    for (const n of Object.keys(s.networks ?? {})) {
      if (n !== 'default') no(`network ${n}: only the project's default network`);
    }
    if (s.volumes_from?.some((v) => v.startsWith('container:')))
      no('volumes_from another container');
    for (const v of s.volumes ?? []) {
      if (v.type === 'bind' && !(v.source && (await inside(v.source)))) {
        no(`bind mount ${v.source}: only from the compose file's directory`);
      }
      if (v.type === 'npipe') no('npipe mount');
    }
  }
  for (const [name, n] of Object.entries(config.networks ?? {})) {
    if (name !== 'default') problems.push(`network ${name}: only the project's default network`);
    else if (n?.external) problems.push('network default: external');
  }
  for (const [name, v] of Object.entries(config.volumes ?? {})) {
    if (v?.external) problems.push(`volume ${name}: external`);
  }
  for (const kind of ['secrets', 'configs'] as const) {
    for (const [name, x] of Object.entries(config[kind] ?? {})) {
      if (x?.external) problems.push(`${kind} ${name}: external`);
      if (x?.environment !== undefined) problems.push(`${kind} ${name}: from the environment`);
      if (x?.file !== undefined && !(await inside(x.file))) {
        problems.push(`${kind} ${name}: file ${x.file} outside the compose file's directory`);
      }
    }
  }
  return problems;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
