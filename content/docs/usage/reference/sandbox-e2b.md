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
  /** Off by default. HTTPS owns egress. SSH writes the private key into the sandbox. */
  credentials?: readonly ('https' | 'ssh')[];
}
```

## Example

```ts
import { withSandbox } from '@fyllo-agent/core';
import { e2bSandbox } from '@fyllo-agent/sandbox-e2b';
import { gitWorkspace } from '@fyllo-agent/workspace-git';

const git = gitWorkspace({
  resolve: () => ({ repositories: { app: { url: 'https://github.com/acme/shop.git' } } }),
});
const backend = e2bSandbox({ apiKey: process.env.E2B_API_KEY as string, template: 'base' });
const provider = withSandbox(backend, git, { kind: 'git' });
```

## Credentials

List only the methods your host tools use. Omit `credentials` to disable both, or set `credentials: ['https', 'ssh']` to enable both. E2B implements [`withCredentials`](core/workspace.md#credentials-for-one-operation) even when both are off. Disabled methods return `notStarted`. `gitWorkspace` requests a binding only when the selected repository has credentials and Git needs the remote.

```ts
import { e2bSandbox } from '@fyllo-agent/sandbox-e2b';

const backend = e2bSandbox({
  apiKey: process.env.E2B_API_KEY as string,
  template: 'base',
  credentials: ['https'],
});
```

**HTTPS Basic.** Pass `new URL(url).origin` for a trusted DNS host on port 443. The rule applies to the whole host, not a repository. The cloud must support [randomized placeholders](https://docs.e2b.dev/secrets/inject#randomized-placeholders) and [network updates](https://docs.e2b.dev/network/internet-access#updating-network-settings-on-a-running-sandbox). Clients must trust the proxy CA. The backend stores the encoded Basic value in a temporary E2B Secret. Only a single matching `Authorization` header gets the real value at egress. Other processes with the placeholder can also use it.

**Network ownership.** Enable HTTPS only when this backend is the sole manager of the sandbox's outbound network policy. It creates sandboxes with default internet access. It installs just the header rule with `updateNetwork({ rules })`, so other hosts remain reachable. Cleanup resets egress with `updateNetwork({})`. Both calls replace the whole policy. Do not enable HTTPS on a cloud that needs custom restrictions, DNS servers, a proxy or other rules to survive these updates.

**SSH.** Set `credentials: ['ssh']` only if the entire sandbox can be trusted with the private key. The backend stages it outside `work/` in a private directory (0700) with file mode 0600. It needs `mkdir`, `chmod` and `rm`. Other processes running as the same user can copy the key. Removing the file cannot revoke copies.

Prefer a deploy key scoped to one repository over a personal key. Grant write access only for pushes. Use a key without a passphrase: the non-interactive command cannot answer a passphrase prompt.

**Cancellation.** During setup, cancellation stops the next step. A remote write already in progress has its own 10-second deadline. The backend waits for it to finish or time out before cleanup.

**Cleanup.** The backend resumes a paused sandbox before resetting egress or removing the SSH key directory. Each step gets 10 seconds. HTTPS retries a failed reset once within that deadline, then attempts to delete the Secret by its unique name even if the reset failed. A missing Secret counts as deleted. A late create can still leave an unused Secret after deletion.

**Recovery.** Use one backend per sandbox. On reconnect, including after a restart, `acquire` waits for earlier credential operations and their cleanup. It removes reserved `.fyllo-ssh-*` directories next to `work/` for SSH and resets egress for HTTPS. It attempts each enabled step and rejects if any fails. Resetting egress cannot delete a Secret left behind by a host crash.

Inside `use`, run commands on the current handle. Waiting for another `withCredentials`, `acquire` or `release('keep')` on the same sandbox would deadlock.

## Choosing a cloud

Set `domain` to the domain that the cloud's documentation gives for `E2B_DOMAIN`, and use that cloud's API key and template. The SDK reaches the cloud's API at `https://api.<domain>`.

The cloud must support these SDK features: listing sandboxes by metadata, `connect`, pausing a sandbox, and pausing at the time limit.

## The template

- It needs `sh` and `setsid` (from `util-linux` or BusyBox).
- [`workspace-git`](workspace-git.md) also needs Git, POSIX file tools and network access to the Git server. For SSH, install an SSH client and its trusted host keys.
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
