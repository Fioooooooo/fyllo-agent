# `@fyllo-agent/testing` reference

```bash
pnpm add -D @fyllo-agent/testing
```

Test helpers for Fyllo applications: run your Sources, playbooks and Gate end to end without tokens. See [Testing your application](../testing.md) for a full walkthrough.

## `memoryStore(): MemoryStore`

A `Store` in memory. Transactions run one at a time and roll back when the function throws. Documents are copied on read and write.

```ts
import { memoryStore } from '@fyllo-agent/testing';

const store = memoryStore();
// … run the framework …
const { triggers, threads, tickets, decisions, effects } = store.snapshot();
```

`snapshot()` returns copies of everything stored, for assertions. `effects` is in queue order and includes parked rows (`dueAt: null`, with `lastError`).
