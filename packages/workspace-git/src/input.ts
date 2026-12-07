import { type ToolInput, type ToolInputIssue, toolInput } from '@fyllo-agent/core';

/** One field of a tool's input object. */
export interface Field {
  type: 'string' | 'integer' | 'boolean';
  description: string;
  required?: boolean;
  /** For integers. */
  minimum?: number;
  maximum?: number;
  /** For strings: must not be empty. */
  nonEmpty?: boolean;
  /** A relative path inside the workspace; the validated value is normalized (`a/./b` → `a/b`). */
  path?: boolean;
}

/**
 * A tool input for a flat object of fields: the JSON Schema the model sees and the validation
 * behind it, built from one description so the two agree.
 */
export function objectInput<A>(fields: Record<string, Field>): ToolInput<A> {
  const properties: Record<string, unknown> = {};
  for (const [name, f] of Object.entries(fields)) {
    properties[name] = {
      type: f.type,
      description: f.description,
      ...(f.minimum !== undefined ? { minimum: f.minimum } : {}),
      ...(f.maximum !== undefined ? { maximum: f.maximum } : {}),
      ...(f.nonEmpty ? { minLength: 1 } : {}),
    };
  }
  const required = Object.entries(fields)
    .filter(([, f]) => f.required)
    .map(([name]) => name);

  return toolInput<A>({
    jsonSchema: {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: false,
    },
    validate(value) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return { issues: [{ message: 'must be an object' }] };
      }
      const issues: ToolInputIssue[] = [];
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value)) {
        if (!(key in fields)) issues.push({ message: 'is not a known field', path: [key] });
      }
      for (const [name, f] of Object.entries(fields)) {
        const v = (value as Record<string, unknown>)[name];
        if (v === undefined || v === null) {
          if (f.required) issues.push({ message: 'is required', path: [name] });
          continue;
        }
        const problem = check(f, v);
        if (problem) {
          issues.push({ message: problem, path: [name] });
          continue;
        }
        out[name] = f.path ? confine(v as string) : v;
      }
      return issues.length > 0 ? { issues } : { value: out as A };
    },
  });
}

function check(f: Field, v: unknown): string | undefined {
  switch (f.type) {
    case 'string':
      if (typeof v !== 'string') return 'must be a string';
      if (f.nonEmpty && v === '') return 'must not be empty';
      if (f.path && confine(v) === undefined) {
        return 'must be a relative path inside the workspace, e.g. src/app.ts';
      }
      return undefined;
    case 'boolean':
      return typeof v === 'boolean' ? undefined : 'must be true or false';
    case 'integer':
      if (typeof v !== 'number' || !Number.isInteger(v)) return 'must be an integer';
      if (f.minimum !== undefined && v < f.minimum) return `must be at least ${f.minimum}`;
      if (f.maximum !== undefined && v > f.maximum) return `must be at most ${f.maximum}`;
      return undefined;
  }
}

/**
 * `a/./b/` → `a/b`; `.` and `''` → `.` (the workspace itself). `undefined` for an absolute path,
 * a backslash, a NUL, or a `..` part: paths stay inside the workspace by their text before
 * their real location is checked on disk.
 */
export function confine(path: string): string | undefined {
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) return undefined;
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') return undefined;
    parts.push(part);
  }
  return parts.length > 0 ? parts.join('/') : '.';
}
