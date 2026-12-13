// M1 "done when": kill the process mid-turn; on restart the ticket recovers with a recovery
// note and nothing is sent twice. A real process on a real SQLite file, killed with SIGKILL.
// The child runs the TypeScript sources through scripts/source-hooks.mjs, without a build.
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { Ticket } from '@fyllo-agent/core';
import { decodeDocument } from '@fyllo-agent/core/spi';
import { afterEach, expect, test } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const child = fileURLToPath(new URL('./helpers/crash-child.ts', import.meta.url));

let dir: string | undefined;
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children) c.kill('SIGKILL');
  children.length = 0;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** Starts the child; resolves with its stdout once `until` appears in it (or it exits). */
function run(args: string[], until: string): Promise<{ out: string; process: ChildProcess }> {
  const p = spawn(process.execPath, ['--import', './scripts/source-hooks.mjs', child, ...args], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(p);
  let out = '';
  let err = '';
  return new Promise((resolve, reject) => {
    p.stdout?.on('data', (d) => {
      out += d;
      if (out.includes(until)) resolve({ out, process: p });
    });
    p.stderr?.on('data', (d) => {
      err += d;
    });
    p.on('exit', (code, signal) => {
      if (out.includes(until)) resolve({ out, process: p });
      else reject(new Error(`child exited (${code ?? signal}) before ${until}:\n${out}\n${err}`));
    });
  });
}

const exit = (p: ChildProcess) =>
  p.exitCode !== null || p.signalCode !== null
    ? Promise.resolve()
    : new Promise((resolve) => p.once('exit', resolve));

// The recovering process also checks that a standby waiting in `start()` stays alive: it
// waits out the killed process's lease with nothing else keeping Node running.
test('SIGKILL mid-turn: the ticket recovers with a note and each message is sent once', async () => {
  dir = mkdtempSync(join(tmpdir(), 'fyllo-crash-'));
  const db = join(dir, 'fyllo.db');
  const outbox = join(dir, 'outbox.jsonl');

  const first = await run([db, 'crash', outbox], 'SENT');
  first.process.kill('SIGKILL');
  await exit(first.process);

  const second = await run([db, 'recover', outbox], 'DONE');
  await exit(second.process);

  // Each message id reached the Source exactly once.
  const sent = readFileSync(outbox, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  expect(sent.map((m) => m.text)).toEqual(['hello']);

  // The recovered turn: the assignment card, then the recovery note.
  const inputs = JSON.parse(/^INPUTS (.*)$/m.exec(second.out)?.[1] ?? '[]');
  expect(inputs.map((m: { input?: { kind: string } }) => m.input?.kind ?? 'card')).toEqual([
    'card',
    'recovery',
  ]);
  expect(inputs[1].input.text).toContain('The host restarted during your turn.');
  expect(inputs[1].input.text).toContain('- to cli:main: "hello"');

  const raw = new DatabaseSync(db);
  const tickets = raw
    .prepare('select doc from ticket_doc')
    .all()
    .map((r) => decodeDocument(String(r.doc)) as Ticket);
  const effects = raw.prepare('select count(*) as n from effect').get();
  raw.close();
  expect(tickets).toHaveLength(1);
  expect(tickets[0]).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(tickets[0]?.assignments.map((a) => a.endReason)).toEqual(['host_restart', 'ticket_ended']);
  expect(tickets[0]?.messages.map((m) => m.status)).toEqual(['sent']);
  expect(effects).toEqual({ n: 0 });
}, 30_000);
