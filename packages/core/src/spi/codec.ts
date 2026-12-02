// Documents are JSON values plus Dates (design 02, "Store"). Every store, including the
// in-memory one, round-trips documents through this codec, so all stores accept and refuse
// the same data.

const DATE_TAG = '$date';

/**
 * Returns why `value` can't be stored as a document, or `undefined` when it can. Allowed:
 * `null`, booleans, finite numbers, strings, valid Dates, arrays of allowed values, and plain
 * objects whose values are allowed or `undefined` (an `undefined` property is dropped).
 */
export function documentProblem(value: unknown, path = '$'): string | undefined {
  if (value === null) return undefined;
  switch (typeof value) {
    case 'boolean':
    case 'string':
      return undefined;
    case 'number':
      return Number.isFinite(value) ? undefined : `${path} is not a finite number`;
    case 'object':
      break;
    default:
      return `${path} is a ${typeof value}, which is not JSON`;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? `${path} is an invalid Date` : undefined;
  }
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      if (item === undefined) return `${path}[${i}] is undefined`;
      const problem = documentProblem(item, `${path}[${i}]`);
      if (problem) return problem;
    }
    return undefined;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return `${path} is a ${proto?.constructor?.name ?? 'non-plain object'}, not a plain object`;
  }
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === DATE_TAG) {
    return `${path} uses the reserved key '${DATE_TAG}'`;
  }
  for (const key of keys) {
    const item = (value as Record<string, unknown>)[key];
    if (item === undefined) continue;
    const problem = documentProblem(item, `${path}.${key}`);
    if (problem) return problem;
  }
  return undefined;
}

/** Serializes a document to JSON. Dates become `{ "$date": "<ISO>" }`. Throws on non-JSON data. */
export function encodeDocument(value: unknown): string {
  const problem = documentProblem(value);
  if (problem) throw new TypeError(`Not a storable document: ${problem}`);
  return JSON.stringify(value, function (this: Record<string, unknown>, key, v) {
    const raw = this[key];
    return raw instanceof Date ? { [DATE_TAG]: raw.toISOString() } : v;
  });
}

/** Parses a document written by `encodeDocument`, restoring Dates. */
export function decodeDocument<T>(json: string): T {
  return JSON.parse(json, (_key, v) => {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const keys = Object.keys(v);
      if (keys.length === 1 && keys[0] === DATE_TAG && typeof v[DATE_TAG] === 'string') {
        return new Date(v[DATE_TAG]);
      }
    }
    return v;
  }) as T;
}
