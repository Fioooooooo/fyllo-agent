import { posix } from 'node:path';
import type { TicketInfo, ToolContext, ToolDefinition, ToolResult } from '@fyllo-agent/core';
import type { Sandbox } from '@fyllo-agent/core/spi';
import { interruption, status, timeoutMs, truncated } from './command.js';
import { runGit } from './git.js';
import { type ExecInput, execInput, type GitInput, gitInput } from './input.js';
import type { Enqueue, GitPlan } from './workspace.js';

export function workspaceTools(
  enqueue: Enqueue,
  repositories: (ticket: TicketInfo, signal: AbortSignal) => Promise<GitPlan['repositories']>,
): ToolDefinition[] {
  async function queued(
    ctx: ToolContext,
    run: (sandbox: Sandbox) => Promise<ToolResult>,
  ): Promise<ToolResult> {
    const sandbox = ctx.workspace?.sandbox;
    if (!sandbox) return { isError: true, text: 'Missing workspace sandbox.' };
    try {
      const result = await enqueue(ctx.ticket.id, ctx.signal, () => run(sandbox));
      return { ...result, text: ctx.redact(result.text) };
    } catch {
      if (ctx.signal.aborted) return { isError: true, text: 'Cancelled.' };
      ctx.log.warn('Sandbox command failed.');
      return { isError: true, text: 'Sandbox command failed.' };
    }
  }

  const git: ToolDefinition<GitInput> = {
    name: 'workspace_git',
    description:
      'Clone into a new or empty repos/<dir> (optional from.branch). Fetch from.branch to update origin/<branch> without switching or merging. Switch branches or push HEAD with to.branch.',
    input: gitInput,
    risk: ({ action }) => (action === 'clone' || action === 'fetch' ? 'read' : 'draft'),
    invoke(args, ctx) {
      return queued(ctx, async (sandbox) => {
        let repos: GitPlan['repositories'];
        try {
          repos = await repositories(ctx.ticket, ctx.signal);
        } catch (error) {
          if (ctx.signal.aborted) throw error;
          ctx.log.warn('Could not resolve Git repositories.');
          return { isError: true, text: (error as Error).message };
        }
        const names = Object.keys(repos);
        const name = args.repository ?? (names.length === 1 ? names[0] : undefined);
        if (!name || !Object.hasOwn(repos, name))
          return { isError: true, text: `Choose a repository. Available: ${names.join(', ')}.` };
        return runGit(sandbox, ctx, repos, name, args);
      });
    },
  };

  const exec: ToolDefinition<ExecInput> = {
    name: 'workspace_exec',
    description:
      'Run a fresh shell under repos/ for files, search, tests and local Git commands. No repository credentials are supplied.',
    input: execInput,
    risk: 'draft',
    invoke({ command, cwd = '', timeoutMs: limit = timeoutMs }, ctx) {
      return queued(ctx, async (sandbox) => {
        const result = await sandbox.exec(['/bin/sh', '-c', command], {
          cwd: posix.join('repos', cwd),
          timeoutMs: limit,
          signal: ctx.signal,
        });
        const stopped = interruption(result) ?? (ctx.signal.aborted ? 'Cancelled' : undefined);
        const prefix = truncated(result) ? 'Output truncated. ' : '';
        const text = `${prefix}${stopped ?? status(result)}.\n${result.output}`;
        return stopped ? { text, isError: true } : { text };
      });
    },
  };
  return [git, exec];
}
