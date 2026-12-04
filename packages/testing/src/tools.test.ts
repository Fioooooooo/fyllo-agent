// Host tools end to end: createFramework({ tools }), a playbook's `tools` and `actions`, the
// real loop with a scripted model. No tokens.
import {
  allowlistGate,
  createFramework,
  loopRuntime,
  type ModelMessage,
  type Playbook,
  type RuntimeEvent,
  type Ticket,
  type ToolDefinition,
  toolInput,
} from '@fyllo-agent/core';
import { afterEach, describe, expect, test } from 'vitest';
import { cliSource } from './cli-source.js';
import { createHarness, type Harness } from './harness.js';
import { memoryStore } from './memory-store.js';
import { type ModelStep, scriptedModel } from './scripted-model.js';

const MODEL = { provider: 'test', id: 'm' };

interface IssueArgs {
  issue: number;
}

const issueInput = toolInput<IssueArgs>({
  jsonSchema: {
    type: 'object',
    properties: { issue: { type: 'integer', minimum: 1, description: 'The issue number.' } },
    required: ['issue'],
    additionalProperties: false,
  },
  validate(value) {
    const issue = (value as { issue?: unknown } | null)?.issue;
    return typeof issue === 'number' && Number.isInteger(issue) && issue >= 1
      ? { value: { issue } }
      : { issues: [{ message: 'expected an issue number (integer ≥ 1)', path: ['issue'] }] };
  },
});

function issueTools() {
  const ran: string[] = [];
  const lookup: ToolDefinition<IssueArgs> = {
    name: 'issue_lookup',
    description: 'Read an issue.',
    input: issueInput,
    risk: 'read',
    async invoke({ issue }, ctx) {
      ran.push(`lookup #${issue} for ${ctx.ticket.id} in stage ${ctx.ticket.stage}`);
      return { text: `#${issue}: the app crashes on start` };
    },
  };
  const close: ToolDefinition<IssueArgs> = {
    name: 'issue_close',
    description: 'Close an issue.',
    input: issueInput,
    risk: 'irreversible',
    async invoke({ issue }) {
      ran.push(`close #${issue}`);
      return { text: 'closed' };
    },
  };
  return { tools: [lookup, close], ran };
}

const triage: Playbook = {
  id: 'triage',
  version: 1,
  description: 'Summarize an issue',
  match: (t) => (t.kind === 'message' && t.text.startsWith('!triage') ? 'start' : 'no'),
  mode: 'auto',
  priority: 'normal',
  instructions: 'Read the issue with issue_lookup and report a summary.',
  tools: ['issue_lookup', 'issue_close'],
  initialStage: 'reading',
  stages: {
    reading: { description: 'Read the issue', next: ['done'] },
    done: { description: 'Summarized', next: [], terminal: 'done' },
  },
  communication: { ack: 'none', progress: 'none', maxWords: 50 },
};

/** The tool results the model saw in its last request. */
function toolResults(messages: ModelMessage[]) {
  return messages.flatMap((m) =>
    m.role === 'tool' ? [{ tool: m.toolName, text: m.text, isError: m.isError ?? false }] : [],
  );
}

async function run(steps: ModelStep[], playbook = triage, extra: ToolDefinition[] = []) {
  const model = scriptedModel(steps);
  const runtime = loopRuntime(model, { model: MODEL });
  const events: RuntimeEvent[] = [];
  runtime.onEvent((e) => events.push(e));
  const store = memoryStore();
  const cli = cliSource();
  const { tools: issue, ran } = issueTools();
  const tools = [...issue, ...extra];
  const fyllo = createFramework({
    store,
    runtime,
    sources: [cli],
    gate: allowlistGate({ cli: { humans: ['me'] } }),
    playbooks: [playbook],
    tools,
  });
  await fyllo.start();
  await cli.say('!triage issue 7');
  for (let i = 0; i < 100; i++) {
    await fyllo.settle();
    if (!runtime.busy()) break;
    await runtime.idle();
  }
  await fyllo.stop();
  const ticket = store.snapshot().tickets[0] as Ticket;
  return { model, ran, ticket, events, store };
}

describe('host tools in a worker session', () => {
  test('bad arguments → issues → corrected call → result → report', async () => {
    const { model, ran, ticket, events } = await run([
      { toolCalls: [{ name: 'issue_lookup', args: { issue: 'seven' } }] },
      { toolCalls: [{ name: 'issue_lookup', args: { issue: 7 } }] },
      {
        toolCalls: [
          {
            name: 'report',
            args: { state: 'progress', stage: 'done', summary: 'Crash on start' },
          },
        ],
      },
      { text: 'Summarized.' },
    ]);

    // The model is told about the tools with their JSON Schemas, after the protocol tools.
    expect(model.requests[0]?.tools.map((t) => t.name)).toEqual([
      'report',
      'ack',
      'handback',
      'read',
      'issue_lookup',
      'issue_close',
    ]);
    expect(model.requests[0]?.tools[4]?.inputSchema).toMatchObject({ required: ['issue'] });

    expect(toolResults(model.requests[1]?.messages ?? [])).toEqual([
      {
        tool: 'issue_lookup',
        text: "Invalid arguments for 'issue_lookup'; nothing ran. Fix these and call it again:\n- issue: expected an issue number (integer ≥ 1)",
        isError: true,
      },
    ]);
    expect(toolResults(model.requests[2]?.messages ?? [])[1]).toEqual({
      tool: 'issue_lookup',
      text: '#7: the app crashes on start',
      isError: false,
    });
    expect(ran).toEqual([`lookup #7 for ${ticket.id} in stage reading`]);
    expect(ticket).toMatchObject({ status: 'ended', outcome: 'done' });
    expect(events.flatMap((e) => (e.type === 'tool.called' ? [`${e.tool}:${e.ok}`] : []))).toEqual([
      'issue_lookup:false',
      'issue_lookup:true',
      'report:true',
    ]);
    expect(model.remaining()).toBe(0);
  });

  test('the default policy denies an irreversible tool; the worker is told why', async () => {
    const { model, ran } = await run([
      { toolCalls: [{ name: 'issue_close', args: { issue: 7 } }] },
      { text: 'I may not close it.' },
    ]);
    expect(toolResults(model.requests[1]?.messages ?? [])).toEqual([
      {
        tool: 'issue_close',
        text: "Not allowed: this call to 'issue_close' has risk 'irreversible', and this playbook does not allow irreversible actions. Nothing ran.",
        isError: true,
      },
    ]);
    expect(ran).toEqual([]);
  });

  test('a tool the playbook does not name is not offered, and a call to it is refused', async () => {
    const { model, ran } = await run(
      [
        { toolCalls: [{ name: 'issue_close', args: { issue: 7 } }] },
        { text: 'No such tool for me.' },
      ],
      { ...triage, tools: ['issue_lookup'] },
    );
    expect(model.requests[0]?.tools.map((t) => t.name)).not.toContain('issue_close');
    expect(toolResults(model.requests[1]?.messages ?? [])).toEqual([
      {
        tool: 'issue_close',
        text: "Not allowed: tool 'issue_close' is not available",
        isError: true,
      },
    ]);
    expect(ran).toEqual([]);
  });
});

describe('createFramework: tool checks at startup', () => {
  const base = () => ({
    store: memoryStore(),
    runtime: loopRuntime(scriptedModel(), { model: MODEL }),
    sources: [cliSource()],
    gate: allowlistGate({ cli: { humans: ['me'] } }),
  });

  test('refuses a playbook naming an unknown tool, and a tool named like a protocol tool', () => {
    const { tools } = issueTools();
    expect(() =>
      createFramework({
        ...base(),
        playbooks: [{ ...triage, tools: ['issue_lookup', 'issue_reopen'] }],
        tools: [...tools, { ...(tools[0] as ToolDefinition), name: 'read' }],
      }),
    ).toThrow(
      [
        'Invalid Fyllo configuration:',
        "- tool 'read': the name belongs to a protocol tool",
        "- playbook 'triage': tools names unknown tool 'issue_reopen'",
      ].join('\n'),
    );
  });

  test("refuses a playbook using 'approve' before approvals exist", () => {
    expect(() =>
      createFramework({
        ...base(),
        playbooks: [
          {
            ...triage,
            actions: { read: 'auto', draft: 'auto', reversible: 'approve', irreversible: 'deny' },
          },
        ],
        tools: issueTools().tools,
      }),
    ).toThrow("actions.reversible is 'approve', but approvals are not available yet");
  });
});

describe('the tool call ledger', () => {
  const logsQuery: ToolDefinition<Record<string, never>> = {
    name: 'logs_query',
    description: 'Query the logs.',
    input: toolInput({ jsonSchema: { type: 'object' }, validate: () => ({ value: {} }) }),
    risk: 'read',
    async invoke() {
      return { text: `${'L'.repeat(9000)}END` };
    },
  };

  test('a long result is cut for the model; the worker reads the rest through its pointer', async () => {
    let pointer = '';
    const { model, ticket, store } = await run(
      [
        { toolCalls: [{ name: 'logs_query', args: {} }] },
        (request) => {
          const result = toolResults(request.messages).at(-1)?.text ?? '';
          pointer = /read (ticket\/\S+\/tool\/\d+)$/.exec(result)?.[1] ?? '';
          return { toolCalls: [{ name: 'read', args: { resource: pointer, offset: 8000 } }] };
        },
        { text: 'Read it all.' },
      ],
      { ...triage, tools: ['logs_query'] },
      [logsQuery],
    );
    const cut = toolResults(model.requests[1]?.messages ?? [])[0]?.text ?? '';
    expect(cut).toBe(
      `${'L'.repeat(4000)}\n… (9003 chars) The whole result: read ticket/${ticket.id}/tool/1`,
    );
    expect(pointer).toBe(`ticket/${ticket.id}/tool/1`);
    const page = JSON.parse(toolResults(model.requests[2]?.messages ?? [])[1]?.text ?? '{}');
    expect(page.offset).toBe(8000);
    expect(String(page.text)).toMatch(/L+END$/);

    // Only host tools are in the ledger; `read` is a protocol tool.
    expect(ticket.toolCalls).toMatchObject([
      { n: 1, tool: 'logs_query', risk: 'read', outcome: 'ok', chars: 9003 },
    ]);
    expect(store.snapshot().toolCalls).toEqual([
      {
        id: `${ticket.id}/1`,
        ticket: ticket.id,
        n: 1,
        tool: 'logs_query',
        args: {},
        text: `${'L'.repeat(9000)}END`,
      },
    ]);
  });

  test('invalid, denied and unavailable calls are recorded, with the raw arguments', async () => {
    const { ticket, store } = await run([
      { toolCalls: [{ name: 'issue_lookup', args: { issue: 'seven' } }] },
      { toolCalls: [{ name: 'issue_close', args: { issue: 7 } }] },
      { toolCalls: [{ name: 'issue_delete', args: { issue: 7 } }] },
      { toolCalls: [{ name: 'issue_lookup', args: { issue: 7 } }] },
      { text: 'Done.' },
    ]);
    expect(ticket.toolCalls.map((e) => [e.n, e.tool, e.risk, e.outcome])).toEqual([
      [1, 'issue_lookup', undefined, 'invalid'],
      [2, 'issue_close', 'irreversible', 'denied'],
      [3, 'issue_delete', undefined, 'unavailable'],
      [4, 'issue_lookup', 'read', 'ok'],
    ]);
    const records = store.snapshot().toolCalls.sort((a, b) => a.n - b.n);
    expect(records.map((r) => r.args)).toEqual([
      { issue: 'seven' },
      { issue: 7 },
      { issue: 7 },
      { issue: 7 },
    ]);
    expect(records[0]?.issues).toEqual([
      { message: 'expected an issue number (integer ≥ 1)', path: 'issue' },
    ]);
    expect(records[2]?.text).toBe("Not allowed: tool 'issue_delete' is not available");
  });
});

describe('a crash during a tool call', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.stop();
    h = undefined;
  });

  test('the call becomes interrupted, and the recovery note names it', async () => {
    const forever = new Promise<never>(() => {});
    const openPr: ToolDefinition<{ title: string }> = {
      name: 'github_open_pr',
      description: 'Open a pull request.',
      input: toolInput({
        jsonSchema: { type: 'object' },
        validate: (value) => ({ value: value as { title: string } }),
      }),
      risk: 'draft',
      invoke: () => forever, // the host dies while the request is out
    };
    const playbook = { ...triage, tools: ['github_open_pr'] };
    h = await createHarness({
      playbooks: [playbook],
      tools: [openPr],
      scripts: [[[{ tool: 'github_open_pr', args: { title: 'Fix the crash' } }]]],
    });
    const harness = h;
    const ticket = () => harness.store.snapshot().tickets[0] as Ticket;
    await h.cli.say('!triage 7');
    await expect.poll(() => ticket()?.toolCalls[0]?.outcome).toBe('running');

    h.crash();
    let note = '';
    await h.restart({
      scripts: [
        [
          (view) => {
            note = view.messages.map((m) => m.text).join('\n');
            return [
              { tool: 'report', args: { state: 'progress', stage: 'done', summary: 'Checked' } },
            ];
          },
        ],
      ],
    });

    expect(ticket().toolCalls).toMatchObject([
      { n: 1, tool: 'github_open_pr', risk: 'draft', outcome: 'interrupted' },
    ]);
    expect(note).toContain('may or may not have taken effect');
    expect(note).toContain(`#1 github_open_pr (arguments: read ticket/${ticket().id}/tool/1)`);
    expect(h.store.snapshot().toolCalls[0]?.args).toEqual({ title: 'Fix the crash' });
    expect(h.events).toContainEqual(
      expect.objectContaining({ type: 'tool.called', n: 1, outcome: 'interrupted' }),
    );
  });
});
