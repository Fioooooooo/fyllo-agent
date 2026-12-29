import type { Sandbox } from '@fyllo-agent/core/spi';
import { assert, expect } from 'vitest';

export const auth = { type: 'basic', username: 'alice', password: 'test-password' } as const;

// Use the same client against the local stand-in and a live HTTPS service. Keep only status codes.
export async function checkBasic(sandbox: Sandbox, origin: string, url: string, other?: string) {
  assert(sandbox.withCredentials);
  const signal = new AbortController().signal;
  const result = await sandbox.withCredentials(
    { type: 'https', origin, auth },
    { signal },
    async ({ authorization }) => {
      const codes = [];
      for (const headers of [
        [],
        [authorization],
        [authorization, authorization],
        [`${authorization}-wrong`],
      ]) {
        const args = headers.flatMap((_, i) => ['-H', `"Authorization: $H${i}"`]);
        const env = Object.fromEntries(headers.map((header, i) => [`H${i}`, header]));
        const command = `curl -qs -o /dev/null -w '%{http_code}' ${args.join(' ')} -- "$1"`;
        const response = await sandbox.exec(['sh', '-c', command, 'sh', url], {
          signal,
          env,
          timeoutMs: 15_000,
        });
        codes.push(response.output);
      }
      if (other) {
        const response = await sandbox.exec(
          ['curl', '-qs', '-o', '/dev/null', '-w', '%{http_code}', '--', other],
          { signal, timeoutMs: 15_000 },
        );
        expect(response.output).toBe('200');
      }
      return codes;
    },
  );
  expect(result).toEqual({
    operation: { status: 'returned', value: ['401', '200', '401', '401'] },
    cleanup: { status: 'completed' },
  });
}
