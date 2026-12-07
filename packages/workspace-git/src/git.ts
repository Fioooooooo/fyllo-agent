import { execFile } from 'node:child_process';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** What `credentials(url)` returns: a username and password (a token) for HTTPS. */
export interface GitCredentials {
  username: string;
  password: string;
}

export class GitError extends Error {
  readonly stderr: string;
  readonly stdout: string;

  constructor(message: string, stderr: string, stdout = '') {
    super(message);
    this.stderr = stderr;
    this.stdout = stdout;
  }
}

export interface GitRun {
  cwd?: string;
  signal?: AbortSignal;
  /** For commands that reach the remote: given to git through `GIT_ASKPASS`, for this command only. */
  credentials?: GitCredentials;
  /** The askpass script (`writeAskpass`), needed with `credentials`. */
  askpass?: string;
}

/**
 * Runs git on the host, in a directory the host trusts (a mirror, a checkout being made). Never
 * in a checkout a worker has used: its `.git/config` and hooks are the worker's.
 *
 * With credentials, git asks the askpass script, which prints them from this process's
 * environment; `credential.helper` is cleared so no helper stores them. They are never put in a
 * URL or a configuration file.
 */
export function git(args: string[], run: GitRun = {}): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  const pre: string[] = [];
  if (run.credentials) {
    if (!run.askpass) throw new Error('git: credentials need the askpass script');
    pre.push('-c', 'credential.helper=');
    env.GIT_ASKPASS = run.askpass;
    env.FYLLO_GIT_USERNAME = run.credentials.username;
    env.FYLLO_GIT_PASSWORD = run.credentials.password;
  }
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...pre, ...args],
      { cwd: run.cwd, env, signal: run.signal, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.trim() || error.message;
          reject(new GitError(`git ${args[0]} failed: ${detail}`, stderr, stdout));
        } else resolve(stdout);
      },
    );
  });
}

/** Writes the askpass script git runs for a username or a password. */
export async function writeAskpass(dir: string): Promise<string> {
  const path = join(dir, 'askpass.sh');
  await writeFile(
    path,
    [
      '#!/bin/sh',
      '# Written by @fyllo-agent/workspace-git: prints what git asks for from the environment',
      '# of the git command that runs it. Holds no credentials itself.',
      'case "$1" in',
      '  Username*) printf \'%s\\n\' "$FYLLO_GIT_USERNAME" ;;',
      '  *) printf \'%s\\n\' "$FYLLO_GIT_PASSWORD" ;;',
      'esac',
      '',
    ].join('\n'),
  );
  await chmod(path, 0o700);
  return path;
}
