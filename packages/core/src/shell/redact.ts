// Secret redaction (design 05, "Credentials"): known secret values and known token patterns
// become `[REDACTED]` in everything handed to a session, in stored tool call records and in
// outgoing messages.

import type { Logger } from '../spi/logger.js';
import type { SecretResolver } from '../spi/secrets.js';

/** What a redacted secret becomes. */
export const REDACTED = '[REDACTED]';

/** Shorter values are not matched: they would cut ordinary words out of text. */
export const MIN_SECRET_LENGTH = 8;

/**
 * A token format. The whole match is redacted, except a named group `keep`, which stays (the
 * header name in `Authorization: Bearer …`, the user in a URL).
 */
export interface TokenPattern {
  name: string;
  pattern: RegExp;
}

/** The token patterns the framework always redacts. */
export const TOKEN_PATTERNS: readonly TokenPattern[] = [
  {
    name: 'pem_private_key',
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*$)/g,
  },
  { name: 'github_token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_\w{22,255})/g },
  { name: 'api_key_sk', pattern: /\bsk-[A-Za-z0-9_-]{20,}/g },
  { name: 'aws_access_key_id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'slack_token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { name: 'google_api_key', pattern: /\bAIza[0-9A-Za-z_-]{35}/g },
  { name: 'stripe_live_key', pattern: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}/g },
  { name: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  {
    name: 'authorization_header',
    pattern: /(?<keep>\bauthorization["']?\s*[:=]\s*["']?(?:bearer|basic|token)\s+)[^\s"',;]+/gi,
  },
  {
    name: 'url_password',
    pattern: /(?<keep>\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/?#]+:)[^\s@/?#]+(?=@)/gi,
  },
];

export interface RedactionOptions {
  /** More values to redact, e.g. keys the application holds outside its secrets. */
  values?: string[];
  /** More token formats; a named group `keep` is not redacted. */
  patterns?: RegExp[];
}

/** Startup checks for `createFramework({ redact })`. */
export function redactionProblems(options: RedactionOptions | undefined): string[] {
  const problems: string[] = [];
  for (const [i, value] of (options?.values ?? []).entries()) {
    if (typeof value !== 'string') problems.push(`redact.values[${i}] is not a string`);
  }
  for (const [i, pattern] of (options?.patterns ?? []).entries()) {
    if (!(pattern instanceof RegExp)) {
      problems.push(`redact.patterns[${i}] is not a RegExp`);
    } else if (new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')).test('')) {
      problems.push(`redact.patterns[${i}] (${pattern}) matches the empty string`);
    }
  }
  return problems;
}

export interface Redactor {
  /** Redacts `value` from now on. `label` names it in the warning when it is too short. */
  add(value: string, label: string): void;
  /** `text` with every known secret replaced, and how many were found. */
  scan(text: string): { text: string; matches: number };
  /** `scan(text).text`. */
  text(text: string): string;
  /** Strings inside JSON values (arrays, plain objects) redacted; anything else kept as is. */
  deep<T>(value: T): T;
}

export function createRedactor(options: RedactionOptions = {}, log?: Logger): Redactor {
  const values = new Set<string>();
  const warned = new Set<string>();
  let valuePattern: RegExp | undefined;
  let stale = false;
  const patterns = [
    ...TOKEN_PATTERNS.map((p) => p.pattern),
    ...(options.patterns ?? []).map((p) =>
      p.flags.includes('g') ? p : new RegExp(p.source, `${p.flags}g`),
    ),
  ];

  const redactor: Redactor = {
    add(value, label) {
      if (typeof value !== 'string' || value === '') return;
      if (value.length < MIN_SECRET_LENGTH) {
        if (!warned.has(label)) {
          warned.add(label);
          log?.warn('secret too short to redact', { secret: label, minLength: MIN_SECRET_LENGTH });
        }
        return;
      }
      for (const form of forms(value)) {
        // A value inside the marker itself would make redaction change its own output.
        if (form.length < MIN_SECRET_LENGTH || REDACTED.includes(form) || values.has(form)) {
          continue;
        }
        values.add(form);
        stale = true;
      }
    },

    scan(text) {
      if (typeof text !== 'string' || text === '') return { text, matches: 0 };
      let matches = 0;
      let out = text;
      if (stale) {
        // Longest first, so a value that contains another is redacted whole.
        const sorted = [...values].sort((a, b) => b.length - a.length);
        valuePattern =
          sorted.length > 0 ? new RegExp(sorted.map(escapeRegExp).join('|'), 'g') : undefined;
        stale = false;
      }
      if (valuePattern) {
        out = out.replace(valuePattern, () => {
          matches += 1;
          return REDACTED;
        });
      }
      for (const pattern of patterns) {
        pattern.lastIndex = 0;
        out = out.replace(pattern, (match: string, ...rest: unknown[]) => {
          const groups = rest[rest.length - 1];
          const keep =
            typeof groups === 'object' && groups !== null
              ? ((groups as { keep?: string }).keep ?? '')
              : '';
          if (match.slice(keep.length) === REDACTED) return match;
          matches += 1;
          return keep + REDACTED;
        });
      }
      return { text: out, matches };
    },

    text(text) {
      return redactor.scan(text).text;
    },

    deep<T>(value: T): T {
      return redactDeep(value, redactor) as T;
    },
  };
  for (const [i, value] of (options.values ?? []).entries()) {
    redactor.add(value, `redact.values[${i}]`);
  }
  return redactor;
}

/** The value as it appears in text: plain, URL-encoded, and inside a JSON string. */
function forms(value: string): string[] {
  return [...new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])];
}

function redactDeep(value: unknown, redactor: Redactor): unknown {
  if (typeof value === 'string') return redactor.text(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, redactor));
  if (typeof value === 'object' && value !== null) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = redactDeep(item, redactor);
    return out;
  }
  return value;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * `ToolContext.secrets` over the application's secrets: every value it returns joins the
 * redactor. A record's values join at once, so they are redacted even before a tool asks.
 */
export function secretsFor(
  secrets: SecretResolver | Record<string, string> | undefined,
  redactor: Redactor,
): SecretResolver {
  if (secrets === undefined || !isResolver(secrets)) {
    const record = new Map(Object.entries(secrets ?? {}));
    for (const [name, value] of record) redactor.add(value, name);
    return {
      async get(name) {
        const value = record.get(name);
        if (typeof value !== 'string' || value === '') throw notConfigured(name);
        return value;
      },
    };
  }
  return {
    async get(name) {
      const value = await secrets.get(name);
      if (typeof value !== 'string' || value === '') throw notConfigured(name);
      redactor.add(value, name);
      return value;
    },
  };
}

/** Startup checks for `createFramework({ secrets })`. */
export function secretsProblems(secrets: unknown): string[] {
  if (secrets === undefined || isResolver(secrets)) return [];
  if (typeof secrets !== 'object' || secrets === null || Array.isArray(secrets)) {
    return ['secrets must be a SecretResolver ({ get(name) }) or a record of names and values'];
  }
  return Object.entries(secrets).flatMap(([name, value]) =>
    typeof value === 'string' ? [] : [`secret '${name}' is not a string`],
  );
}

function isResolver(secrets: unknown): secrets is SecretResolver {
  return typeof (secrets as Partial<SecretResolver> | null)?.get === 'function';
}

function notConfigured(name: string): Error {
  return new Error(`secret '${name}' is not configured`);
}
