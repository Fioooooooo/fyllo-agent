import { randomUUID } from 'node:crypto';
import type { ToolContext, ToolResult } from '@fyllo-agent/core';
import type { Sandbox, SandboxExecResult } from '@fyllo-agent/core/spi';
import { interruption, status, timeoutMs, truncated } from './command.js';
import { authenticated, redactGit, sensitiveValues } from './credentials.js';
import type { GitInput } from './input.js';
import type { GitPlan, GitRepository } from './workspace.js';

// All path arguments are positional, including the second check immediately before rename.
const checkTarget = `
if [ -L "$1" ]; then exit 1; fi
if [ -e "$1" ]; then
  [ -d "$1" ] || exit 1
  contents=$(ls -Aq "$1") || exit 1
  [ -z "$contents" ] || exit 1
fi`;
const install = `${checkTarget}
if [ -d "$1" ]; then rmdir "$1" || exit 1; fi
mv "$2" "$1"`;

// Only step failures constructed here are safe to return; Sandbox errors can include secrets.
class GitFailure extends Error {}

function pushStatus(output: string) {
  if (/^\*\t/m.test(output)) return 'new branch';
  if (/^=\t/m.test(output)) return 'up to date';
  return 'updated';
}

export async function runGit(
  sandbox: Sandbox,
  ctx: ToolContext,
  repos: GitPlan['repositories'],
  name: string,
  input: GitInput,
): Promise<ToolResult> {
  const { signal } = ctx;
  const { url, depth = 1, credentials } = repos[name] as GitRepository;
  const tree = `repos/${input.dir || name}`;
  const git = ['git', '-C', tree];
  const secrets = sensitiveValues(Object.values(repos));
  const details: string[] = [];
  let cut = false;

  async function step(
    label: string,
    command: string[],
    options: { remote?: boolean; probe?: boolean; cleanup?: boolean; unknown?: string } = {},
  ) {
    const run = { signal: options.cleanup ? AbortSignal.timeout(timeoutMs) : signal, timeoutMs };
    if (run.signal.aborted) throw new GitFailure(`Cancelled before ${label}.`);
    const unknown = options.unknown ?? '';
    let result: SandboxExecResult;
    let cleanup = '';
    const failed = () => {
      throw new GitFailure(`${label}: sandbox command failed.${unknown}`);
    };
    if (options.remote && credentials) {
      const pending = authenticated(sandbox, url, credentials, command, run, secrets);
      if (!pending)
        throw new GitFailure(`${label}: sandbox does not support ${credentials.type} credentials.`);
      const outcome = await pending.catch(failed);
      if (outcome.cleanup.status === 'failed') cleanup = ' Credential cleanup failed.';
      if (outcome.operation.status !== 'returned') {
        const reason = run.signal.aborted
          ? 'Cancelled'
          : `${credentials.type} credential operation failed`;
        const state = outcome.operation.status === 'notStarted' ? ' Command not started.' : unknown;
        throw new GitFailure(`${label}: ${reason}.${state}${cleanup}`);
      }
      result = outcome.operation.value;
    } else {
      result = await sandbox.exec(command, run).catch(failed);
    }
    cut ||= truncated(result);
    const stopped = interruption(result);
    const summary = `${label}: ${status(result)}.`;
    if (result.output) details.push(`${summary}\n${result.output}`);
    if (stopped || (result.exitCode !== 0 && !(options.probe && result.exitCode === 1)))
      throw new GitFailure(`${summary}${stopped ? unknown : ''}${cleanup}`);
    if (cleanup || run.signal.aborted) {
      const known =
        input.action === 'push' && options.remote
          ? ` Push to ${input.to.branch} succeeded (${pushStatus(result.output)}).`
          : '';
      throw new GitFailure(
        `${summary}${known}${cleanup}${run.signal.aborted ? ' Cancelled.' : ''}`,
      );
    }
    return result;
  }

  async function clone(branch?: string) {
    const tmp = `.fyllo/clone-${randomUUID()}`;
    await step(`Check ${tree} (must be absent or empty)`, [
      '/bin/sh',
      '-c',
      `${checkTarget}\nmkdir -p .fyllo`,
      'sh',
      tree,
    ]);
    try {
      await step(
        'Clone',
        [
          'git',
          'clone',
          '--no-checkout',
          `--depth=${depth}`,
          '--single-branch',
          '--no-tags',
          ...(branch ? ['--branch', branch] : []),
          '--',
          url,
          tmp,
        ],
        { remote: true },
      );
      const at = ['git', '-C', tmp];
      const head = await step('Check branch HEAD', [...at, 'symbolic-ref', '--quiet', 'HEAD']);
      const ref = head.output.trimEnd();
      if (!ref.startsWith('refs/heads/') || (branch && ref !== `refs/heads/${branch}`))
        throw new GitFailure('Clone did not select the requested branch.');
      await step('Check HEAD commit', [...at, 'rev-parse', '--verify', 'HEAD^{commit}']);
      await step('Checkout', [...at, 'checkout']);
      await step(`Install ${tree}`, ['/bin/sh', '-c', install, 'sh', tree, tmp], {
        unknown: ` Check ${tree} to confirm the move.`,
      });
      return `Cloned ${name} into ${tree} on ${ref.slice('refs/heads/'.length)}.`;
    } catch (error) {
      // Even on cancellation remove only this attempt's temporary path, never the destination.
      await step('Remove temporary clone', ['rm', '-rf', tmp], { cleanup: true }).catch(() =>
        details.unshift('Temporary clone cleanup failed.'),
      );
      throw error;
    }
  }

  async function has(ref: string) {
    const result = await step(`Check ${ref}`, [...git, 'show-ref', '--verify', '--quiet', ref], {
      probe: true,
    });
    return result.exitCode === 0;
  }

  // Reapplying --depth here can mark a local commit shallow and hide its parents.
  async function fetchBranch(branch: string) {
    const tracking = `refs/remotes/origin/${branch}`;
    await step(
      `Fetch ${branch}`,
      [
        ...git,
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        '--',
        url,
        `refs/heads/${branch}:${tracking}`,
      ],
      { remote: true },
    );
    return `Fetched ${branch}.`;
  }

  async function switchBranch(branch: string) {
    const local = await has(`refs/heads/${branch}`);
    const tracking = `refs/remotes/origin/${branch}`;
    if (!local && !(await has(tracking))) details.unshift(await fetchBranch(branch));
    try {
      await step(`Switch to ${branch}`, [
        ...git,
        'switch',
        ...(local ? ['--no-guess', '--', branch] : ['--no-track', '-c', branch, tracking]),
      ]);
    } catch (error) {
      if (!signal.aborted) {
        const current = await step('Current branch', [...git, 'branch', '--show-current']).catch(
          () => undefined,
        );
        details.unshift(
          current
            ? `Current branch: ${current.output.trimEnd() || 'detached HEAD'}.`
            : 'Current branch unknown.',
        );
      }
      throw error;
    }
    return `${tree} is on ${branch}.`;
  }

  async function execute() {
    if (input.action === 'clone') return clone(input.from?.branch);
    const check = `Check ${tree} for repository ${name}`;
    const root = await step(check, [...git, 'rev-parse', '--is-inside-work-tree', '--show-prefix']);
    if (root.output.trimEnd() !== 'true') throw new GitFailure(`${check}: not a worktree root.`);
    const origin = await step(check, [...git, 'config', '--local', '--get', 'remote.origin.url']);
    if (origin.output.replace(/\n$/, '') !== url)
      throw new GitFailure(`${check}: origin URL does not match.`);
    if (input.action === 'fetch') return fetchBranch(input.from.branch);
    const branch = input.to.branch;
    if (input.action === 'switch') return switchBranch(branch);
    const result = await step(
      `Push HEAD to ${branch}`,
      [...git, 'push', '--porcelain', '--no-follow-tags', '--', url, `HEAD:refs/heads/${branch}`],
      { remote: true, unknown: ' Push outcome unknown.' },
    );
    return `Pushed ${tree} HEAD to ${branch} (${pushStatus(result.output)}).`;
  }

  function report(summary: string) {
    return redactGit((cut ? 'Output truncated. ' : '') + [summary, ...details].join('\n'), secrets);
  }

  try {
    return { text: report(await execute()) };
  } catch (error) {
    const summary = error instanceof GitFailure ? error.message : 'Git operation failed.';
    ctx.log.warn('Git operation failed', {
      action: input.action,
      step: ctx.redact(redactGit(summary, secrets)),
    });
    return { isError: true, text: report(summary) };
  }
}
