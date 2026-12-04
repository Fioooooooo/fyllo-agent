import { describe, expect, test } from 'vitest';
import type { Logger } from '../spi/logger.js';
import {
  createRedactor,
  REDACTED,
  redactionProblems,
  secretsFor,
  secretsProblems,
  TOKEN_PATTERNS,
} from './redact.js';

// Token-shaped strings are built at runtime, so the repository holds none.
const fake = {
  github: `ghp_${'a1B2'.repeat(9)}`,
  githubApp: `ghs_${'Zy9x'.repeat(9)}`,
  githubPat: `github_pat_${'11ABCDEFG0'.repeat(3)}_${'x'.repeat(40)}`,
  openai: `sk-proj-${'Ab3_'.repeat(8)}`,
  anthropic: `sk-ant-api03-${'Qw7-'.repeat(10)}`,
  aws: `AKIA${'Z7Q2'.repeat(4)}`,
  slack: `xoxb-${'1234567890'}-${'abcDEF123456'}`,
  google: `AIza${'Sy0_-aB'.repeat(5)}`,
  stripe: `sk_live_${'4eC39HqLyjWDarjtT1zdp7dc'}`,
  jwt: `eyJ${'hbGciOiJIUzI1'}.eyJ${'zdWIiOiIxMjM0'}.${'SflKxwRJSMeKKF2QT4fwpM'}`,
};

function warnings() {
  const seen: { message: string; fields?: Record<string, unknown> }[] = [];
  const log: Logger = {
    debug() {},
    info() {},
    warn(message, fields) {
      seen.push(fields ? { message, fields } : { message });
    },
    error() {},
  };
  return { seen, log };
}

describe('token patterns', () => {
  test.each(Object.entries(fake))('redacts a %s token in text', (_, token) => {
    const redactor = createRedactor();
    expect(redactor.scan(`token=${token} end`)).toEqual({
      text: `token=${REDACTED} end`,
      matches: 1,
    });
  });

  test('a PEM private key block, also one cut off before its end', () => {
    const redactor = createRedactor();
    const begin = ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ');
    const end = ['-----END', 'RSA PRIVATE KEY-----'].join(' ');
    expect(redactor.text(`key:\n${begin}\nMIIEow\nAAAA\n${end}\nafter`)).toBe(
      `key:\n${REDACTED}\nafter`,
    );
    expect(redactor.text(`key:\n${begin}\nMIIEow…`)).toBe(`key:\n${REDACTED}`);
  });

  test('keeps the header name and the URL user; redacts only the credential', () => {
    const redactor = createRedactor();
    expect(redactor.text('curl -H "Authorization: Bearer abc.def-123" https://x')).toBe(
      `curl -H "Authorization: Bearer ${REDACTED}" https://x`,
    );
    expect(redactor.text("authorization='token s3cretvalue'")).toBe(
      `authorization='token ${REDACTED}'`,
    );
    expect(redactor.text('origin https://x-access-token:hunter2hunter2@github.com/o/r.git')).toBe(
      `origin https://x-access-token:${REDACTED}@github.com/o/r.git`,
    );
    expect(redactor.text('postgres://fyllo:pw-12345@db:5432/fyllo')).toBe(
      `postgres://fyllo:${REDACTED}@db:5432/fyllo`,
    );
  });

  test('leaves ordinary text alone', () => {
    const redactor = createRedactor();
    const text =
      'Fixed the task-runner (see https://github.com/o/r/pull/12, http://localhost:8080/x). Authorization is required; sk-1 is short.';
    expect(redactor.scan(text)).toEqual({ text, matches: 0 });
  });

  test('every built-in pattern is global and has a name', () => {
    for (const { name, pattern } of TOKEN_PATTERNS) {
      expect(name).toMatch(/^[a-z_]+$/);
      expect(pattern.flags).toContain('g');
    }
  });
});

describe('known values', () => {
  test('redacts a value in its plain, URL-encoded and JSON-escaped forms', () => {
    const redactor = createRedactor();
    const value = 'p@ss "word"/42';
    redactor.add(value, 'DB_PASSWORD');
    expect(redactor.text(`plain ${value}`)).toBe(`plain ${REDACTED}`);
    expect(redactor.text(`url ${encodeURIComponent(value)}`)).toBe(`url ${REDACTED}`);
    expect(redactor.text(JSON.stringify({ password: value }))).toBe(`{"password":"${REDACTED}"}`);
  });

  test('a value that contains another is redacted whole', () => {
    const redactor = createRedactor({ values: ['abcdefgh', 'abcdefgh-ijkl'] });
    expect(redactor.scan('x abcdefgh-ijkl y abcdefgh')).toEqual({
      text: `x ${REDACTED} y ${REDACTED}`,
      matches: 2,
    });
  });

  test('values added later are redacted from then on', () => {
    const redactor = createRedactor();
    expect(redactor.text('the key is k3y-material')).toBe('the key is k3y-material');
    redactor.add('k3y-material', 'KEY');
    expect(redactor.text('the key is k3y-material')).toBe(`the key is ${REDACTED}`);
  });

  test('a value under 8 characters is not matched, and the warning names it once', () => {
    const { seen, log } = warnings();
    const redactor = createRedactor({}, log);
    redactor.add('admin', 'ADMIN_USER');
    redactor.add('admin', 'ADMIN_USER');
    expect(redactor.text('admin logged in')).toBe('admin logged in');
    expect(seen).toEqual([
      {
        message: 'secret too short to redact',
        fields: { secret: 'ADMIN_USER', minLength: 8 },
      },
    ]);
  });

  test('a value inside the marker is ignored, so redaction stays stable', () => {
    const redactor = createRedactor({ values: ['REDACTED'] });
    expect(redactor.text('REDACTED')).toBe('REDACTED');
  });
});

describe('redactor', () => {
  test('redacting twice changes nothing and counts nothing', () => {
    const redactor = createRedactor({ values: ['value-one-1'] });
    const once = redactor.text(
      `value-one-1 ${fake.github} Authorization: Bearer abc123 https://u:pw123@h`,
    );
    expect(redactor.scan(once)).toEqual({ text: once, matches: 0 });
  });

  test('application patterns; a named group keep stays', () => {
    const redactor = createRedactor({ patterns: [/acme_[a-z0-9]{12}/, /(?<keep>pin=)\d{4}/i] });
    expect(redactor.text('acme_0123456789ab PIN=1234')).toBe(`${REDACTED} PIN=${REDACTED}`);
    expect(redactor.text('acme_0123456789ab and acme_ba9876543210')).toBe(
      `${REDACTED} and ${REDACTED}`,
    );
  });

  test('deep: strings in arrays and plain objects; other values as they are', () => {
    const redactor = createRedactor({ values: ['value-one-1'] });
    const at = new Date('2026-12-04T00:00:00Z');
    expect(
      redactor.deep({ a: ['x value-one-1', 3, null, { b: fake.githubApp }], at, ok: true }),
    ).toEqual({ a: [`x ${REDACTED}`, 3, null, { b: REDACTED }], at, ok: true });
  });
});

describe('startup checks', () => {
  test('refuses a pattern that matches the empty string, and non-strings', () => {
    expect(
      redactionProblems({
        values: ['ok-value-1', 3 as unknown as string],
        patterns: [/x*/g, 'abc' as unknown as RegExp, /fine/],
      }),
    ).toEqual([
      'redact.values[1] is not a string',
      'redact.patterns[0] (/x*/g) matches the empty string',
      'redact.patterns[1] is not a RegExp',
    ]);
  });

  test('secrets must be a resolver or a record of strings', () => {
    expect(secretsProblems(undefined)).toEqual([]);
    expect(secretsProblems({ get: async () => 'x' })).toEqual([]);
    expect(secretsProblems({ A: 'x', B: 2 })).toEqual(["secret 'B' is not a string"]);
    expect(secretsProblems('x')).toEqual([
      'secrets must be a SecretResolver ({ get(name) }) or a record of names and values',
    ]);
  });
});

describe('secretsFor', () => {
  test('a record: its values are redacted from the start; an unknown name is an error', async () => {
    const redactor = createRedactor();
    const secrets = secretsFor({ API_KEY: 'key-value-123' }, redactor);
    expect(redactor.text('key-value-123')).toBe(REDACTED);
    expect(await secrets.get('API_KEY')).toBe('key-value-123');
    await expect(secrets.get('OTHER')).rejects.toThrow("secret 'OTHER' is not configured");
  });

  test('a resolver: a value is redacted once a tool resolved it', async () => {
    const redactor = createRedactor();
    const secrets = secretsFor(
      { get: async (name: string) => (name === 'TOKEN' ? 'vault-value-9' : '') },
      redactor,
    );
    expect(redactor.text('vault-value-9')).toBe('vault-value-9');
    expect(await secrets.get('TOKEN')).toBe('vault-value-9');
    expect(redactor.text('vault-value-9')).toBe(REDACTED);
    await expect(secrets.get('MISSING')).rejects.toThrow("secret 'MISSING' is not configured");
  });

  test('no secrets: every name is an error', async () => {
    await expect(secretsFor(undefined, createRedactor()).get('X')).rejects.toThrow(
      "secret 'X' is not configured",
    );
  });
});
