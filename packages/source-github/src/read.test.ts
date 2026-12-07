// Reading through the GitHub Source (design 06, "Resources"): refs, the issue now, comments
// paged across GitHub's pages, one comment, and what is not part of the Thread.
import {
  allowlistGate,
  createFramework,
  loopRuntime,
  type ModelMessage,
  type PageRequest,
  type ResourcePage,
  silentLogger,
} from '@fyllo-agent/core';
import { memoryStore, scriptedModel } from '@fyllo-agent/testing';
import { describe, expect, test } from 'vitest';
import { githubSource } from './github-source.js';
import { commentsWindow, parseRef } from './resources.js';
import { fakeGitHub } from './testing/index.js';

const REPO = 'acme/app';

function setup() {
  let ms = Date.parse('2026-12-01T09:00:00Z');
  const clock = () => new Date(ms);
  const gh = fakeGitHub({ clock });
  const source = githubSource({
    id: 'gh',
    repos: [REPO],
    auth: { token: 'test-token' },
    fetch: gh.fetch,
    baseUrl: gh.baseUrl,
    clock,
    pollIntervalMs: 3_600_000,
    writeIntervalMs: 0,
  });
  const read = (ref: string, page: PageRequest = {}) =>
    (source.read as NonNullable<typeof source.read>)(ref, page, {
      signal: new AbortController().signal,
    }) as Promise<(ResourcePage & Record<string, unknown>) | null>;
  const advance = (s: number) => {
    ms += s * 1000;
  };
  return { gh, source, read, advance };
}

describe('refs', () => {
  test('parseRef: the issue, its comments, one comment; anything else is not a ref', () => {
    expect(parseRef('acme/app#12')).toEqual({ repo: 'acme/app', number: 12, part: 'issue' });
    expect(parseRef('acme/app#12/comments')).toMatchObject({ part: 'comments' });
    expect(parseRef('acme/app#12/comment/99')).toEqual({
      repo: 'acme/app',
      number: 12,
      part: 'comment',
      comment: 99,
    });
    for (const ref of [
      'acme/app',
      'acme/app#0',
      'acme/app#12/',
      'acme/app#12/comment/',
      'a#1',
      'acme/app#1/events',
    ]) {
      expect(parseRef(ref)).toBeUndefined();
    }
  });

  test('threadOf: the issue Thread of a configured repository, in its configured spelling', () => {
    const { source } = setup();
    const threadOf = source.threadOf as NonNullable<typeof source.threadOf>;
    expect(threadOf('acme/app#12')).toBe('gh:acme/app#12');
    expect(threadOf('Acme/App#12/comment/5')).toBe('gh:acme/app#12');
    expect(threadOf('acme/app#12/comments')).toBe('gh:acme/app#12');
    expect(threadOf('other/repo#12')).toBeUndefined();
    expect(threadOf('nonsense')).toBeUndefined();
  });

  test('commentsWindow: the latest page by default, and the GitHub pages that hold it', () => {
    expect(commentsWindow(130, {})).toEqual({ offset: 110, limit: 20, end: 130, pages: [2] });
    expect(commentsWindow(130, { offset: 90, limit: 20 })).toMatchObject({
      end: 110,
      pages: [1, 2],
    });
    expect(commentsWindow(130, { offset: 0, limit: 999 })).toMatchObject({
      limit: 50,
      end: 50,
      pages: [1],
    });
    expect(commentsWindow(0, {})).toEqual({ offset: 0, limit: 20, end: 0, pages: [] });
    expect(commentsWindow(5, { offset: 9 })).toMatchObject({ offset: 5, end: 5, pages: [] });
  });
});

describe('githubSource: read', () => {
  test('the issue as it is now: an edited body, labels, assignees, comment count', async () => {
    const { gh, read } = setup();
    const n = gh.openIssue(REPO, {
      title: 'Login fails',
      body: 'old body',
      author: 'alice',
      labels: ['bug'],
    });
    gh.comment(REPO, n, 'bob', 'me too');
    gh.editIssue(REPO, n, { body: 'Steps: open /login, press enter.' });
    gh.assign(REPO, n, 'carol');
    const page = await read(`${REPO}#${n}`);
    const [header, body] = String(page?.text).split('\n\n');
    expect(JSON.parse(header as string)).toEqual({
      number: n,
      title: 'Login fails',
      state: 'open',
      labels: ['bug'],
      assignees: ['carol'],
      author: 'alice (human)',
      created: '2026-12-01T09:00:00Z',
      updated: '2026-12-01T09:00:00Z',
      comments: 1,
      url: `https://github.test/${REPO}/issues/${n}`,
      read: { comments: `source/gh/${REPO}#${n}/comments` },
    });
    expect(body).toBe('Steps: open /login, press enter.');
    expect(await read(`${REPO}#${n}`, { offset: 10, limit: 5 })).toMatchObject({
      offset: 10,
      text: String(page?.text).slice(10, 15),
      next: 15,
    });
  });

  test('comments: the latest page, then any window across GitHub pages of 100', async () => {
    const { gh, read } = setup();
    const n = gh.openIssue(REPO, { title: 'Busy' });
    const ids = Array.from({ length: 130 }, (_, i) =>
      gh.comment(REPO, n, i % 2 ? 'bob' : 'fyllo-bot', i === 3 ? 'x'.repeat(400) : `comment ${i}`),
    );
    const latest = await read(`${REPO}#${n}/comments`);
    expect(latest).toMatchObject({ offset: 110, total: 130 });
    expect(latest).not.toHaveProperty('next');
    const items = latest?.items as Record<string, unknown>[];
    expect(items.map((i) => i.text)).toEqual(
      Array.from({ length: 20 }, (_, i) => `comment ${110 + i}`),
    );
    expect(items[1]).toEqual({
      id: String(ids[111]),
      at: new Date('2026-12-01T09:00:00Z'),
      from: 'bob (human)',
      kind: 'comment',
      text: 'comment 111',
      read: `source/gh/${REPO}#${n}/comment/${ids[111]}`,
    });

    const before = gh.requests.length;
    const across = await read(`${REPO}#${n}/comments`, { offset: 90, limit: 20 });
    expect(((across?.items ?? []) as { text: string }[]).map((i) => i.text)).toEqual(
      Array.from({ length: 20 }, (_, i) => `comment ${90 + i}`),
    );
    expect(across).toMatchObject({ offset: 90, total: 130, next: 110 });
    expect(gh.requests.slice(before).map((r) => `${r.path} ${r.query.page ?? ''}`)).toEqual([
      `/repos/${REPO}/issues/${n} `,
      `/repos/${REPO}/issues/${n}/comments 1`,
      `/repos/${REPO}/issues/${n}/comments 2`,
    ]);

    const first = await read(`${REPO}#${n}/comments`, { offset: 0, limit: 5 });
    expect(((first?.items ?? []) as { text: string }[])[3]?.text).toBe(
      `${'x'.repeat(300)}… (400 chars)`,
    );
  });

  test('one comment now, without the hidden marker; one from another issue is not part of it', async () => {
    const { gh, read, advance } = setup();
    const n = gh.openIssue(REPO, { title: 'A' });
    const other = gh.openIssue(REPO, { title: 'B' });
    const mine = gh.comment(REPO, n, 'fyllo-bot', 'Fixed in #3.\n\n<!-- fyllo:message:m1 -->');
    const theirs = gh.comment(REPO, other, 'bob', 'elsewhere');
    advance(60);
    gh.editComment(REPO, mine, 'Fixed in #4.\n\n<!-- fyllo:message:m1 -->');
    const page = await read(`${REPO}#${n}/comment/${mine}`);
    const [header, body] = String(page?.text).split('\n\n');
    expect(JSON.parse(header as string)).toMatchObject({
      id: mine,
      author: 'fyllo-bot (human)',
      created: '2026-12-01T09:00:00Z',
      updated: '2026-12-01T09:01:00Z',
      read: { issue: `source/gh/${REPO}#${n}` },
    });
    expect(body).toBe('Fixed in #4.');
    expect((await read(`${REPO}#${n}/comments`))?.items).toMatchObject([
      { kind: 'comment (edited)', text: 'Fixed in #4.' },
    ]);
    expect(await read(`${REPO}#${n}/comment/${theirs}`)).toBeNull();
  });

  test('a missing issue or comment is null; other failures throw', async () => {
    const { gh, read } = setup();
    const n = gh.openIssue(REPO, { title: 'A' });
    expect(await read(`${REPO}#999`)).toBeNull();
    expect(await read(`${REPO}#${n}/comment/123456`)).toBeNull();
    expect(await read('other/repo#1')).toBeNull();
    gh.fail({ path: `/repos/${REPO}/issues/${n}`, status: 502 });
    await expect(read(`${REPO}#${n}`)).rejects.toThrow('GitHub 502');
  });
});

describe('a worker reads its issue through the GitHub Source', () => {
  test('the edited body from the source pointer; another issue is not found', async () => {
    let ms = Date.parse('2026-12-01T09:00:00Z');
    const clock = () => new Date(ms);
    const gh = fakeGitHub({ clock });
    const github = githubSource({
      repos: [REPO],
      auth: { token: 'test-token' },
      fetch: gh.fetch,
      baseUrl: gh.baseUrl,
      clock,
      pollIntervalMs: 3_600_000,
      writeIntervalMs: 0,
    });
    const elsewhere = gh.openIssue(REPO, { title: 'Unrelated', body: 'private', author: 'bob' });
    const model = scriptedModel([
      (request) => {
        const card = JSON.parse(request.messages.find((m) => m.role === 'user')?.text ?? '{}');
        const pointer = card.threads[0].source as string;
        return {
          toolCalls: [
            { name: 'read', args: { resource: pointer } },
            { name: 'read', args: { resource: `${pointer}/comments` } },
            { name: 'read', args: { resource: `source/github/${REPO}#${elsewhere}` } },
          ],
        };
      },
      { text: 'Read.' },
    ]);
    const runtime = loopRuntime(model, { model: { provider: 'test', id: 'm' } });
    const fyllo = createFramework({
      store: memoryStore(),
      runtime,
      sources: [github],
      gate: allowlistGate({ github: { humans: ['alice'] } }),
      playbooks: [
        {
          id: 'triage',
          version: 1,
          description: 'Read a labelled issue',
          match: (t) => (t.kind === 'issue.labeled' ? 'start' : 'no'),
          mode: 'auto',
          priority: 'normal',
          instructions: 'Read the issue.',
          initialStage: 'reading',
          stages: {
            reading: { description: 'Read', next: ['done'] },
            done: { description: 'Done', next: [], terminal: 'done' },
          },
          communication: { ack: 'none', progress: 'none', maxWords: 50 },
        },
      ],
      clock,
      log: silentLogger,
    });
    await fyllo.start();
    ms += 10_000;
    const n = gh.openIssue(REPO, {
      title: 'Login fails',
      body: 'first draft',
      author: 'alice',
      labels: ['bug'],
    });
    gh.comment(REPO, n, 'alice', 'more detail');
    gh.comment(REPO, n, 'alice', 'y'.repeat(400));
    gh.editIssue(REPO, n, { body: 'Steps: open /login.' });
    await github.sync();
    for (let i = 0; i < 100; i++) {
      await fyllo.settle();
      if (!runtime.busy()) break;
      await runtime.idle();
    }
    await fyllo.stop();

    const results = (model.requests[1]?.messages ?? [])
      .filter((m): m is Extract<ModelMessage, { role: 'tool' }> => m.role === 'tool')
      .map((m) => JSON.parse(m.text));
    expect(results[0]).toMatchObject({ resource: `source/github/${REPO}#${n}` });
    expect(String(results[0].text)).toMatch(/\n\nSteps: open \/login\.$/);
    expect(results[1]).toMatchObject({
      total: 2,
      items: [
        { text: 'more detail', from: 'alice (human)' },
        { text: `${'y'.repeat(300)}… (400 chars)` },
      ],
    });
    expect(results[2]).toMatchObject({ error: 'not_found' });
    expect(gh.requests.some((r) => r.path === `/repos/${REPO}/issues/${elsewhere}`)).toBe(false);
  });
});
