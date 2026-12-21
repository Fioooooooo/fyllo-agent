# @fyllo-agent/kit-markdown

Install `@fyllo-agent/kit-markdown` alongside `@fyllo-agent/core`. Await setup before `createFramework` and put the result in [`Playbook.kits`](../writing-a-playbook.md#kits).

```ts
import { markdownKnowledge } from '@fyllo-agent/kit-markdown';

const shopDocs = await markdownKnowledge({ name: 'shop', dir: './knowledge/shop' });
```

## API

```ts
export function markdownKnowledge(options: {
  /** Prefix of the tool name: `<name>_docs_read`. */
  name: string;
  /** A directory with `index.md` and any other documents. */
  dir: string;
  /** Heading of the instructions. Default: `<name> knowledge`. */
  title?: string;
}): Promise<WorkerKit>;

/** A document under `root`, or the sorted list of files under a directory (no dotfiles). */
export function readDocument(root: string, path: string): Promise<ToolResult>;
```

Write `index.md` first: its text becomes the instructions, and setup fails without it. `shop_docs_read({ path })` reads a document as it is now. Omit `path`, or give a directory, to list its files recursively, sorted and without dotfiles. A path that leaves the collection, also through a symlink, is a tool error. Core caps long results and gives a `read` pointer. `readDocument` is the reader behind the tool; `@fyllo-agent/kit-skills` uses it too.
