// Documents are JSON values plus Dates (design 02, "Store"). Every store, including the
// in-memory one, round-trips documents through this codec.

const DATE_TAG = '$date';

/** Serializes a document to JSON. Dates become `{ "$date": "<ISO>" }`. */
export function encodeDocument(value: unknown): string {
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
