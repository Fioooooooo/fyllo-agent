# Running in production

The current SQLite deployment has one active engine per Store. A standby can take over on the same machine. There is no panel, pause control, approval workflow or per-Ticket spending limit.

## Before starting

1. Create the parent directory of the [SQLite database](reference/store-sqlite.md). Keep the database, Git mirrors, checkout records and local Sandbox directories across process restarts. Configure a standby with the same paths, Source ids and Playbooks.
2. Use a dedicated bot identity and an explicit [Gate](reference/core/playbooks.md#gate). Start inferred work in [observe mode](writing-a-playbook.md#mode). An explicit request with a single `start` still runs: `observe` is not a dry run for all traffic.
3. Check the Worker's tools and execution environment. **`localSandbox` runs as the engine user, not in a container.** Only use it on a host where that user may safely expose its files and network access to Worker commands. See [isolation](reference/workspace-git.md#isolation). MCP stdio servers also run on the host.
4. Register secret values for [redaction](reference/core/tools.md#secrets-and-redaction). Restrict access to the Store and logs: raw Triggers and tool arguments are not redacted.
5. Before deploying changed Playbooks, check open Tickets with `store.transaction(tx => tx.tickets.listOpen())`. Preserve their ids and compatible stages. [Version numbers](writing-a-playbook.md#versioning) do not pin an old implementation.

## Start and stop

- Attach a handler to `fyllo.lost` before `await fyllo.start()`. If the lease is lost, exit and have the process supervisor restart the application. The old Store handle cannot commit after takeover.
- A standby waits in `start()` while another engine holds the lease. Calling `stop()` while it waits cancels the wait and rejects `start()`.
- On normal shutdown call `await fyllo.stop()` before closing application-owned resources such as MCP connections and `await store.close()`. Stopping the engine does not end open Tickets. Neither `stop()` nor `settle()` guarantees every model turn has finished. See [engine lifecycle](reference/core.md#createframeworkoptions).

## Diagnose an incident

| Symptom | Check |
|---|---|
| An event did not start work | [`fyllo.disposition(id)`](reference/core.md#diagnosing-a-trigger): an existing owner, Gate refusal, `would_accept`, pending `routing` or a Router failure (`unavailable`) |
| A reply did not arrive | Inspect `ticket.messages`, `effectFailures` and `store.transaction(tx => tx.effects.parked(20))`. Permanent failures are parked, not automatically retried. |
| A Worker did not relaunch after a restart | Check the last Assignment's `limit` and [Worker limits](writing-a-playbook.md#worker-limits). An idle Worker waits for the next Input unless there is already unread work. A Worker interrupted mid-turn relaunches immediately. See [recovery](reference/core.md#recovery-on-start). |
| A tool call was interrupted | Check the external system before repeating it. The ledger cannot tell whether the action took effect. A Git checkout comes back from the last push; see [Preparation and release](reference/workspace-git.md#preparation-and-release). |

Pass a Logger and an [Observer](reference/core.md#observer) to `createFramework`. Monitor `health` events, in particular `error` for parked effects and `degraded` after repeated transient failures. Use [SQLite online backup](reference/store-sqlite.md) rather than copying a running database file.
