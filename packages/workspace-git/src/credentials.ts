import { REDACTED } from '@fyllo-agent/core';
import type {
  CredentialRequest,
  CredentialResult,
  Sandbox,
  SandboxExecOptions,
  SandboxExecResult,
} from '@fyllo-agent/core/spi';
import type { GitRepository } from './workspace.js';

export type GitCredentials =
  | { type: 'https'; username: string; password: string }
  | { type: 'ssh'; privateKeyPath: string };

export function redactGit(text: string, secrets: string[]) {
  for (const value of secrets.sort((a, b) => b.length - a.length)) {
    if (value) text = text.replaceAll(value, REDACTED);
  }
  return text;
}

export function sensitiveValues(repositories: readonly GitRepository[]) {
  const values: string[] = [];
  for (const { credentials } of repositories) {
    if (!credentials) continue;
    if (credentials.type === 'ssh') values.push(credentials.privateKeyPath);
    else {
      const { username, password } = credentials;
      values.push(
        username,
        password,
        encodeURIComponent(password),
        Buffer.from(`${username}:${password}`).toString('base64'),
      );
    }
  }
  return values;
}

// Only the remote Git process gets this binding. Never forward backend exceptions or causes.
export function authenticated(
  sandbox: Sandbox,
  url: string,
  credentials: GitCredentials,
  command: string[],
  options: SandboxExecOptions,
  secrets: string[],
): Promise<CredentialResult<SandboxExecResult>> | undefined {
  const request: CredentialRequest =
    credentials.type === 'https'
      ? {
          type: 'https',
          origin: new URL(url).origin,
          auth: { type: 'basic', username: credentials.username, password: credentials.password },
        }
      : { type: 'ssh', auth: { type: 'privateKey', path: credentials.privateKeyPath } };

  return sandbox.withCredentials?.(request, { signal: options.signal }, async (binding) => {
    options.signal.throwIfAborted();
    if (binding.type !== request.type) throw new Error('Unexpected credential type.');
    if (binding.type === 'https') {
      secrets.push(binding.authorization, binding.authorization.replace(/^Basic /i, ''));
      return sandbox.exec(
        ['git', '--config-env=http.extraHeader=GIT_REQUEST_HEADER', ...command.slice(1)],
        {
          ...options,
          env: { GIT_REQUEST_HEADER: `Authorization: ${binding.authorization}` },
        },
      );
    }
    const quoted = `'${binding.identityFile.replaceAll("'", "'\\''")}'`;
    secrets.push(binding.identityFile, quoted);
    return sandbox.exec(command, { ...options, env: { GIT_SSH_COMMAND: `ssh -i ${quoted}` } });
  });
}
