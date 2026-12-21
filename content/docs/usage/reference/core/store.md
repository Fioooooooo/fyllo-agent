# Store

[Core reference](../core.md) · `@fyllo-agent/core/spi`

`KeyValue` is the interface behind [Source state](source.md). `LeaseBackend` supplies atomic claim and release operations to `holdLease`, which returns a `HeldLease` for fencing. `Disposable` comes from `@fyllo-agent/core`.

## Transactions and leases

```ts
interface Store {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;   // serializable; all or nothing
  acquireLease(name: string, options: LeaseOptions): Promise<Lease>;
  close(): Promise<void>;
}
interface LeaseOptions { owner: string; ttlMs: number; signal?: AbortSignal }
interface Lease extends Disposable { readonly name: string; readonly owner: string; readonly lost: Promise<void> }

interface Tx {
  triggers: Repo<TriggerId, Trigger>;
  threads: Repo<ThreadRef, Thread>;
  tickets: TicketRepo;
  decisions: DecisionRepo;
  dispositions: Repo<TriggerId, DispositionRecord>;               // the disposition log
  effects: EffectQueue;
  kv: KeyValue;                                                    // small values by key (Source state)
  toolCalls: Repo<string, ToolCall>;                               // full tool call records, id '<ticketId>/<n>'
}
interface Repo<K extends string, T extends { id: K }> { get(id: K): Promise<T | undefined>; put(doc: T): Promise<void> }
interface DecisionRepo extends Repo<string, Decision> {
  list(query?: DecisionQuery): Promise<Decision[]>;                // newest first: at desc, id desc
}
interface DecisionQuery { playbook?: string }
interface TicketRepo extends Repo<TicketId, Ticket> {
  listOpen(): Promise<Ticket[]>;                                   // status 'open', oldest first
}
interface EffectQueue {
  enqueue(effects: Effect[], now: Date): Promise<void>;           // upsert by (kind, key), see below
  due(now: Date, limit: number): Promise<StoredEffect[]>;          // seq order; head-of-line per orderKey
  nextDueAt(): Promise<Date | null>;                               // earliest dueAt, parked rows excluded
  parked(limit: number): Promise<StoredEffect[]>;                  // rows with dueAt null
  complete(effect: StoredEffect): Promise<void>;                   // delete unless the generation changed
  fail(effect: StoredEffect, error: string, retryAt: Date | null): Promise<void>;   // attempts+1; null parks
  postpone(effect: StoredEffect, until: Date): Promise<void>;      // reschedule, attempts unchanged
}
```

**Rules every store keeps.** The contract suite in `@fyllo-agent/testing/contract` checks all of them.

- **Documents** are JSON values plus `Date`s. Encode them with `encodeDocument(doc)` and decode with `decodeDocument(json)`, both exported from `@fyllo-agent/core/spi`; Dates are stored as `{ "$date": "<ISO>" }`. Nothing checks other values.
- **Decision list.** `list` filters by `playbook` and orders by `at` then `id`, both descending. Index `at` so it stays fast as decisions pile up.
- **Key-value.** `kv` values are documents, encoded like the rest; a value written in a transaction that rolls back is gone.
- **Effect queue.** Re-enqueueing an existing `(kind, key)` keeps its place (`seq`), replaces the payload, bumps `generation`, resets `attempts` and `lastError`, and makes it due now, even if it was parked. `complete`, `fail` and `postpone` do nothing when the row's generation changed since it was read. A row waits while an earlier row with the same `orderKey` is waiting; a **parked** row (`dueAt: null`) does not hold its `orderKey`.
- **Lease.** `acquireLease` waits until the lease is free, expired, or already held by `owner`, then renews it every `ttlMs / 3`. Once another owner has taken it over, `lost` resolves and every transaction on this store handle fails with `LeaseLostError` (fencing). `dispose()` releases it. Implement it with `holdLease(name, options, backend, clock)` and `checkFence(leases, holder)` from `@fyllo-agent/core/spi`: you provide an atomic `claim` and a `release`.

Stores: `memoryStore()` in `@fyllo-agent/testing` for tests; `sqliteStore()` in [`@fyllo-agent/store-sqlite`](../store-sqlite.md) for running an application.
