// The part of the E2B SDK's `Sandbox` that the backend uses, on the host: a sandbox is a
// temporary directory. Commands really run, so the shell scripts are tested too.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  CommandExitError,
  type CommandStartOpts,
  FileNotFoundError,
  type SandboxNetworkInfo,
  SandboxNotFoundError,
  type SandboxOpts,
} from 'e2b';

type Options = Pick<SandboxOpts, 'apiKey' | 'domain' | 'metadata' | 'timeoutMs' | 'lifecycle'>;

/** The host's programs, then `bin/setsid` for a host without `setsid`, such as macOS. */
const PATH = `${process.env.PATH}:${join(import.meta.dirname, 'bin')}`;

export const sandboxes = new Map<string, FakeSandbox>();

/** What `list` answers while the list is frozen, as a real cloud's list lags. */
let frozen: FakeSandbox[] | undefined;
export function freezeList() {
  frozen = [...sandboxes.values()];
}

export function removeSandboxes() {
  frozen = undefined;
  for (const id of sandboxes.keys()) FakeSandbox.kill(id);
}

function existing(id: string) {
  const sandbox = sandboxes.get(id);
  if (!sandbox) throw new SandboxNotFoundError(id);
  return sandbox;
}

export class FakeSandbox {
  readonly sandboxId = randomUUID();
  readonly home = mkdtempSync(join(tmpdir(), 'fyllo-e2b-'));
  state: 'running' | 'paused' = 'running';
  /** The time limit of the last `create` or `connect`. */
  timeoutMs: number | undefined;
  readonly template: string;
  readonly options: Options;
  network: SandboxNetworkInfo & { allowInternetAccess?: boolean } = {};

  constructor(template: string, options: Options) {
    this.template = template;
    this.options = options;
    this.timeoutMs = options.timeoutMs;
  }

  static list({ query }: { query: { metadata: Record<string, string> } }) {
    return {
      nextItems: async () =>
        (frozen ?? [...sandboxes.values()]).filter((s) =>
          Object.entries(query.metadata).every(([k, v]) => s.options.metadata?.[k] === v),
        ),
    };
  }
  static async create(template: string, options: Options) {
    const sandbox = new FakeSandbox(template, options);
    sandboxes.set(sandbox.sandboxId, sandbox);
    return sandbox;
  }
  static async connect(id: string, options: Options) {
    return existing(id).connect(options);
  }
  static async pause(id: string) {
    existing(id).state = 'paused';
  }
  static async kill(id: string) {
    rmSync(existing(id).home, { recursive: true });
    sandboxes.delete(id);
  }

  async connect({ timeoutMs }: Options) {
    this.state = 'running';
    this.timeoutMs = timeoutMs;
    return this;
  }

  async getInfo() {
    if (Object.keys(this.network).length === 0) return {};
    const { allowInternetAccess, ...network } = this.network;
    return { allowInternetAccess, network: structuredClone(network) };
  }

  async updateNetwork(network: FakeSandbox['network'], { signal }: { signal: AbortSignal }) {
    signal.throwIfAborted();
    if (this.state === 'paused') throw new Error('The sandbox is paused');
    this.network = network;
  }

  private path(path: string) {
    if (this.state === 'paused') throw new Error('The sandbox is paused');
    return join(this.home, path);
  }

  readonly files = {
    makeDir: async (path: string) => mkdirSync(this.path(path), { recursive: true }),
    read: async (path: string) =>
      readFile(this.path(path)).catch((e) => {
        throw new FileNotFoundError(e.message);
      }),
    write: async (path: string, data: Blob, { signal }: { signal?: AbortSignal } = {}) => {
      signal?.throwIfAborted();
      await mkdir(dirname(this.path(path)), { recursive: true });
      await writeFile(this.path(path), await data.bytes());
    },
  };

  readonly commands = {
    run: async (line: string, options: CommandStartOpts) => {
      const [program, ...args] = options.shell as string[];
      const child = spawn(program as string, [...args, line], {
        cwd: this.path('.'),
        env: { PATH, HOME: this.home, ...options.envs },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let stdout = '';
      child.stdout.setEncoding('utf8').on('data', (s: string) => {
        if (options.retainOutput !== false) stdout += s;
        options.onStdout?.(s);
      });
      const handle = {
        exitCode: undefined as number | undefined,
        wait: () => ended,
      };
      const ended = new Promise<void>((resolve, reject) => {
        child.on('close', (code) => {
          const exitCode = code as number;
          handle.exitCode = exitCode;
          if (exitCode === 0) resolve();
          else reject(new CommandExitError({ exitCode, stdout: '', stderr: '' }));
        });
      });
      return options.background ? handle : ended.then(() => ({ stdout }));
    },
  };
}
