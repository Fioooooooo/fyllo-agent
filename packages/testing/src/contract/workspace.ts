import { shortNameFor, type TicketInfo, type WorkspaceProvider } from '@fyllo-agent/core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

/** One provider for one test, with whatever it needs on disk. */
export interface WorkspaceUnderTest {
  provider: WorkspaceProvider;
  /** Called after the test. */
  cleanup?(): Promise<void>;
}

/**
 * The contract every `WorkspaceProvider` must pass (design 02, "Workspace"): the lifecycle the
 * framework relies on. Call it in a test file of the provider's package:
 *
 *   workspaceContract('gitWorkspace', async () => ({ provider: gitWorkspace({ … }), cleanup }));
 *
 * What the provider's tools do is its own package's tests.
 */
export function workspaceContract(name: string, create: () => Promise<WorkspaceUnderTest>): void {
  describe(`${name}: WorkspaceProvider contract`, () => {
    let under: WorkspaceUnderTest;
    let provider: WorkspaceProvider;
    const signal = () => new AbortController().signal;

    beforeEach(async () => {
      under = await create();
      provider = under.provider;
    });
    afterEach(async () => {
      await under.cleanup?.();
    });

    test('kind is a non-empty string; tools have valid, unique names', () => {
      expect(typeof provider.kind).toBe('string');
      expect(provider.kind.trim()).not.toBe('');
      const names = (provider.tools ?? []).map((t) => t.name);
      for (const n of names) expect(n).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(new Set(names).size).toBe(names.length);
    });

    test('prepare returns a usable handle', async () => {
      const handle = await provider.prepare(ticket('a'), signal());
      expect(typeof handle.id).toBe('string');
      expect(handle.id).not.toBe('');
      expect(typeof handle.describe).toBe('string');
      expect(typeof handle.env).toBe('object');
      if (handle.cwd !== undefined) expect(typeof handle.cwd).toBe('string');
    });

    test('prepare is idempotent per ticket; tickets get their own workspace', async () => {
      const first = await provider.prepare(ticket('a'), signal());
      const again = await provider.prepare(ticket('a'), signal());
      expect(again.id).toBe(first.id);
      expect(again.cwd).toBe(first.cwd);
      const other = await provider.prepare(ticket('b'), signal());
      expect(other.id).not.toBe(first.id);
    });

    test('release of a workspace that was never prepared succeeds', async () => {
      await provider.release(ticket('never'), 'destroy');
      await provider.release(ticket('never'), 'keep');
    });

    test('release is idempotent, in both modes', async () => {
      await provider.prepare(ticket('a'), signal());
      await provider.release(ticket('a'), 'keep');
      await provider.release(ticket('a'), 'keep');
      await provider.release(ticket('a'), 'destroy');
      await provider.release(ticket('a'), 'destroy');
    });

    test('after keep, prepare returns the kept workspace', async () => {
      const first = await provider.prepare(ticket('a'), signal());
      await provider.release(ticket('a'), 'keep');
      const again = await provider.prepare(ticket('a'), signal());
      expect(again.id).toBe(first.id);
    });

    test('after destroy, prepare makes the workspace again', async () => {
      await provider.prepare(ticket('a'), signal());
      await provider.release(ticket('a'), 'destroy');
      const again = await provider.prepare(ticket('a'), signal());
      expect(typeof again.id).toBe('string');
      await provider.release(ticket('a'), 'destroy');
    });

    test('releasing one ticket leaves another alone', async () => {
      const b = await provider.prepare(ticket('b'), signal());
      await provider.prepare(ticket('a'), signal());
      await provider.release(ticket('a'), 'destroy');
      expect((await provider.prepare(ticket('b'), signal())).id).toBe(b.id);
    });
  });
}

/** A ticket as the framework passes it; `key` makes the id and short name. */
function ticket(key: string): TicketInfo {
  const id = `01CONTRACT${key.toUpperCase().padStart(6, '0')}`;
  const title = `Contract ticket ${key}`;
  return {
    id,
    title,
    shortName: shortNameFor('contract', title, id),
    playbook: 'contract',
    playbookVersion: 1,
    stage: 'working',
    status: 'open',
    data: {},
  };
}
