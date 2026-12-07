// Repositories for the tests: a bare "remote" made with real git, and an HTTP server in front of
// it (git http-backend behind basic auth) to check credentials without the network.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { shortNameFor, type TicketInfo } from '@fyllo-agent/core';

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Tester',
  GIT_AUTHOR_EMAIL: 'tester@example.com',
  GIT_COMMITTER_NAME: 'Tester',
  GIT_COMMITTER_EMAIL: 'tester@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

export function sh(cmd: string, args: string[], cwd?: string): string {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...IDENTITY },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `fyllo-${prefix}-`));
}

/** A bare repository at `<dir>/remote.git` with one commit of `files` on `branch`. */
export function makeRemote(dir: string, files: Record<string, string>, branch = 'trunk'): string {
  const work = join(dir, 'seed');
  sh('git', ['init', '--quiet', '-b', branch, work]);
  writeFiles(work, files);
  sh('git', ['add', '-A'], work);
  sh('git', ['commit', '--quiet', '-m', 'initial'], work);
  const remote = join(dir, 'remote.git');
  sh('git', ['clone', '--bare', '--quiet', work, remote]);
  rmSync(work, { recursive: true, force: true });
  return remote;
}

/** Commits `files` on `branch` (new, from the default branch) and pushes it to `remote`. */
export function pushBranch(remote: string, branch: string, files: Record<string, string>): void {
  const work = mkdtempSync(join(tmpdir(), 'fyllo-push-'));
  try {
    sh('git', ['clone', '--quiet', remote, work]);
    sh('git', ['checkout', '--quiet', '-b', branch], work);
    writeFiles(work, files);
    sh('git', ['add', '-A'], work);
    sh('git', ['commit', '--quiet', '-m', `on ${branch}`], work);
    sh('git', ['push', '--quiet', 'origin', branch], work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** A ticket as the framework passes it. */
export function ticket(key: string, title = `Fix bug ${key}`): TicketInfo {
  const id = `01TESTTICKET${key.toUpperCase().padStart(6, '0')}`;
  return {
    id,
    title,
    shortName: shortNameFor('bugfix', title, id),
    playbook: 'bugfix',
    playbookVersion: 1,
    stage: 'triage',
    status: 'open',
    data: {},
  };
}

/**
 * Serves the bare repositories in `projectRoot` over smart HTTP with basic auth (git
 * http-backend as CGI). `url(name)` is the clone URL, without credentials.
 */
export async function httpRemote(
  projectRoot: string,
  user: string,
  password: string,
): Promise<{ url(name: string): string; requests: { user?: string }[]; close(): Promise<void> }> {
  const requests: { user?: string }[] = [];
  const expected = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
  const server: Server = createServer((req, res) => {
    const auth = req.headers.authorization;
    requests.push(
      auth ? { user: Buffer.from(auth.slice(6), 'base64').toString().split(':')[0] } : {},
    );
    if (auth !== expected) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"' }).end();
      return;
    }
    const url = new URL(req.url ?? '/', 'http://x');
    const cgi = spawn('git', ['http-backend'], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: projectRoot,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
        GIT_PROTOCOL: (req.headers['git-protocol'] as string | undefined) ?? '',
        REMOTE_USER: user,
        REMOTE_ADDR: '127.0.0.1',
      },
    });
    req.pipe(cgi.stdin);
    const chunks: Buffer[] = [];
    cgi.stdout.on('data', (c: Buffer) => chunks.push(c));
    cgi.on('close', () => {
      const out = Buffer.concat(chunks);
      const end = out.indexOf('\r\n\r\n');
      const head = out.subarray(0, end).toString().split('\r\n');
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head) {
        const i = line.indexOf(':');
        const name = line.slice(0, i).trim();
        const value = line.slice(i + 1).trim();
        if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10);
        else headers[name] = value;
      }
      res.writeHead(status, headers).end(out.subarray(end + 4));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: (name) => `http://127.0.0.1:${port}/${name}`,
    requests,
    close: () => new Promise((r) => server.close(() => r())),
  };
}
