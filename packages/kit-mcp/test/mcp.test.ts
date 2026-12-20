import { fileURLToPath } from 'node:url';
import { createHarness, echoPlaybook, toolContext } from '@fyllo-agent/testing';
import { expect, test } from 'vitest';
import { mcpServer } from '../src/index.js';

const transport = {
  command: process.execPath,
  args: ['fixture-server.js'],
  cwd: fileURLToPath(new URL('.', import.meta.url)),
  env: { EXPLICIT: 'visible' },
};
const options = { name: 'shop', transport, risk: { 'trace.query': 'read' as const } };

test('stdio tool mapping, process environment and close', async () => {
  const kit = await mcpServer({ ...options, instructions: true, include: ['trace.query'] });
  expect(kit.instructions).toBe('Read traces first.');
  expect(kit.tools.map((t) => [t.name, t.risk])).toEqual([['shop_trace_query', 'read']]);
  const [tool] = kit.tools;
  if (!tool) throw new Error('missing trace tool');
  const result = await tool.invoke({ order: 'bad' }, toolContext());
  expect(result).toMatchObject({
    isError: true,
    text: 'trace.query\nvisible\n[image content omitted]',
    data: { vars: ['EXPLICIT', 'PATH'] },
  });
  await kit.close();
  expect(() => process.kill((result.data as { pid: number }).pid, 0)).toThrow();
  await expect(tool.invoke({}, toolContext())).rejects.toThrow();
});

test('default policy denies an unmapped tool despite readOnlyHint', async () => {
  const kit = await mcpServer(options);
  expect(kit.instructions).toBeUndefined();
  expect(kit.tools[1]?.risk).toBe('irreversible');
  const h = await createHarness({
    playbooks: [{ ...echoPlaybook, kits: [kit] }],
    scripts: [[[{ tool: 'shop_erase', args: {} }]]],
  });
  await h.say('!echo hi');
  await h.stop();
  await kit.close();
  expect(h.store.snapshot().tickets[0]?.toolCalls).toMatchObject([
    { tool: 'shop_erase', risk: 'irreversible', outcome: 'denied' },
  ]);
});

test('rejects collisions after mapping and names over 64 characters', async () => {
  await expect(
    mcpServer({ ...options, transport: { ...transport, args: [...transport.args, 'collision'] } }),
  ).rejects.toThrow('Duplicate MCP tool name: shop_trace_query');
  await expect(mcpServer({ ...options, name: 'a'.repeat(64) })).rejects.toThrow('64 characters');
});
