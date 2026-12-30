// Live check: one run of the example bug-fix playbook against a real model and
// a real GitHub repository created for the check. The worker's commands run on E2B; it pushes its
// branch with the agent's identity and opens a pull request. Skipped unless every variable is
// set; it writes to the repository, so run it only against one made for it:
//
//   FYLLO_LIVE_BASE_URL=… FYLLO_LIVE_API_KEY=… FYLLO_LIVE_MODEL=…   an OpenAI-compatible endpoint
//   FYLLO_LIVE_E2B_API_KEY=… FYLLO_LIVE_E2B_TEMPLATE=…    HTTPS egress and Git required
//   FYLLO_GITHUB_LIVE_REPO=owner/repo      a repository made for the check, with at least one commit
//   FYLLO_GITHUB_BOT_TOKEN=…              a bot account's token (Contents and Pull requests: read
//                                         and write); never a person's own token
//   pnpm vitest run packages/source-github/test/live-bugfix.test.ts
//
// Each run starts from a new branch `fyllo-live-<time>` holding a small app with a bug; the
// repository's default branch is never written. The pull request stays open for inspection.
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  allowlistGate,
  createFyllo,
  loopRuntime,
  type Ticket,
  ticketInfo,
  withSandbox,
} from '@fyllo-agent/core';
import { aiSdkClient } from '@fyllo-agent/runtime-ai-sdk';
import { e2bSandbox } from '@fyllo-agent/sandbox-e2b';
import { cliSource, memoryStore } from '@fyllo-agent/testing';
import { gitWorkspace } from '@fyllo-agent/workspace-git';
import { expect, test } from 'vitest';
import { createClient, type GitHubClient } from '../src/client.js';
import { githubSource } from '../src/github-source.js';
import type { GhPull } from '../src/types.js';
import bugfix from './helpers/bugfix-playbook.js';
import { pullRequestTools } from './helpers/pull-request.js';

const env = process.env;
const model = {
  baseURL: env.FYLLO_LIVE_BASE_URL,
  apiKey: env.FYLLO_LIVE_API_KEY,
  id: env.FYLLO_LIVE_MODEL,
};
const REPO = env.FYLLO_GITHUB_LIVE_REPO;

const TOKEN = env.FYLLO_GITHUB_BOT_TOKEN;

const {
  FYLLO_LIVE_E2B_API_KEY: apiKey = '',
  FYLLO_LIVE_E2B_TEMPLATE: template = '',
  FYLLO_LIVE_E2B_DOMAIN: domain,
} = env;
const configured = model.baseURL && model.apiKey && model.id && REPO && TOKEN && apiKey && template;

/** The app with the bug, and the test that shows it. */
const APP: Record<string, string> = {
  'greet.js': `export const greet = (name) => \`Helo, \${name}!\`;\n`,
  'test.sh': [
    '#!/bin/sh',
    '# Checks the greeting.',
    'if grep -q "Hello, " greet.js; then echo "PASS greet"; else echo "FAIL greet: expected Hello, got $(grep -o "He[a-z]*," greet.js)"; exit 1; fi',
    '',
  ].join('\n'),
  'README.md': '# Greeter\n\n`greet(name)` greets someone. Run the tests with `sh test.sh`.\n',
};

/** A new branch from the default branch's head, with the app on it: one commit, via the Git data API. */
async function seedBranch(client: GitHubClient, repo: string, branch: string): Promise<string> {
  const info = await client.request<{ default_branch: string }>('GET', `/repos/${repo}`);
  const head = await client.request<{ object: { sha: string } }>(
    'GET',
    `/repos/${repo}/git/ref/heads/${info.data?.default_branch}`,
  );
  const parent = head.data?.object.sha as string;
  const tree = await client.request<{ sha: string }>('POST', `/repos/${repo}/git/trees`, {
    body: {
      base_tree: parent,
      tree: Object.entries(APP).map(([path, content]) => ({
        path,
        mode: path.endsWith('.sh') ? '100755' : '100644',
        type: 'blob',
        content,
      })),
    },
  });
  const commit = await client.request<{ sha: string }>('POST', `/repos/${repo}/git/commits`, {
    body: {
      message: 'A greeter with a bug, for the Fyllo live check',
      tree: tree.data?.sha,
      parents: [parent],
    },
  });
  await client.request('POST', `/repos/${repo}/git/refs`, {
    body: { ref: `refs/heads/${branch}`, sha: commit.data?.sha },
  });
  return commit.data?.sha as string;
}

test.skipIf(!configured)(
  'live: a real model fixes a bug and opens a pull request on GitHub',
  async () => {
    const repo = REPO as string;
    const token = TOKEN as string;
    const base = `fyllo-live-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15).toLowerCase()}`;
    const setup = createClient({
      token,
      fetch: globalThis.fetch,
      clock: () => new Date(),
    });
    await seedBranch(setup, repo, base);
    console.log(`base branch: https://github.com/${repo}/tree/${base}`);

    // The GitHub Source isn't started: the Trigger comes from the CLI, since the Source drops
    // what its own identity does on GitHub. Its client serves the tools and the credentials.
    const github = githubSource({ repos: [repo], token });
    const url = `https://github.com/${repo}.git`;
    const backend = e2bSandbox({ apiKey, template, domain, credentials: ['https'] });
    const ws = gitWorkspace({
      async resolve() {
        const auth = await github.gitCredentials(url);
        if (!auth) throw new Error('Expected a watched GitHub repository');
        return { repositories: { app: { url, credentials: { type: 'https', ...auth } } } };
      },
    });
    const provider = withSandbox(backend, ws, { kind: 'git' });
    const runtime = loopRuntime(
      aiSdkClient({
        providers: {
          gateway: createOpenAICompatible({
            name: 'gateway',
            baseURL: model.baseURL as string,
            apiKey: model.apiKey as string,
          }),
        },
      }),
      // The cap on cost until playbooks get limits: at most 60 model steps per turn.
      { model: { provider: 'gateway', id: model.id as string }, maxSteps: 60 },
    );
    const store = memoryStore();
    const cli = cliSource();
    const fyllo = createFyllo({
      store,
      runtime,
      sources: [cli],
      gate: allowlistGate({ cli: { humans: ['me'] } }),
      playbooks: [
        {
          ...bugfix,
          instructions: `${bugfix.instructions}\nClone from ${base}. Run the tests with \`sh test.sh\`. Use git -c user.name=Tester -c user.email=tester@example.com commit. Push only to the branch in the workspace instructions.`,
          mode: 'auto',
          match: (t) => (t.kind === 'message' && t.text.startsWith('!fix') ? 'start' : 'no'),
        },
      ],
      workspaces: [
        {
          ...provider,
          async prepare(ticket, signal) {
            const handle = await provider.prepare(ticket, signal);
            return {
              ...handle,
              describe: `${handle.describe}\nPush to fyllo/${ticket.shortName}.`,
            };
          },
        },
      ],
      tools: pullRequestTools(github, 'app', url, base, repo),
    });
    try {
      await fyllo.start();
      await cli.say(
        `!fix greet("Ann") returns "Helo, Ann!" instead of "Hello, Ann!" in ${repo} (branch ${base}). There is no issue on GitHub for this; mention this request in the pull request instead of "Fixes #".`,
      );
      for (let i = 0; i < 200; i++) {
        await fyllo.settle();
        if (!runtime.busy()) break;
        await runtime.idle();
      }
      const ticket = store.snapshot().tickets[0] as Ticket;
      const branch = `fyllo/${ticket.shortName}`;
      console.log(
        JSON.stringify(
          {
            stage: ticket.stage,
            status: ticket.status,
            outcome: ticket.outcome,
            reports: ticket.reports.map((r) => ({
              state: r.state,
              stage: r.stage,
              summary: r.summary,
            })),
            tools: ticket.toolCalls.map((c) => `${c.tool}: ${c.outcome}`),
            messages: cli.sent.map((m) => m.text),
          },
          null,
          2,
        ),
      );

      // Either a pull request from the ticket's branch with the fix, or a question for a person.
      expect(['pr_open', 'needs_decision', 'done']).toContain(ticket.stage);
      if (ticket.stage !== 'needs_decision') {
        const owner = repo.split('/')[0];
        const pulls = await setup.request<GhPull[]>('GET', `/repos/${repo}/pulls`, {
          query: { head: `${owner}:${branch}`, state: 'all' },
        });
        const pull = pulls.data?.[0];
        console.log(`pull request: ${pull?.html_url}`);
        expect(pull).toMatchObject({ head: { ref: branch }, base: { ref: base } });
        const file = await setup.request<{ content: string }>(
          'GET',
          `/repos/${repo}/contents/greet.js`,
          { query: { ref: branch } },
        );
        expect(Buffer.from(file.data?.content ?? '', 'base64').toString()).toContain('Hello, ');
      }
    } finally {
      await fyllo.stop();
      const ticket = store.snapshot().tickets[0];
      if (ticket) await provider.release(ticketInfo(ticket), 'destroy');
    }
  },
  20 * 60_000,
);
