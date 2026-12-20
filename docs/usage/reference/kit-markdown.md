# @fyllo-agent/kit-markdown

Install `@fyllo-agent/kit-markdown` alongside `@fyllo-agent/core`. Await setup before `createFramework` and put the result in [`Playbook.kits`](../writing-a-playbook.md#kits).

```ts
import { markdownKnowledge } from '@fyllo-agent/kit-markdown';

const shopDocs = await markdownKnowledge({ name: 'shop', dir: './knowledge/shop' });
```

## API

```ts
export function markdownKnowledge(options: {
  /** Prefix of the tool name: `<name>_docs_read`. Matches `^[a-z0-9_]{1,40}$`. */
  name: string;
  /** A directory with `index.md` and any other documents. */
  dir: string;
  /** Heading of the instructions. Default: `<name> knowledge`. */
  title?: string;
  /** `index.md` larger than this throws. Default 8,000 characters. */
  maxIndexChars?: number;
}): Promise<WorkerKit>;
```

Write `index.md` first. Its UTF-8 text becomes the initial instructions; a missing or oversized index fails setup. The read tool `shop_docs_read({ path })` reads current UTF-8 content. Omit `path` or give a directory to list up to 1,000 regular files recursively, sorted and excluding dotfiles. Absolute paths, `..` segments, symlinks escaping the collection, missing files and NUL-containing documents are refused. Core caps long results and supplies a `read` pointer.
