import { createHmac, generateKeyPairSync } from 'node:crypto';
import {
  allowlistGate,
  createFramework,
  definePlaybook,
  type KeyValue,
  type SourceContext,
  silentLogger,
  type TriggerInput,
} from '@fyllo-agent/core';
import { fakeRuntime, memoryStore } from '@fyllo-agent/testing';
import { describe, expect, test } from 'vitest';
import { type GitHubSourceOptions, githubSource, verifySignature } from './github-source.js';
import { type FakeGitHub, type FakeGitHubOptions, fakeGitHub } from './testing/index.js';

const REPO = 'acme/app';
const T0 = new Date('2026-12-01T09:00:00Z');

function clockAt(start = T0) {
  let ms = start.getTime();
  return {
    now: () => new Date(ms),
    advance: (s: number) => {
      ms += s * 1000;
    },
  };
}

function stubContext(state: Map<string, unknown> = new Map()) {
  const received: TriggerInput[] = [];
  const kv: KeyValue = {
    get: async <T>(k: string) => state.get(k) as T | undefined,
    set: async (k, v) => void state.set(k, structuredClone(v)),
    delete: async (k) => void state.delete(k),
  };
  const ctx: SourceContext = {
    async receive(t) {
      if (received.some((r) => r.id === t.id)) return 'duplicate';
      received.push(t);
      return 'accepted';
    },
    state: kv,
    log: silentLogger,
  };
  return { ctx, received, state };
}

function setup(
  overrides: Partial<GitHubSourceOptions> = {},
  fakeOptions: FakeGitHubOptions = {},
  clock = clockAt(),
) {
  const gh = fakeGitHub({ clock: clock.now, ...fakeOptions });
  const source = githubSource({
    id: 'gh',
    repos: [REPO],
    auth: { token: 'test-token' },
    fetch: gh.fetch,
    baseUrl: gh.baseUrl,
    clock: clock.now,
    pollIntervalMs: 3_600_000, // tests call sync() themselves
    writeIntervalMs: 0,
    ...overrides,
  });
  return { gh, source, clock, ...stubContext() };
}

const ids = (ts: TriggerInput[]) => ts.map((t) => `${t.kind} ${t.id}`);
const listCalls = (gh: FakeGitHub) =>
  gh.requests.filter((r) => r.path === `/repos/${REPO}/issues`).length;

describe('githubSource: polling', () => {
  test('only activity after the first start becomes Triggers, in order, without duplicates', async () => {
    const { gh, source, ctx, received, clock } = setup();
    gh.openIssue(REPO, { title: 'Old bug', labels: ['bug'] });
    clock.advance(10);
    await source.start(ctx);
    await source.sync();
    expect(received).toEqual([]);

    clock.advance(10);
    const n = gh.openIssue(REPO, { title: 'Login fails', body: 'Steps', labels: ['bug'] });
    clock.advance(1);
    gh.comment(REPO, n, 'dev', 'Also on Firefox');
    clock.advance(1);
    gh.label(REPO, n, 'p1', 'lead');
    clock.advance(1);
    gh.close(REPO, n, 'lead');
    clock.advance(1);
    gh.reopen(REPO, n, 'lead');
    await source.sync();
    // A label chosen at creation is a labeled event too, as on GitHub.
    expect(received.map((t) => `${t.kind} ${t.data?.label ?? ''}`.trim())).toEqual([
      'issue.opened',
      'issue.labeled bug',
      'issue.comment',
      'issue.labeled p1',
      'issue.closed',
      'issue.reopened',
    ]);
    expect(received[0]).toMatchObject({
      id: `gh:${REPO}#2`,
      threads: [`gh:${REPO}#2`],
      actor: { id: 'qa1', kind: 'human' },
      data: { repo: REPO, number: 2, labels: ['bug', 'p1'], state: 'open' },
      replyTo: [{ source: 'gh', target: `${REPO}#2` }],
    });

    // Activity on an issue opened before the first start still counts.
    clock.advance(5);
    gh.comment(REPO, 1, 'dev', 'Still broken');
    await source.sync();
    await source.sync();
    expect(received.slice(6).map((t) => t.kind)).toEqual(['issue.comment']);
    expect(new Set(received.map((t) => t.id)).size).toBe(received.length);
    await source.stop();
  });

  test('an idle poll is one conditional request answered 304', async () => {
    const { gh, source, ctx, clock } = setup();
    await source.start(ctx);
    clock.advance(10);
    gh.openIssue(REPO, { title: 'A bug' });
    await source.sync(); // moves the cursor
    await source.sync(); // same listing again: remembers its ETag
    const before = gh.requests.length;
    await source.sync();
    expect(gh.requests.slice(before).map((r) => `${r.method} ${r.path}`)).toEqual([
      `GET /repos/${REPO}/issues`,
    ]);
    expect(listCalls(gh)).toBeGreaterThan(1);
    await source.stop();
  });

  test("the agent's own activity, pull requests and other event types are skipped", async () => {
    const { gh, source, ctx, received, clock } = setup();
    await source.start(ctx);
    clock.advance(10);
    const n = gh.openIssue(REPO, { title: 'Bug' });
    gh.comment(REPO, n, 'fyllo-bot', 'I am the agent');
    gh.label(REPO, n, 'bug', 'fyllo-bot');
    gh.openIssue(REPO, { title: 'A PR', pullRequest: true });
    await source.sync();
    expect(ids(received)).toEqual([`issue.opened gh:${REPO}#1`]);
    await source.stop();
  });

  test('a mention of the agent addresses it; the default handle is the login', async () => {
    const { gh, source, ctx, received, clock } = setup();
    await source.start(ctx);
    clock.advance(10);
    const n = gh.openIssue(REPO, { title: 'Bug' });
    gh.comment(REPO, n, 'dev', '@fyllo-bot please look');
    gh.comment(REPO, n, 'dev', 'cc @fyllo-bots');
    await source.sync();
    expect(received.map((t) => t.addressed)).toEqual([null, 'mention', null]);
    await source.stop();
  });

  test('custom mention handles', async () => {
    const { gh, source, ctx, received, clock } = setup({ agent: { mentions: ['@fyllo'] } });
    await source.start(ctx);
    clock.advance(10);
    const n = gh.openIssue(REPO, { title: 'Bug' });
    gh.comment(REPO, n, 'dev', '@fyllo please look');
    await source.sync();
    expect(received.map((t) => t.addressed)).toEqual([null, 'mention']);
    await source.stop();
  });

  test('the cursor survives a restart; activity while stopped is picked up', async () => {
    const clock = clockAt();
    const first = setup({}, {}, clock);
    await first.source.start(first.ctx);
    clock.advance(10);
    first.gh.openIssue(REPO, { title: 'One' });
    await first.source.sync();
    await first.source.stop();

    clock.advance(3600);
    first.gh.openIssue(REPO, { title: 'Two' });
    const again = githubSource({
      id: 'gh',
      repos: [REPO],
      auth: { token: 'test-token' },
      fetch: first.gh.fetch,
      baseUrl: first.gh.baseUrl,
      clock: clock.now,
      pollIntervalMs: 3_600_000,
    });
    const second = stubContext(first.state);
    await again.start(second.ctx);
    await again.sync();
    expect(second.received.map((t) => t.id)).toContain(`gh:${REPO}#2`);
    expect(first.state.get(`repo/${REPO}`)).toMatchObject({ baseline: T0 });
    await again.stop();
  });

  test('backfillSince takes earlier activity on the first start', async () => {
    const { gh, source, ctx, received, clock } = setup({
      backfillSince: new Date(T0.getTime() - 3600_000),
    });
    gh.openIssue(REPO, { title: 'Earlier' });
    clock.advance(10);
    await source.start(ctx);
    await source.sync();
    expect(received.map((t) => t.kind)).toEqual(['issue.opened']);
    await source.stop();
  });

  test('pagination follows link headers', async () => {
    const { gh, source, ctx, received, clock } = setup({}, { maxPerPage: 2 });
    await source.start(ctx);
    clock.advance(10);
    const n = gh.openIssue(REPO, { title: 'Busy' });
    for (let i = 0; i < 5; i++) gh.comment(REPO, n, 'dev', `c${i}`);
    for (let i = 0; i < 3; i++) gh.openIssue(REPO, { title: `other ${i}` });
    await source.sync();
    expect(received.filter((t) => t.kind === 'issue.comment').map((t) => t.text)).toEqual([
      'c0',
      'c1',
      'c2',
      'c3',
      'c4',
    ]);
    expect(received.filter((t) => t.kind === 'issue.opened')).toHaveLength(4);
    await source.stop();
  });

  test('a failed poll changes nothing; the next one catches up', async () => {
    const { gh, source, ctx, received, clock } = setup();
    await source.start(ctx);
    clock.advance(10);
    gh.openIssue(REPO, { title: 'Bug' });
    gh.fail({ path: /\/events$/, status: 502 });
    await expect(source.sync()).rejects.toThrow('GitHub 502');
    await source.sync();
    expect(received.map((t) => t.kind)).toEqual(['issue.opened']);
    await source.stop();
  });

  test('bad credentials fail the start; repos must be owner/repo', async () => {
    const { source, ctx } = setup({ auth: { token: 'wrong' } });
    await expect(source.start(ctx)).rejects.toThrow(/github source 'gh': GitHub 401/);
    expect(() => githubSource({ repos: ['nope'], auth: { token: 'x' } })).toThrow('owner/repo');
  });
});

describe('githubSource: send', () => {
  const message = (id: string, target = `${REPO}#1`) => ({
    id,
    to: { source: 'gh', target },
    text: 'Fixed in #2',
  });

  test('posts a comment with a hidden marker; a repeated send finds it instead of posting', async () => {
    const { gh, source, ctx } = setup();
    gh.openIssue(REPO, { title: 'Bug' });
    await source.start(ctx);
    const first = await source.send(message('m1'));
    expect(first).toMatchObject({ ok: true });
    const posted = gh.comments(REPO, 1);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.body).toBe('Fixed in #2\n\n<!-- fyllo:message:m1 -->');
    expect(posted[0]?.user?.login).toBe('fyllo-bot');

    expect(await source.send(message('m1'))).toEqual(first);
    expect(gh.comments(REPO, 1)).toHaveLength(1);
    expect(gh.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
    await source.stop();
  });

  test('a marker in someone else’s comment does not count', async () => {
    const { gh, source, ctx } = setup();
    gh.openIssue(REPO, { title: 'Bug' });
    gh.comment(REPO, 1, 'mallory', 'x <!-- fyllo:message:m1 -->');
    await source.start(ctx);
    expect(await source.send(message('m1'))).toMatchObject({ ok: true });
    expect(gh.comments(REPO, 1)).toHaveLength(2);
    await source.stop();
  });

  test('failures map to retry, permanent or gone', async () => {
    const { gh, source, ctx } = setup();
    gh.openIssue(REPO, { title: 'Bug' });
    await source.start(ctx);
    const post = { method: 'POST', path: /\/comments$/ };
    gh.fail({ ...post, status: 429, headers: { 'retry-after': '30' } });
    expect(await source.send(message('a'))).toMatchObject({ ok: false, retry: true });
    gh.fail({ ...post, status: 403, headers: { 'x-ratelimit-remaining': '0' } });
    expect(await source.send(message('b'))).toMatchObject({ ok: false, retry: true });
    gh.fail({ ...post, status: 403, message: 'You have exceeded a secondary rate limit' });
    expect(await source.send(message('c'))).toMatchObject({ ok: false, retry: true });
    gh.fail({ ...post, status: 503 });
    expect(await source.send(message('d'))).toMatchObject({ ok: false, retry: true });
    gh.fail({ ...post, status: 403, message: 'Issue is locked' });
    expect(await source.send(message('e'))).toMatchObject({ ok: false, retry: false });
    gh.fail({ ...post, status: 422 });
    expect(await source.send(message('f'))).toMatchObject({ ok: false, retry: false });
    expect(await source.send(message('g', `${REPO}#99`))).toMatchObject({
      ok: false,
      retry: false,
      gone: true,
    });
    gh.fail({ path: /\/comments$/, status: 410 });
    expect(await source.send(message('h'))).toMatchObject({ ok: false, gone: true });
    expect(await source.send(message('i', 'not-a-target'))).toMatchObject({
      ok: false,
      retry: false,
    });
    expect(gh.comments(REPO, 1)).toEqual([]);
    await source.stop();
  });
});

describe('githubSource: webhooks', () => {
  const secret = 'It’s a Secret to Everybody';
  const sign = (body: string, key = secret) =>
    `sha256=${createHmac('sha256', key).update(body).digest('hex')}`;

  test("the signature check matches GitHub's documented test vector", () => {
    expect(
      verifySignature(
        "It's a Secret to Everybody",
        Buffer.from('Hello, World!'),
        'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17',
      ),
    ).toBe(true);
    expect(verifySignature('other', Buffer.from('Hello, World!'), 'sha256=00')).toBe(false);
    expect(verifySignature('x', Buffer.from('a'), undefined)).toBe(false);
  });

  test('a signed delivery nudges a sync of that issue at once', async () => {
    const { gh, source, ctx, received, clock } = setup({ webhookSecret: secret });
    await source.start(ctx);
    await source.sync();
    clock.advance(10);
    const n = gh.openIssue(REPO, { title: 'Bug', labels: ['bug'] });
    const body = JSON.stringify({
      action: 'opened',
      repository: { full_name: REPO },
      issue: { number: n },
    });
    const before = listCalls(gh);
    const res = await source.webhook({
      headers: { 'X-GitHub-Event': 'issues', 'X-Hub-Signature-256': sign(body) },
      body,
    });
    expect(res.status).toBe(202);
    await source.stop(); // waits for the nudge
    expect(received.map((t) => t.kind)).toEqual(['issue.opened', 'issue.labeled']);
    expect(received[0]?.id).toBe(`gh:${REPO}#1`);
    expect(listCalls(gh)).toBe(before); // no repository poll: only the one issue
  });

  test('refusals: no secret, bad signature; ping; other events and repos are ignored', async () => {
    const plain = setup();
    await plain.source.start(plain.ctx);
    expect((await plain.source.webhook({ headers: {}, body: '{}' })).status).toBe(404);
    await plain.source.stop();

    const { source, ctx } = setup({ webhookSecret: secret });
    await source.start(ctx);
    const hook = (event: string, payload: unknown, signature?: string) => {
      const body = JSON.stringify(payload);
      return source.webhook({
        headers: { 'x-github-event': event, 'x-hub-signature-256': signature ?? sign(body) },
        body: Buffer.from(body),
      });
    };
    expect((await hook('issues', {}, sign('{}', 'wrong'))).status).toBe(401);
    expect((await hook('issues', {}, 'sha1=abc')).status).toBe(401);
    expect((await hook('ping', { zen: 'hi' })).status).toBe(200);
    expect((await hook('push', {})).status).toBe(202);
    expect(
      (await hook('issues', { repository: { full_name: 'other/repo' }, issue: { number: 1 } }))
        .body,
    ).toBe('ignored');
    expect(
      (
        await hook('issue_comment', {
          repository: { full_name: REPO },
          issue: { number: 1, pull_request: {} },
        })
      ).body,
    ).toBe('ignored');
    expect((await hook('issues', { repository: { full_name: REPO } })).status).toBe(400);
    await source.stop();
    expect(
      (await hook('issues', { repository: { full_name: REPO }, issue: { number: 1 } })).status,
    ).toBe(503);
  });
});

describe('githubSource: GitHub App', () => {
  test('signs a JWT, uses an installation token, and acts as the bot user', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const clock = clockAt();
    const gh = fakeGitHub({
      clock: clock.now,
      app: { slug: 'fyllo', iss: 'Iv23client', publicKey, installationId: 42 },
    });
    const source = githubSource({
      id: 'gh',
      repos: [REPO],
      auth: {
        app: {
          clientId: 'Iv23client',
          privateKey: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
          installationId: 42,
        },
      },
      fetch: gh.fetch,
      baseUrl: gh.baseUrl,
      clock: clock.now,
      pollIntervalMs: 3_600_000,
      writeIntervalMs: 0,
    });
    const { ctx, received } = stubContext();
    await source.start(ctx);
    clock.advance(10);
    const n = gh.openIssue(REPO, { title: 'Bug' });
    gh.comment(REPO, n, 'dev', '@fyllo look');
    expect(
      await source.send({ id: 'm1', to: { source: 'gh', target: `${REPO}#${n}` }, text: 'On it' }),
    ).toMatchObject({ ok: true });
    await source.sync();
    expect(gh.comments(REPO, n).map((c) => c.user?.login)).toEqual(['dev', 'fyllo[bot]']);
    // The bot's own comment is dropped; '@fyllo' addresses it.
    expect(received.map((t) => [t.kind, t.addressed])).toEqual([
      ['issue.opened', null],
      ['issue.comment', 'mention'],
    ]);
    expect(gh.requests.filter((r) => r.path.endsWith('/access_tokens'))).toHaveLength(1);

    // The installation token is refreshed before it expires.
    clock.advance(56 * 60);
    await source.sync();
    expect(gh.requests.filter((r) => r.path.endsWith('/access_tokens'))).toHaveLength(2);
    await source.stop();
  });
});

describe('githubSource in a framework', () => {
  test('a labelled issue becomes a would_accept decision in observe mode', async () => {
    const clock = clockAt();
    const gh = fakeGitHub({ clock: clock.now });
    const source = githubSource({
      id: 'gh',
      repos: [REPO],
      auth: { token: 'test-token' },
      fetch: gh.fetch,
      baseUrl: gh.baseUrl,
      clock: clock.now,
      pollIntervalMs: 3_600_000,
    });
    const bugfix = definePlaybook({
      id: 'bugfix',
      version: 1,
      description: 'Fix a reported bug',
      match: (t) => (t.kind === 'issue.labeled' && t.data?.label === 'bug' ? 'start' : 'no'),
      mode: 'observe',
      priority: 'normal',
      instructions: 'Fix it.',
      initialStage: 'triage',
      stages: {
        triage: { description: 'Look', next: ['fixed'] },
        fixed: { description: 'Fixed', next: [], terminal: 'done' },
      },
      communication: { ack: 'none', progress: 'none', maxWords: 100 },
    });
    const fyllo = createFramework({
      store: memoryStore(),
      runtime: fakeRuntime(),
      sources: [source],
      gate: allowlistGate({ gh: { humans: ['qa1'] } }),
      playbooks: [bugfix],
      clock: clock.now,
    });
    await fyllo.start();
    clock.advance(10);
    gh.openIssue(REPO, { title: 'Login fails', labels: ['bug'] });
    gh.openIssue(REPO, { title: 'Question', labels: ['question'] });
    await source.sync();
    await fyllo.settle();
    const decisions = (await fyllo.decisions()).filter((d) => d.kind === 'would_accept');
    expect(decisions.map((d) => d.playbook)).toEqual(['bugfix']);
    const trigger = await fyllo.trigger(decisions[0]?.triggers[0] as `gh:${string}`);
    expect(trigger).toMatchObject({ kind: 'issue.labeled', data: { title: 'Login fails' } });
    // Both issue.opened and the 'question' label match nothing.
    expect((await fyllo.decisions()).filter((d) => d.kind === 'ignore')).toHaveLength(3);
    await fyllo.stop();
  });
});
