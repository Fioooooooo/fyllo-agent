import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { type ToolContext, withSandbox } from '@fyllo-agent/core';
import type { Sandbox, SandboxedWorkspace } from '@fyllo-agent/core/spi';
import { localSandbox } from '@fyllo-agent/sandbox-local';
import { TEST_TICKET, toolContext } from '@fyllo-agent/testing';
import { onTestFinished } from 'vitest';
import { type GitPlan, gitWorkspace } from '../../src/index.js';
import type { ExecInput, GitInput } from '../../src/input.js';
import { tempDir } from './repos.js';

export function directory() {
  const root = tempDir('workspace');
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

export function tools(workspace: SandboxedWorkspace, ctx: ToolContext) {
  const byName = (name: string) => {
    const tool = workspace.tools?.find((t) => t.name === name);
    if (!tool) throw new Error(`Missing ${name}`);
    return tool;
  };
  return {
    git: (args: GitInput, context = ctx) => byName('workspace_git').invoke(args, context),
    exec: (args: ExecInput, context = ctx) => byName('workspace_exec').invoke(args, context),
  };
}

export async function local(repositories: GitPlan['repositories']) {
  const root = directory();
  const workspace = gitWorkspace({ resolve: () => ({ repositories }) });
  const provider = withSandbox(localSandbox({ root }), workspace, { kind: 'git' });
  const prepare = () => provider.prepare(TEST_TICKET, new AbortController().signal);
  const handle = await prepare();
  const ctx = toolContext({ workspace: handle });
  const work = join(root, TEST_TICKET.shortName, 'work');
  return {
    ...tools(workspace, ctx),
    work,
    ctx,
    prepare,
    sandbox: handle.sandbox as Sandbox,
    repos: join(work, 'repos'),
  };
}
