import { execFile } from 'node:child_process';
import { PermanentError } from '@fyllo-agent/core';
import type { ComposeOptions } from './compose.js';

/** A container per ticket for its commands (`isolation: { container }`). */
export interface ContainerOptions {
  /**
   * The image: the tools to build and test the repository, `sh`, `git` (for the worker's
   * commits) and GNU `grep` (for `workspace_search`). Its entrypoint is replaced; it runs as
   * the engine's user, not as root.
   */
  image: string;
  /**
   * The Docker network. Default `'none'`: no network at all. Installing dependencies needs
   * one; give it a network that reaches the package registries and nothing you'd mind the
   * model reaching (never production).
   */
  network?: string;
  /** CPUs. Default 2. */
  cpus?: number;
  /** Memory limit, as `docker run --memory` takes it. Default `'4g'`. */
  memory?: string;
  /** Most processes at once. Default 1024. */
  pidsLimit?: number;
  /** The docker CLI. Default `'docker'`, on `PATH`; it uses `DOCKER_HOST` or the current context. */
  docker?: string;
  /**
   * Services next to the container (a database, a cache): a docker compose project per ticket,
   * on an internal network the container joins. With a `network` chosen as well, the container
   * is on both; the services only on theirs.
   */
  compose?: ComposeOptions;
}

/** Where the checkout and the home are inside the container. */
export const CONTAINER_WORKDIR = '/workspace';
export const CONTAINER_HOME = '/home/fyllo';

/** Labels that mark a container as a ticket's workspace. */
const LABEL_WORKSPACE = 'fyllo.workspace';
const LABEL_ROOT = 'fyllo.root';

export interface ContainerSpec {
  name: string;
  /** The handle's id, written as a label. */
  workspace: string;
  /** The provider's root, written as a label: two roots never share a container. */
  root: string;
  repo: string;
  home: string;
  env: Record<string, string>;
  user: string;
  options: ContainerOptions;
  /** The network it starts on: `options.network`, or the compose project's. */
  network: string;
  /** With compose and a chosen `options.network`: connected to it as well. */
  extraNetwork?: string;
}

/** The container's name for a ticket: `fyllo-<short name>`. */
export function containerName(shortName: string): string {
  return `fyllo-${shortName}`;
}

/**
 * `docker run` arguments for a ticket's container: detached, as the host user (so the host
 * can read, push and delete what it writes), every capability dropped, no privilege
 * escalation, limits on CPU, memory and processes, the chosen network, the checkout and the
 * home mounted, and an idle shell as its main process, so commands run with `docker exec`.
 */
export function runArgs(spec: ContainerSpec): string[] {
  const o = spec.options;
  const env = {
    ...spec.env,
    HOME: CONTAINER_HOME,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  return [
    'run',
    '--detach',
    '--name',
    spec.name,
    '--label',
    `${LABEL_WORKSPACE}=${spec.workspace}`,
    '--label',
    `${LABEL_ROOT}=${spec.root}`,
    '--init',
    '--user',
    spec.user,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--cpus',
    String(o.cpus ?? 2),
    '--memory',
    o.memory ?? '4g',
    '--pids-limit',
    String(o.pidsLimit ?? 1024),
    '--network',
    spec.network,
    '--pull',
    'missing',
    '--mount',
    `type=bind,source=${spec.repo},target=${CONTAINER_WORKDIR}`,
    '--mount',
    `type=bind,source=${spec.home},target=${CONTAINER_HOME}`,
    '--workdir',
    CONTAINER_WORKDIR,
    ...Object.entries({ LANG: 'C.UTF-8', TERM: 'dumb', ...env }).flatMap(([k, v]) => [
      '--env',
      `${k}=${v}`,
    ]),
    '--entrypoint',
    'sh',
    o.image,
    '-c',
    'trap "exit 0" TERM INT; while :; do sleep 3600 & wait $!; done',
  ];
}

export class DockerError extends Error {
  readonly stderr: string;

  constructor(message: string, stderr: string) {
    super(message);
    this.stderr = stderr;
  }
}

/** Runs the docker CLI on the host, with the host's environment (`DOCKER_HOST`, the context). */
export function docker(cli: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cli,
      args,
      { env: process.env, signal, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        const detail = stderr.trim() || error.message;
        reject(new DockerError(`docker ${args[0]} failed: ${detail}`, stderr));
      },
    );
  });
}

const NO_SUCH = /no such (container|object)/i;
/** Failures retrying won't fix: the image doesn't exist, the arguments are wrong. */
const PERMANENT =
  /pull access denied|manifest unknown|not found: manifest|invalid reference format|repository does not exist|unknown flag|invalid argument/i;

/**
 * Makes the ticket's container run: starts it when it is stopped (after `keep`, a reboot),
 * creates it when it is missing. Refuses a container of that name that another provider root
 * made.
 */
export async function ensureContainer(spec: ContainerSpec, signal?: AbortSignal): Promise<void> {
  const cli = spec.options.docker ?? 'docker';
  let state: string | undefined;
  try {
    state = (
      await docker(
        cli,
        [
          'inspect',
          '--type',
          'container',
          '--format',
          `{{.State.Running}} {{index .Config.Labels "${LABEL_ROOT}"}}`,
          spec.name,
        ],
        signal,
      )
    ).trim();
  } catch (e) {
    if (!(e instanceof DockerError && NO_SUCH.test(e.stderr))) throw e;
  }
  if (state !== undefined) {
    const [running, root] = state.split(' ');
    if (root !== spec.root) {
      throw new PermanentError(
        `gitWorkspace: a container named ${spec.name} exists that this workspace root didn't make (label ${LABEL_ROOT}=${root ?? ''})`,
      );
    }
    if (running !== 'true') await docker(cli, ['start', spec.name], signal);
    return;
  }
  try {
    await docker(cli, runArgs(spec), signal);
    if (spec.extraNetwork) {
      // Half-made (without its second network) it would be taken as ready next time.
      await docker(cli, ['network', 'connect', spec.extraNetwork, spec.name], signal).catch(
        async (e) => {
          await removeContainer(cli, spec.name);
          throw e;
        },
      );
    }
  } catch (e) {
    if (e instanceof DockerError && PERMANENT.test(e.stderr)) {
      throw new PermanentError(`gitWorkspace: ${e.message}`);
    }
    throw e;
  }
}

/** Stops the container and what runs in it; keeps it for a later `start`. */
export async function stopContainer(cli: string, name: string): Promise<void> {
  try {
    await docker(cli, ['stop', '--time', '5', name]);
  } catch (e) {
    if (!(e instanceof DockerError && NO_SUCH.test(e.stderr))) throw e;
  }
}

/** Removes the container, running or not. */
export async function removeContainer(cli: string, name: string): Promise<void> {
  try {
    await docker(cli, ['rm', '--force', name]);
  } catch (e) {
    if (!(e instanceof DockerError && NO_SUCH.test(e.stderr))) throw e;
  }
}
