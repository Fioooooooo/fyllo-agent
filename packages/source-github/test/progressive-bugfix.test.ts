import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  activityOf,
  allowlistGate,
  createFramework,
  loopRuntime,
  type Playbook,
  type Ticket,
  type ToolDefinition,
  toolInput,
} from '@fyllo-agent/core';
import { type Source, type SourceContext, textPage } from '@fyllo-agent/core/spi';
import { localSandbox, withSandbox } from '@fyllo-agent/sandbox';
import { fakeWorkspace, type ModelStep, memoryStore, scriptedModel } from '@fyllo-agent/testing';
import { gitWorkspace } from '@fyllo-agent/workspace-git';
import { expect, onTestFinished, test } from 'vitest';
import { makeRemote, sh, tempDir } from '../../workspace-git/test/helpers/repos.js';
import { githubSource } from '../src/github-source.js';
import { fakeGitHub } from '../src/testing/index.js';

const issue = 'Order 482 is unpaid after a successful callback.';
function linearSource() {
  let context: SourceContext;
  let n = 0;
  const sent: string[] = [];
  const source: Source = {
    id: 'linear',
    kind: 'linear',
    async start(ctx) {
      context = ctx;
    },
    async stop() {},
    threadOf: (ref) => `linear:${ref}`,
    async read(_, page) {
      return textPage(issue, page);
    },
    async send(msg) {
      sent.push(msg.text);
      return { ok: true, messageId: msg.id };
    },
  };
  function say(text: string, ref = 'SHOP-482') {
    return context.receive({
      id: `linear:${++n}`,
      actor: { kind: 'human', id: 'reporter' },
      kind: 'message',
      threads: [`linear:${ref}`],
      text,
      addressed: 'direct',
      at: new Date(),
      replyTo: [{ source: 'linear', target: ref }],
    });
  }
  return { source, sent, say };
}

const call = (name: string, args: Record<string, unknown>): ModelStep => ({
  toolCalls: [{ name, args }],
});
const payments = { repository: 'payments' };
const url = 'https://github.com/acme/payments/pull/1';
const ready = `The payments service renamed an event field. Fix: ${url}`;
const noFix = 'The payments service is running the wrong release. No code change is needed.';
function steps(mode: string, sha: string): ModelStep[] {
  const start = [
    call('read', { resource: 'source/linear/SHOP-482' }),
    call('shop_docs_read', { path: 'services/payments.md' }),
    call('shop_docs_read', { path: 'services/orders.md' }),
    call('trace_query', { orderId: '482' }),
  ];
  const diagnosis = (summary: string, value: string) =>
    call('report', {
      state: 'progress',
      stage: 'diagnosed',
      summary,
      evidence: [{ name: 'root_cause', kind: 'text', value }],
    });
  if (mode === 'deployment')
    return [
      ...start,
      diagnosis('Deployment mismatch', 'Wrong payments release'),
      call('report', {
        state: 'ready',
        stage: 'no_fix',
        summary: 'Deployment mismatch; no code change',
        message: noFix,
      }),
      { text: 'Done' },
    ];
  const diagnosed = [
    ...start,
    call('workspace_acquire', { repository: 'orders' }),
    call('workspace_search', { dir: 'orders', pattern: 'orderId' }),
    call('workspace_acquire', payments),
    call('workspace_exec', { cwd: 'payments', command: 'git log -p -3' }),
    diagnosis(
      'payments renamed orderId to order_id; orders still reads orderId',
      `payments commit ${sha} renamed the event field orderId to order_id; the orders consumer reads orderId, so the order update is skipped.`,
    ),
  ];
  if (mode === 'restart') return [...diagnosed, { text: 'Diagnosis complete' }];
  return [
    ...diagnosed,
    call('workspace_edit_file', {
      path: 'payments/event.json',
      oldText: 'order_id',
      newText: 'orderId',
    }),
    call('workspace_exec', { cwd: 'payments', command: 'sh test.sh' }),
    call('workspace_exec', { cwd: 'orders', command: 'sh test.sh' }),
    call('workspace_exec', { cwd: 'payments', command: 'git commit -am "Restore orderId"' }),
    call('github_push_branch', payments),
    call('github_open_pr', {
      ...payments,
      title: 'Restore orderId',
      body: 'Fix SHOP-482. Both contract tests pass.',
    }),
    call('report', {
      state: 'ready',
      stage: 'fixed',
      summary: 'Fix in payments; PR open',
      evidence: [
        { name: 'test_output', kind: 'log', value: 'PASS payments; PASS orders' },
        { name: 'pr_url', kind: 'url', value: url },
      ],
      message: ready,
    }),
    { text: 'Waiting for review.' },
    call('report', {
      state: 'progress',
      stage: 'done',
      summary: 'The reporter confirmed the merge',
    }),
    { text: 'Done' },
  ];
}

test.each(['fix', 'restart', 'deployment'])(
  'SHOP-482: %s',
  async (mode) => {
    const root = tempDir('shop');
    onTestFinished(() => rmSync(root, { force: true, recursive: true }));
    const orders = makeRemote(join(root, 'orders'), {
      'consumer.js': 'export const read = event => event.orderId;',
      'test.sh': `grep -q orderId ../payments/event.json && echo "PASS orders"`,
    });
    const paymentsRemote = makeRemote(join(root, 'payments'), {
      'event.json': '{"orderId":482}\n',
      'test.sh': `grep -q orderId event.json && echo "PASS payments"`,
    });
    const seed = join(root, 'rename');
    sh('git', ['clone', '-q', paymentsRemote, seed]);
    writeFileSync(join(seed, 'event.json'), '{"order_id":482}\n');
    sh('git', ['commit', '-qam', 'rename field'], seed);
    sh('git', ['push', '-q'], seed);
    const sha = sh('git', ['rev-parse', 'HEAD'], seed).trim();
    const git = gitWorkspace({
      root,
      repositories: {
        orders: { url: orders, about: 'Order state' },
        payments: { url: paymentsRemote, about: 'Payment callbacks' },
        web: { url: 'unused', about: 'Storefront' },
      },
    });
    const gh = fakeGitHub();
    const github = githubSource({
      repos: ['acme/orders', 'acme/payments', 'acme/web'],
      fetch: gh.fetch,
      token: 'test-token',
    });
    const host = github.tools({
      workspace: git,
      repoOf: (url) =>
        url === paymentsRemote ? 'acme/payments' : url === orders ? 'acme/orders' : undefined,
    });
    const linear = linearSource();
    const trace: ToolDefinition<{ orderId: string }> = {
      name: 'trace_query',
      description: 'Trace this order',
      risk: 'read',
      input: toolInput({
        jsonSchema: { type: 'object', properties: { orderId: { type: 'string' } } },
        validate: (value) => ({ value: value as { orderId: string } }),
      }),
      async invoke() {
        return {
          text:
            mode === 'deployment'
              ? 'Wrong payments release'
              : 'Callback succeeded; no order update',
        };
      },
    };
    const docs: ToolDefinition<{ path: string }> = {
      name: 'shop_docs_read',
      description: 'Read service notes',
      risk: 'read',
      input: toolInput({
        jsonSchema: { type: 'object', properties: { path: { type: 'string' } } },
        validate: (value) => ({ value: value as { path: string } }),
      }),
      async invoke({ path }) {
        return {
          text:
            path === 'services/orders.md'
              ? 'Consumes payment.succeeded'
              : 'Produces payment.succeeded',
        };
      },
    };
    const shop: Playbook = {
      id: 'shop-bugfix',
      version: 1,
      description: 'Shop',
      mode: 'auto',
      priority: 'normal',
      instructions: 'Diagnose Shop issues.',
      workspace: 'git-shop',
      match: (trigger) => (trigger.threads.includes('linear:SHOP-482') ? 'start' : 'no'),
      kits: [
        { instructions: '## Shop knowledge', tools: [docs] },
        { tools: [trace] },
        { tools: host },
      ],
      communication: { ack: 'none', progress: 'none', maxWords: 100 },

      stages: {
        triage: { description: 'Find the cause.', next: ['diagnosed'] },
        diagnosed: {
          description: 'The cause is known.',
          next: ['fixed', 'no_fix'],
          evidence: ['root_cause'],
        },
        fixed: {
          description: 'A pull request with the fix is open.',
          next: ['done'],
          evidence: ['test_output', 'pr_url'],
        },
        done: { description: 'The fix was accepted.', next: [], terminal: 'done' },
        no_fix: {
          description: 'No code change is needed (for example a deployment mistake).',
          next: [],
          terminal: 'done',
        },
      },
      initialStage: 'triage',
    };
    const billing: Playbook = {
      ...shop,
      id: 'billing-bugfix',
      match: (trigger) => (trigger.threads.includes('linear:BILL-1') ? 'start' : 'no'),
      workspace: 'billing',
      kits: [{ instructions: 'Billing knowledge' }],
    };
    const store = memoryStore();
    const start = async (script: ModelStep[]) => {
      const model = scriptedModel(script);
      const runtime = loopRuntime(model, { model: { provider: 'test', id: 'shop' } });
      const engine = createFramework({
        runtime,
        store: store.connect(),
        gate: allowlistGate({ linear: { humans: ['reporter'] } }),
        sources: [linear.source],
        playbooks: [shop, billing],
        workspaces: [
          withSandbox(localSandbox({ root: join(root, 'sandboxes') }), git, { kind: 'git-shop' }),
          fakeWorkspace({ kind: 'billing' }),
        ],
      });
      await engine.start();
      const settle = async () => {
        await engine.settle();
        while (runtime.busy()) {
          await runtime.idle();
          await engine.settle();
        }
        return store.snapshot().tickets[0] as Ticket;
      };
      return { engine, settle, model };
    };
    const { engine, settle, model } = await start(steps(mode, sha));
    await linear.say(issue);
    const ticket = await settle();
    const system = model.requests[0]?.system.map((s) => s.text).join('\n') ?? '';
    expect(system).toMatch(
      /Diagnose Shop issues\.[\s\S]*## Shop knowledge[\s\S]*orders: Order state[\s\S]*payments: Payment callbacks[\s\S]*web: Storefront/,
    );
    expect(system).toContain('Checked out now: none');
    const directory = join(root, 'sandboxes', ticket.shortName);
    const record = join(root, 'records', `${ticket.shortName}.json`);
    const branch = git.branchName(ticket);
    expect(sh('git', ['branch'], orders)).not.toContain(branch);
    if (mode === 'deployment') {
      expect(ticket).toMatchObject({ stage: 'no_fix', outcome: 'done', status: 'ended' });
      expect(linear.sent).toEqual([noFix]);
      expect(ticket.toolCalls.map((t) => t.tool)).not.toContain('workspace_acquire');
      expect(gh.requests).toEqual([]);
      expect(existsSync(join(root, 'mirrors'))).toBe(false);
      expect(sh('git', ['branch'], paymentsRemote)).not.toContain(branch);
      await engine.stop();
      return;
    }
    expect(Object.keys(await git.checkouts(ticket))).toEqual(['orders', 'payments']);
    if (mode === 'restart') {
      expect(ticket.stage).toBe('diagnosed');
      await engine.stop();
      rmSync(directory, { recursive: true });
      const next = await start([call('workspace_repositories', {}), { text: 'Checked' }]);
      expect(next.model.requests).toHaveLength(0);
      await linear.say('Please continue');
      await next.settle();
      const initial = next.model.requests[0];
      const messages = JSON.stringify(next.model.requests.at(-1)?.messages);
      expect(messages).toContain('The host restarted while you were waiting.');
      expect(initial?.system.at(-1)?.text).toContain('was not found');
      expect(messages).toContain('was not found');
      expect(messages.indexOf('The host restarted')).toBeLessThan(
        messages.indexOf('Please continue'),
      );
      for (const name of ['orders', 'payments'])
        expect(existsSync(join(directory, 'work', name, '.git'))).toBe(true);
      expect(JSON.parse(readFileSync(record, 'utf8')).losses).toHaveLength(1);
      await next.engine.stop();
      return;
    }
    expect(ticket.status).toBe('open');
    expect(activityOf(ticket)).toBe('needs_person/review');
    expect(existsSync(directory) && existsSync(record)).toBe(true);
    expect(linear.sent).toEqual([ready]);
    expect(sh('git', ['show', `${branch}:event.json`], paymentsRemote)).toContain('orderId');
    expect(gh.pull('acme/payments', 1)?.html_url).toBe(url);
    expect(gh.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
    const results = JSON.stringify(
      model.requests.at(-1)?.messages.filter((m) => m.role === 'tool'),
    );
    for (const text of [issue, 'PASS payments', 'PASS orders', 'Callback succeeded', sha])
      expect(results).toContain(text);
    await linear.say('Merged, thanks');
    expect(await settle()).toMatchObject({ status: 'ended', outcome: 'done' });
    expect(existsSync(directory)).toBe(false);
    expect(existsSync(record)).toBe(false);
    model.script({ text: 'Billing' });
    await linear.say('Billing', 'BILL-1');
    await settle();
    const last = model.requests.at(-1);
    expect(JSON.stringify(last?.system)).toContain('Billing knowledge');
    expect(last?.tools.map((tool) => tool.name)).not.toContain('shop_docs_read');
    await engine.stop();
  },
  15000,
);
