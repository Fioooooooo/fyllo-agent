# @fyllo-agent/workspace-git

A `SandboxedWorkspace` for one or more Git repositories. Git runs inside the Sandbox and talks directly to the remote.

```ts
import { withSandbox } from '@fyllo-agent/core';
import { localSandbox } from '@fyllo-agent/sandbox-local';
import { gitWorkspace } from '@fyllo-agent/workspace-git';

const git = gitWorkspace({
  resolve: () => ({ repositories: { app: { url: 'https://git.example.com/app.git' } } }),
});
const provider = withSandbox(localSandbox({ root: './sandboxes' }), git, { kind: 'git' });
```

Pass `workspaces: [provider]` to `createFyllo` and set `workspace: 'git'` in the Playbook. Preparation creates `repos/`. Workers use `workspace_git` to clone on demand, fetch, switch branches and push HEAD, and `workspace_exec` for Shell commands.

The Sandbox needs Git, `/bin/sh`, POSIX file utilities and access to the Git server. SSH also needs an SSH client and trusted host keys. For private repositories choose a backend with `Sandbox.withCredentials`. `localSandbox` runs as the host user, without isolation or credential bindings. Use it only for trusted work.

[Configuration, tools and isolation](../../content/docs/usage/reference/workspace-git.md) · [Sandbox SPI](../../content/docs/design/02-spi.md#sandbox)
