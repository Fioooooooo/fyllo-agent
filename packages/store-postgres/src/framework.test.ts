// The engine on postgresStore (PGlite): an echo ticket end to end, then a restart that recovers it.
import { allowlistGate, createFramework } from '@fyllo-agent/core';
import { cliSource, echoPlaybook, fakeRuntime, type Turn } from '@fyllo-agent/testing';
import { afterAll, expect, test } from 'vitest';
import { pgliteDatabase } from './__tests__/pglite-pool.js';
import { postgresStore } from './postgres-store.js';

const lite = await pgliteDatabase();
afterAll(() => lite.close());

test('echo on Postgres, across a restart', async () => {
  const cli = cliSource();
  const engine = (scripts: Turn[][]) => {
    const runtime = fakeRuntime({ scripts });
    const store = postgresStore({ pool: lite.pool(), schema: 'engine' });
    const fyllo = createFramework({
      store,
      runtime,
      sources: [cli],
      gate: allowlistGate({ cli: { humans: ['me'] } }),
      playbooks: [echoPlaybook],
      lease: { ttlMs: 200 },
    });
    const settle = async () => {
      for (let i = 0; i < 100; i++) {
        await fyllo.settle();
        if (!runtime.busy()) return;
        await runtime.settle();
      }
    };
    return { fyllo, store, runtime, settle };
  };
  const echo: Turn = [
    {
      tool: 'report',
      args: {
        state: 'ready',
        stage: 'echoed',
        summary: 'Echoed',
        message: 'hello',
        evidence: [{ name: 'echo_text', kind: 'text', value: 'hello' }],
      },
    },
  ];
  const first = engine([[echo]]);
  await first.fyllo.start();
  await cli.say('!echo hello', { id: 'cli:pg-1' });
  await first.settle();
  await first.fyllo.stop();
  await first.store.close();
  expect(cli.sent.map((m) => m.text)).toEqual(['hello']);

  let note = '';
  const second = engine([
    [
      (view) => {
        note = JSON.parse(view.messages[1]?.text ?? '{}').input?.text ?? '';
        return [{ tool: 'report', args: { state: 'progress', stage: 'done', summary: 'Done' } }];
      },
    ],
  ]);
  await second.fyllo.start();
  await cli.say('thanks', { id: 'cli:pg-2' });
  await second.settle();
  expect(note).toContain('The host restarted while you were waiting.');
  const [ticket] = await second.store.transaction(async (tx) => tx.tickets.listOpen());
  expect(ticket).toBeUndefined();
  expect(await second.fyllo.disposition('cli:pg-2')).toMatchObject({ ownedBy: expect.any(String) });
  expect(cli.sent.map((m) => m.text)).toEqual(['hello']);
  await second.fyllo.stop();
  await second.store.close();
});
