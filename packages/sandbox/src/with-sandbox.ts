import type { WorkspaceProvider } from '@fyllo-agent/core/spi';
import type { SandboxBackend, SandboxedWorkspace } from './index.js';
export function withSandbox(
  backend: SandboxBackend,
  workspace: SandboxedWorkspace,
  { kind }: { kind: string },
): WorkspaceProvider {
  return {
    kind,
    ...(workspace.tools ? { tools: workspace.tools } : {}),
    async prepare(ticket, signal) {
      const sandbox = await backend.acquire(ticket, signal);
      const handle = await workspace.prepare(ticket, { sandbox, signal });
      return { ...handle, sandbox };
    },
    async release(ticket, mode) {
      await workspace.release(ticket, mode);
      await backend.release(ticket, mode);
    },
  };
}
