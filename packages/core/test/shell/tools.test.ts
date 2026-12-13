import { describe, expect, test } from 'vitest';
import type { ActionPolicy, Risk } from '../../src/domain/actions.js';
import type { TicketInfo } from '../../src/domain/ticket.js';
import { createRedactor, REDACTED, secretsFor } from '../../src/shell/redact.js';
import { bindTool, formatIssue, prepareTools } from '../../src/shell/tools.js';
import { silentLogger } from '../../src/spi/logger.js';
import type { ToolInput } from '../../src/spi/tools.js';
import { type ToolDefinition, toolInput } from '../../src/spi/tools.js';
import { recordingLedger } from '../helpers/fixtures.js';

const TICKET: TicketInfo = {
  id: 't1',
  title: 'Fix it',
  shortName: 'echo-fix-it-t1',
  playbook: 'echo',
  playbookVersion: 1,
  stage: 'received',
  status: 'open',
  data: {},
};

interface LookupArgs {
  issue: number;
}

/** A hand-written input: `{ issue: positive integer }`. */
const lookupInput = toolInput<LookupArgs>({
  jsonSchema: {
    type: 'object',
    properties: { issue: { type: 'integer', minimum: 1 } },
    required: ['issue'],
    additionalProperties: false,
  },
  validate(value) {
    const issue = (value as { issue?: unknown } | null)?.issue;
    if (typeof issue !== 'number' || !Number.isInteger(issue) || issue < 1) {
      return { issues: [{ message: 'must be a positive integer', path: ['issue'] }] };
    }
    return { value: { issue } };
  },
});

function lookupTool(overrides: Partial<ToolDefinition<LookupArgs>> = {}) {
  const calls: { args: LookupArgs; ticket: TicketInfo; aborted: boolean }[] = [];
  const tool: ToolDefinition<LookupArgs> = {
    name: 'issue_lookup',
    description: 'Look up an issue by number.',
    input: lookupInput,
    risk: 'read',
    async invoke(args, ctx) {
      calls.push({ args, ticket: ctx.ticket, aborted: ctx.signal.aborted });
      return { text: `issue #${args.issue}: it crashes` };
    },
    ...overrides,
  };
  return { tool, calls };
}

function bind(
  tool: ToolDefinition,
  actions: ActionPolicy = defaults(),
  ledger = recordingLedger().ledger,
  redactor = createRedactor(),
  secrets = secretsFor({}, redactor),
) {
  const { tools } = prepareTools([tool]);
  const prepared = tools.get(tool.name);
  if (!prepared) throw new Error('not prepared');
  return bindTool(prepared, {
    ticketId: TICKET.id,
    ledger,
    ticket: async () => TICKET,
    actions: () => actions,
    log: silentLogger,
    secrets,
    sources: {
      read: async (resource: string) => ({ resource, error: 'not_found' as const, message: '' }),
    },
    redactor,
  });
}

function defaults(): ActionPolicy {
  return { read: 'auto', draft: 'auto', reversible: 'deny', irreversible: 'deny' };
}

describe('toolInput', () => {
  test('converts to a copy of its draft-07 schema', () => {
    const converter = lookupInput['~standard'].jsonSchema;
    const schema = converter.input({ target: 'draft-07' });
    expect(schema).toMatchObject({ type: 'object', required: ['issue'] });
    schema.type = 'changed';
    expect(converter.input({ target: 'draft-07' }).type).toBe('object');
  });

  test('validates through the Standard Schema interface', async () => {
    const standard = lookupInput['~standard'];
    expect(standard).toMatchObject({ version: 1, vendor: 'fyllo' });
    expect(await standard.validate({ issue: 3 })).toEqual({ value: { issue: 3 } });
    expect(await standard.validate({ issue: 0 })).toEqual({
      issues: [{ message: 'must be a positive integer', path: ['issue'] }],
    });
  });
});

describe('prepareTools', () => {
  test("converts each input once, to draft-07 with the tool's library options", () => {
    const seen: unknown[] = [];
    const input: ToolInput<unknown> = {
      '~standard': {
        version: 1,
        vendor: 'hand',
        validate: (value) => ({ value }),
        jsonSchema: {
          input: (options) => {
            seen.push(options);
            return { type: 'object' };
          },
          output: () => {
            throw new Error('the output side is never used');
          },
        },
      },
    };
    const { tool } = lookupTool();
    const { tools } = prepareTools([
      { ...tool, input, jsonSchemaOptions: { errorMode: 'ignore' } },
    ]);
    expect(tools.get('issue_lookup')?.inputSchema).toEqual({ type: 'object' });
    expect(seen).toEqual([{ target: 'draft-07', libraryOptions: { errorMode: 'ignore' } }]);
  });
});

describe('bindTool: each call', () => {
  test('describes the tool to the model with the converted schema', () => {
    const binding = bind(lookupTool().tool);
    expect(binding).toMatchObject({
      name: 'issue_lookup',
      description: 'Look up an issue by number.',
      inputSchema: { type: 'object', required: ['issue'] },
    });
  });

  test('invalid arguments: a tool error with each path and message; nothing runs', async () => {
    const { tool, calls } = lookupTool();
    const result = await bind(tool).invoke({ issue: 'seven' });
    expect(result).toEqual({
      text: "Invalid arguments for 'issue_lookup'; nothing ran. Fix these and call it again:\n- issue: must be a positive integer",
      isError: true,
    });
    expect(calls).toEqual([]);
  });

  test('valid arguments: invoke gets the validated value, the ticket and the signal', async () => {
    const { tool, calls } = lookupTool();
    const abort = new AbortController();
    const result = await bind(tool).invoke({ issue: 7 }, { signal: abort.signal });
    expect(result).toEqual({ text: 'issue #7: it crashes' });
    expect(calls).toEqual([{ args: { issue: 7 }, ticket: TICKET, aborted: false }]);
  });

  test('awaits an asynchronous validator and passes on its value, not the raw arguments', async () => {
    const seen: unknown[] = [];
    const input: ToolInput<{ n: number }> = {
      '~standard': {
        version: 1,
        vendor: 'hand',
        validate: async (value) => ({ value: { n: Number((value as { n: string }).n) } }),
        jsonSchema: { input: () => ({ type: 'object' }), output: () => ({ type: 'object' }) },
      },
    };
    const binding = bind({
      ...lookupTool().tool,
      input,
      async invoke(args) {
        seen.push(args);
        return { text: 'ok' };
      },
    });
    await binding.invoke({ n: '42' });
    expect(seen).toEqual([{ n: 42 }]);
  });

  test('the risk comes from the validated arguments, and the policy decides', async () => {
    const ran: string[] = [];
    const tool: ToolDefinition<{ op: 'get' | 'restart' | 'delete' }> = {
      name: 'service_ctl',
      description: 'Inspect or change a service.',
      input: toolInput({
        jsonSchema: { type: 'object' },
        validate: (value) => ({ value: value as { op: 'get' | 'restart' | 'delete' } }),
      }),
      risk: ({ op }) => (op === 'get' ? 'read' : op === 'restart' ? 'reversible' : 'irreversible'),
      async invoke({ op }) {
        ran.push(op);
        return { text: `${op} done` };
      },
    };
    const strict = bind(tool);
    expect(await strict.invoke({ op: 'get' })).toEqual({ text: 'get done' });
    expect(await strict.invoke({ op: 'restart' })).toEqual({
      text: "Not allowed: this call to 'service_ctl' has risk 'reversible', and this playbook does not allow reversible actions. Nothing ran.",
      isError: true,
    });
    const lenient = bind(tool, { ...defaults(), reversible: 'auto' });
    expect(await lenient.invoke({ op: 'restart' })).toEqual({ text: 'restart done' });
    expect((await lenient.invoke({ op: 'delete' })).isError).toBe(true);
    expect(ran).toEqual(['get', 'restart']);
  });

  test('constraint: a risk function that throws makes the call irreversible, so it is denied', async () => {
    const { tool, calls } = lookupTool({
      risk: () => {
        throw new Error('cannot classify');
      },
    });
    const result = await bind(tool, { ...defaults(), reversible: 'auto' }).invoke({ issue: 1 });
    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain("has risk 'irreversible'");
    expect(calls).toEqual([]);
  });

  test('constraint: a risk function that returns no risk level makes the call irreversible', async () => {
    const { tool, calls } = lookupTool({ risk: () => 'harmless' as Risk });
    const result = await bind(tool, { ...defaults(), reversible: 'auto' }).invoke({ issue: 1 });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("has risk 'irreversible'");
    expect(calls).toEqual([]);
  });

  test('a result the tool marks as an error stays an error', async () => {
    const { tool } = lookupTool({
      async invoke() {
        return { text: 'no such issue', isError: true };
      },
    });
    expect(await bind(tool).invoke({ issue: 99 })).toEqual({
      text: 'no such issue',
      isError: true,
    });
  });
});

test.each([
  [{ message: 'Required' }, 'Required'],
  [{ message: 'Required', path: ['issue'] }, 'issue: Required'],
  [{ message: 'Expected string', path: ['items', 0, 'name'] }, 'items[0].name: Expected string'],
  [{ message: 'Bad', path: [{ key: 'a' }, { key: 2 }] }, 'a[2]: Bad'],
])('formatIssue(%j)', (issue, text) => {
  expect(formatIssue(issue)).toBe(text);
});

describe('bindTool: the ledger and the cap', () => {
  test('every outcome is recorded, with the raw arguments', async () => {
    const { calls, ledger } = recordingLedger();
    const ops: ToolDefinition<{ op: string }> = {
      name: 'ops',
      description: 'Ops.',
      input: toolInput<{ op: string }>({
        jsonSchema: { type: 'object' },
        validate: (value) => {
          const op = (value as { op?: unknown }).op;
          return typeof op === 'string'
            ? { value: { op: op.trim() } }
            : { issues: [{ message: 'required', path: ['op'] }] };
        },
      }),
      risk: ({ op }) => (op === 'restart' ? 'reversible' : 'read'),
      async invoke({ op }) {
        if (op === 'boom') throw new Error('exploded');
        if (op === 'missing') return { text: 'not found', isError: true };
        return { text: `did ${op}`, data: { op } };
      },
    };
    const binding = bind(ops, defaults(), ledger);
    for (const args of [
      { op: ' get ' },
      {},
      { op: 'restart' },
      { op: 'boom' },
      { op: 'missing' },
    ]) {
      await binding.invoke(args);
    }
    expect(calls).toEqual([
      {
        n: 1,
        tool: 'ops',
        args: { op: ' get ' },
        risk: 'read',
        ended: {
          outcome: 'ok',
          risk: 'read',
          args: { op: ' get ' },
          text: 'did get',
          data: { op: 'get' },
        },
      },
      {
        n: 2,
        tool: 'ops',
        args: {},
        ended: {
          outcome: 'invalid',
          args: {},
          issues: [{ message: 'required', path: 'op' }],
          text: "Invalid arguments for 'ops'; nothing ran. Fix these and call it again:\n- op: required",
        },
      },
      {
        n: 3,
        tool: 'ops',
        args: { op: 'restart' },
        risk: 'reversible',
        ended: {
          outcome: 'denied',
          risk: 'reversible',
          args: { op: 'restart' },
          text: "Not allowed: this call to 'ops' has risk 'reversible', and this playbook does not allow reversible actions. Nothing ran.",
        },
      },
      {
        n: 4,
        tool: 'ops',
        args: { op: 'boom' },
        risk: 'read',
        ended: {
          outcome: 'failed',
          risk: 'read',
          args: { op: 'boom' },
          text: 'The tool failed: exploded',
        },
      },
      {
        n: 5,
        tool: 'ops',
        args: { op: 'missing' },
        risk: 'read',
        ended: { outcome: 'error', risk: 'read', args: { op: 'missing' }, text: 'not found' },
      },
    ]);
  });

  test('the start is recorded when the tool is about to run, after validation and policy', async () => {
    const order: string[] = [];
    const { tool } = lookupTool({
      async invoke() {
        order.push('invoke');
        return { text: 'ok' };
      },
    });
    const binding = bind(tool, defaults(), {
      start: async (_tool, _args, risk) => {
        order.push(`start ${risk}`);
        return 1;
      },
      end: async (_n, ended) => {
        order.push(`end ${ended.outcome}`);
      },
    });
    await binding.invoke({ issue: 1 });
    expect(order).toEqual(['start read', 'invoke', 'end ok']);
  });

  test('a tool that throws is a tool error for the model, not an exception', async () => {
    const { tool } = lookupTool({
      async invoke() {
        throw new Error('tracker down');
      },
    });
    expect(await bind(tool).invoke({ issue: 1 })).toEqual({
      text: 'The tool failed: tracker down',
      isError: true,
    });
  });

  test('a validator that throws fails the call; nothing runs', async () => {
    const { calls, ledger } = recordingLedger();
    const input = {
      '~standard': {
        version: 1,
        vendor: 'hand',
        validate: () => {
          throw new Error('validator bug');
        },
        jsonSchema: { input: () => ({ type: 'object' }), output: () => ({}) },
      },
    } as unknown as ToolInput<LookupArgs>;
    const { tool, calls: ran } = lookupTool({ input });
    expect(await bind(tool, defaults(), ledger).invoke({ issue: 1 })).toEqual({
      text: 'The tool failed: validator bug',
      isError: true,
    });
    expect(calls[0]?.ended?.outcome).toBe('failed');
    expect(ran).toEqual([]);
  });

  test('a result over 4,000 characters reaches the model cut, with a pointer; the ledger gets it whole', async () => {
    const { calls, ledger } = recordingLedger();
    const long = 'a'.repeat(4000) + 'b'.repeat(500);
    const { tool } = lookupTool({ invoke: async () => ({ text: long }) });
    const result = await bind(tool, defaults(), ledger).invoke({ issue: 1 });
    expect(result.text).toBe(
      `${'a'.repeat(4000)}\n… (4500 chars) The whole result: read ticket/t1/tool/1`,
    );
    expect(calls[0]?.ended?.text).toBe(long);

    const exact = 'c'.repeat(4000);
    const { tool: fits } = lookupTool({ invoke: async () => ({ text: exact }) });
    expect((await bind(fits).invoke({ issue: 1 })).text).toBe(exact);
  });

  test('constraint: a call the ledger cannot record does not run', async () => {
    const { tool, calls } = lookupTool();
    const binding = bind(tool, defaults(), {
      start: async () => {
        throw new Error('store unavailable');
      },
      end: async () => {},
    });
    await expect(binding.invoke({ issue: 1 })).rejects.toThrow('store unavailable');
    expect(calls).toEqual([]);
  });
});

describe('bindTool: secrets and redaction', () => {
  const token = `ghs_${'Zy9x'.repeat(9)}`;

  function echoTool(invoke: ToolDefinition<{ say: string }>['invoke']) {
    const tool: ToolDefinition<{ say: string }> = {
      name: 'echo',
      description: 'Echo.',
      input: toolInput<{ say: string }>({
        jsonSchema: { type: 'object' },
        validate: (value) => {
          const say = (value as { say?: unknown }).say;
          return typeof say === 'string'
            ? { value: { say } }
            : {
                issues: [
                  { message: `say must be a string in ${JSON.stringify(value)}`, path: ['say'] },
                ],
              };
        },
      }),
      risk: 'read',
      invoke,
    };
    return tool;
  }

  test('a tool resolves a secret; the value is redacted from the result, its data and the ledger', async () => {
    const { calls, ledger } = recordingLedger();
    const redactor = createRedactor();
    const secrets = secretsFor({ API_KEY: 'vault-value-9' }, redactor);
    const binding = bind(
      echoTool(async ({ say }, ctx) => {
        const key = await ctx.secrets.get('API_KEY');
        return { text: `${say} with ${key} and ${token}`, data: { key, nested: [key] } };
      }),
      defaults(),
      ledger,
      redactor,
      secrets,
    );
    const result = await binding.invoke({ say: 'called' });
    expect(result).toEqual({
      text: `called with ${REDACTED} and ${REDACTED}`,
      data: { key: REDACTED, nested: [REDACTED] },
    });
    expect(calls[0]?.ended).toMatchObject({
      outcome: 'ok',
      text: `called with ${REDACTED} and ${REDACTED}`,
      data: { key: REDACTED, nested: [REDACTED] },
    });
  });

  test('a thrown error and validation issues are redacted; the raw arguments are kept', async () => {
    const { calls, ledger } = recordingLedger();
    const binding = bind(
      echoTool(async () => {
        throw new Error(`401 for ${token}`);
      }),
      defaults(),
      ledger,
    );
    expect((await binding.invoke({ say: 'x' })).text).toBe(`The tool failed: 401 for ${REDACTED}`);
    expect(calls[0]?.ended?.text).toBe(`The tool failed: 401 for ${REDACTED}`);

    // The validator echoes the arguments into its message; the issue is redacted.
    const invalid = await binding.invoke({ say: 1, note: token });
    const echoed = `say must be a string in {"say":1,"note":"${REDACTED}"}`;
    expect(invalid.text).toBe(
      `Invalid arguments for 'echo'; nothing ran. Fix these and call it again:\n- say: ${echoed}`,
    );
    expect(calls[1]?.ended).toMatchObject({
      outcome: 'invalid',
      issues: [{ message: echoed, path: 'say' }],
      args: { say: 1, note: token },
    });
    expect(calls[1]?.args).toEqual({ say: 1, note: token });
  });

  test('a secret that is not configured fails the call, naming the secret', async () => {
    const { calls, ledger } = recordingLedger();
    const binding = bind(
      echoTool(async (_, ctx) => ({ text: await ctx.secrets.get('NOPE') })),
      defaults(),
      ledger,
    );
    expect(await binding.invoke({ say: 'x' })).toEqual({
      text: "The tool failed: secret 'NOPE' is not configured",
      isError: true,
    });
    expect(calls[0]?.ended?.outcome).toBe('failed');
  });

  test('the result is redacted before the cap, and the ledger keeps the redacted length', async () => {
    const { calls, ledger } = recordingLedger();
    const binding = bind(
      echoTool(async () => ({ text: `${token} ${'x'.repeat(5000)}` })),
      defaults(),
      ledger,
    );
    const result = await binding.invoke({ say: 'x' });
    expect(result.text.startsWith(`${REDACTED} xxx`)).toBe(true);
    expect(result.text).toContain(`… (${REDACTED.length + 5001} chars)`);
    expect(calls[0]?.ended?.text).toBe(`${REDACTED} ${'x'.repeat(5000)}`);
  });
});
