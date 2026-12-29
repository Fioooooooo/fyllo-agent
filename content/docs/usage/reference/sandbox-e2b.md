# @fyllo-agent/sandbox-e2b

`e2bSandbox` is a `SandboxBackend` on [E2B](https://e2b.dev) and on clouds compatible with the E2B SDK. Install `@fyllo-agent/sandbox-e2b` alongside `@fyllo-agent/core`, and combine it with a Workspace through `withSandbox` from `@fyllo-agent/core` ([Sandbox](core/workspace.md#sandbox)).

```ts
/** One cloud sandbox per Ticket, on E2B or a cloud compatible with the E2B SDK. */
export function e2bSandbox(options: E2bSandboxOptions): SandboxBackend;

export interface E2bSandboxOptions {
  /** The API key of E2B or of the compatible cloud. */
  apiKey: string;
  /** The template to start a Sandbox from. */
  template: string;
  /** The cloud's domain, without `https://`. Default: `e2b.app`. */
  domain?: string;
  /** How long a Sandbox runs after its last use before it pauses. Default: 5 minutes. */
  timeoutMs?: number;
  /** Both are off by default. temporaryFile puts the private key itself in the sandbox. */
  credentials?: { https?: 'egress'; ssh?: 'temporaryFile' };
}
```

## Example

```ts
import { withSandbox } from '@fyllo-agent/core';
import { e2bSandbox } from '@fyllo-agent/sandbox-e2b';
import { gitWorkspace } from '@fyllo-agent/workspace-git';

const git = gitWorkspace({ root: './git', repository: 'https://github.com/acme/shop.git' });
const backend = e2bSandbox({ apiKey: process.env.E2B_API_KEY as string, template: 'base' });
const provider = withSandbox(backend, git, { kind: 'git' });
```

## Credentials

Enable only the methods your host tools use. E2B implements [`withCredentials`](core/workspace.md#credentials-for-one-operation) even when both methods are off. A request for a disabled method returns `notStarted` without calling `use`. This does not change how `gitWorkspace` fetches or pushes.

```ts
import { e2bSandbox } from '@fyllo-agent/sandbox-e2b';

const backend = e2bSandbox({
  apiKey: process.env.E2B_API_KEY as string,
  template: 'base',
  credentials: { https: 'egress' },
});
```

**HTTPS Basic.** Use a trusted DNS host on port 443. The rule applies to the whole host, not a repository. The cloud must support [randomized placeholders](https://docs.e2b.dev/secrets/inject#randomized-placeholders) and [network updates](https://docs.e2b.dev/network/internet-access#updating-network-settings-on-a-running-sandbox). Clients must trust the proxy CA. The backend stores the encoded Basic value in a temporary E2B Secret. Only a single matching `Authorization` header gets the real value at egress. Other processes with the placeholder can also use it.

**Network ownership.** Enable HTTPS only when this backend is the sole manager of the sandbox's outbound network policy. It creates sandboxes with default internet access. It installs just the header rule with `updateNetwork({ rules })`, so other hosts remain reachable. Cleanup resets egress with `updateNetwork({})`. Both calls replace the whole policy. Do not enable HTTPS on a cloud that needs custom restrictions, DNS servers, a proxy or other rules to survive these updates.

**SSH.** Set `credentials: { ssh: 'temporaryFile' }` only if the entire sandbox can be trusted with the private key. The backend stages it outside `work/` in a private directory (0700) with file mode 0600. It needs `mkdir`, `chmod` and `rm`. Other processes running as the same user can copy the key. Removing the file cannot revoke copies.

Prefer a deploy key scoped to one repository over a personal key. Grant write access only for pushes. Use a key without a passphrase: the non-interactive command cannot answer a passphrase prompt.

**Cancellation.** During setup, cancellation stops the next step. A remote write already in progress has its own 10-second deadline. The backend waits for it to finish or time out before cleanup.

**Cleanup.** The backend resumes a paused sandbox before resetting egress or removing the SSH key directory. Each cleanup step has its own 10-second deadline. HTTPS retries a failed reset once within that deadline, then attempts to destroy the Secret even if the reset failed. If the cloud refused to create the Secret, there is nothing to delete. If the outcome is unknown, the backend attempts deletion by the unique name and reports `failed` unless it can confirm deletion. Check both `operation` and `cleanup`.

**Recovery.** On every `acquire` of an existing sandbox, including after an engine restart, the backend waits for earlier credential operations and their cleanup. With SSH enabled, it removes reserved `.fyllo-ssh-*` directories next to `work/`. With HTTPS enabled, it resets egress. It attempts both enabled steps and rejects `acquire` if either fails. A host crash can still leave a Secret in E2B: resetting egress removes the rule, not the Secret. Inside `use`, use the current handle rather than waiting for another `acquire` or `release('keep')` on the same sandbox.

## Choosing a cloud

Set `domain` to the domain that the cloud's documentation gives for `E2B_DOMAIN`, and use that cloud's API key and template. The SDK reaches the cloud's API at `https://api.<domain>`.

The cloud must support these SDK features: listing sandboxes by metadata, `connect`, pausing a sandbox, and pausing at the time limit.

## The template

- It needs `sh` and `setsid` (from `util-linux` or BusyBox).
- [`workspace-git`](workspace-git.md) also needs `git` and `grep`.
- Commands run as the template's default user, with the template's environment.

## `e2bSandbox`

- **Finding the sandbox:** the metadata entry `fyllo-ticket` holds the Ticket's id, so a restarted engine finds the sandbox again. The cloud's list can lag by a few seconds, so the backend also remembers the ids in memory. Use one `e2bSandbox` per engine.
- **Layout:** the Sandbox root is `work/` in the template's working directory.
- **`acquire`:** connect to the Ticket's sandbox, which resumes a paused one, or create one from `template` when there is none or it was deleted.
- **Time limit:** each call resumes a paused sandbox and moves its time limit to at least `timeoutMs` from now. `exec` adds the command's own `timeoutMs`, so the sandbox does not pause while a command runs. Keep the sum below the longest run time your cloud plan allows.
- **`exec`:** the command runs in its own process group. When it exits, what it left running is killed. At the time limit or on abort, the group gets `SIGTERM`, then `SIGKILL` 2 s later.
- **Exit codes:** a command that a signal ended reports the shell's exit code, 128 plus the signal's number, with `signal: null`. Only a command stopped by the time limit or an abort reports `exitCode: null` and its signal.
- **Output:** cut like `localSandbox`'s, at [`SANDBOX_OUTPUT_MAX`](sandbox-local.md).
- **`release('destroy')`:** delete the sandbox. **`release('keep')`:** wait for earlier credential requests and their cleanup, then pause the sandbox. The cloud may charge for a paused sandbox, and Fyllo never deletes it.
