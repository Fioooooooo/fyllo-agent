// Compatibility with a real schema library: Zod 4 (a dev dependency; core has no runtime one).
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { recordingLedger } from '../__tests__/fixtures.js';
import { silentLogger } from '../spi/logger.js';
import type { ToolDefinition } from '../spi/tools.js';
import { createRedactor, secretsFor } from './redact.js';
import { bindTool, prepareTools } from './tools.js';

const input = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'owner/name'),
  labels: z.array(z.string().min(1)).default([]),
  limit: z.number().int().min(1).max(50).default(10),
  since: z
    .string()
    .transform((s) => new Date(s))
    .optional(),
});

function searchTool(seen: unknown[] = []): ToolDefinition<z.output<typeof input>> {
  return {
    name: 'issues_search',
    description: 'Search issues.',
    input,
    risk: 'read',
    async invoke(args) {
      seen.push(args);
      return { text: `searched ${args.repo}` };
    },
  };
}

function bound(tool: ToolDefinition) {
  const { tools, problems } = prepareTools([tool], []);
  expect(problems).toEqual([]);
  const prepared = tools.get(tool.name);
  if (!prepared) throw new Error('not prepared');
  const actions = {
    read: 'auto',
    draft: 'auto',
    reversible: 'deny',
    irreversible: 'deny',
  } as const;
  return {
    prepared,
    binding: bindTool(prepared, {
      ticketId: 't1',
      ledger: recordingLedger().ledger,
      ticket: async () => ({
        id: 't1',
        title: 't',
        shortName: 'p-t-t1',
        playbook: 'p',
        playbookVersion: 1,
        stage: 's',
        status: 'open',
        data: {},
      }),
      actions: () => actions,
      log: silentLogger,
      secrets: secretsFor({}, createRedactor()),
      sources: {
        read: async (resource: string) => ({ resource, error: 'not_found' as const, message: '' }),
      },
      redactor: createRedactor(),
    }),
  };
}

describe('Zod 4 inputs', () => {
  test('the model sees the input side: defaults optional, a transform by what it accepts', () => {
    const { prepared } = bound(searchTool());
    const schema = prepared.inputSchema as {
      $schema: string;
      properties: Record<string, { type?: string }>;
      required: string[];
    };
    expect(schema.$schema).toBe('http://json-schema.org/draft-07/schema#');
    expect(schema.required).toEqual(['repo']);
    expect(schema.properties.since?.type).toBe('string');
    expect(schema.properties.limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 50 });
  });

  test('issues come back with paths and messages', async () => {
    const seen: unknown[] = [];
    const { binding } = bound(searchTool(seen));
    const result = await binding.invoke({ repo: 'nope', labels: ['ok', ''], limit: 99 });
    expect(result.isError).toBe(true);
    const lines = result.text.split('\n').slice(1);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('- repo: owner/name');
    expect(lines[1]).toMatch(/^- labels\[1\]: /);
    expect(lines[2]).toMatch(/^- limit: /);
    expect(seen).toEqual([]);
  });

  test('invoke gets the parsed value: defaults filled, transforms applied', async () => {
    const seen: unknown[] = [];
    const { binding } = bound(searchTool(seen));
    expect(await binding.invoke({ repo: 'acme/app', since: '2026-12-01T00:00:00Z' })).toEqual({
      text: 'searched acme/app',
    });
    expect(seen).toEqual([
      { repo: 'acme/app', labels: [], limit: 10, since: new Date('2026-12-01T00:00:00Z') },
    ]);
  });

  test('a custom check is left out of the schema but still enforced', async () => {
    const even = z.object({ n: z.number().refine((n) => n % 2 === 0, 'must be even') });
    const { prepared, binding } = bound({ ...searchTool(), input: even } as ToolDefinition);
    expect(prepared.inputSchema).toMatchObject({ properties: { n: { type: 'number' } } });
    expect((await binding.invoke({ n: 3 })).text).toContain('- n: must be even');
  });

  test('an input that cannot be converted refuses startup, naming the tool', () => {
    const tool = { ...searchTool(), name: 'events_since', input: z.object({ at: z.date() }) };
    const { problems } = prepareTools([tool as ToolDefinition], []);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^tool 'events_since': input can't be converted to JSON Schema: /);
  });
});
