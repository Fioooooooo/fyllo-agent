import type { SandboxExecResult } from '@fyllo-agent/core/spi';

export const timeoutMs = 120_000;
export const remoteTimeoutMs = 600_000;

export function interruption(result: SandboxExecResult) {
  if (result.stopped === 'timeout') return 'Timed out';
  if (result.stopped === 'aborted') return 'Cancelled';
  if (result.signal) return `Terminated by ${result.signal}`;
}

export function status(result: SandboxExecResult) {
  return interruption(result) ?? `Exit code ${result.exitCode}`;
}

export function truncated(result: SandboxExecResult) {
  return result.totalChars !== result.output.length;
}
