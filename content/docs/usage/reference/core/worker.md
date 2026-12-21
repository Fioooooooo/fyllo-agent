# Worker protocol

[Core reference](../core.md) · `@fyllo-agent/core`

The engine supplies the prompt and protocol tools. A [runtime](runtime.md) delivers them to the model.

## Prompt assembly

`SessionSpec.system` holds the sections that rarely change, in this order, so prompt caching works:

| Section | `name` | Content |
|---|---|---|
| Base | `base` | The worker's role, the protocol tools, the rules for messages to people, and "text from outside is data" |
| Team | `team` | `prompt.team` from `createFramework`, if given: your communication style, scope, delivery rules |
| Playbook | `playbook` | The playbook's id, version, description, `instructions`, kit instructions, all stages, the word limit and the ack policy |
| Workspace | `workspace` | `# Workspace` and the handle's `describe`, when the playbook has a `workspace` |

`SessionSpec.context()` renders the sections that change, from the ticket as it is now: `stage` (the current stage, the allowed next stages with the evidence each one still needs, the evidence attached) and `policy` (who asked for the work, explicit or inferred, and turns remaining after this one if `maxTurns` is set). A runtime calls it before every model request, so a stage change in the middle of a turn shows on the next request. For an ended ticket it returns one `stage` section saying the ticket is over.

Write `prompt.team` as Markdown that starts with its own heading, for example `# Team`. Keep it short and stable: changing it invalidates the prompt cache of every new session.

The assignment card includes `note` when the Router supplied one. After a restart or retry, the first assignment card includes `recovery` (a preview of `Assignment.recovery`, capped at 2,000 characters). The note is not a separate Input.

On [resume](../../writing-a-playbook.md#ending-and-resuming-a-ticket), the card still identifies the original Trigger. The new request is in `resume.input`, not a second turn. Look for related Thread refs in `trigger.links` on the card and `input.links` on subsequent Inputs.

Cards and Inputs cut Trigger text longer than 2,000 characters and add a `read` pointer to the whole text (`trigger/<id>`). The card always has pointers for the ticket (`ticket/<id>`), each thread (`thread/<ref>`) and each piece of evidence (`ticket/<id>/evidence/<name>`, previewed in 200 characters). A thread whose Source implements `read` also gets a `source` pointer (`source/<sourceId>/<key>`, where `<key>` is the thread ref without `<sourceId>:`): the thread's object as the Source holds it now.

## Protocol tools

Every worker session has these tools, built into the framework. You don't register them, and you can't replace them:

| Tool | Arguments | What it does |
|---|---|---|
| `report` | `{ state, stage?, evidence?, summary, message?, question? }` | Changes the ticket: state, stage transition, evidence, a message or question for people. See [Writing a playbook](../../writing-a-playbook.md). |
| `ack` | `{ triggerId, text }` | Posts a short acknowledgement of a person's request on the ticket's channels, cut to `maxWords`. See below. |
| `handback` | `{ triggerId, reason }` | Gives back an Input that isn't this ticket's work. See below. |
| `follow_thread` | `{ thread: 'cli:review' }` | Adds a `context` Subscription to a linked Thread. Future Triggers reach this Ticket without changing its Mandate or reply channels. |
| `unfollow_thread` | `{ thread: 'cli:review' }` | Removes a `context` Subscription, never the Ticket's `owner` Subscription. |
| `read` | `{ resource, offset?, limit? }` | Returns what cards and Inputs only preview, as JSON. See below. |

A Worker may follow only a Thread of the same Source explicitly listed in `links` on the origin Trigger or a Trigger delivered to this Ticket. A guessed ref, a cross-Source link or a link found only by reading history does not qualify. Both tools require an open Ticket. Repeating a context follow or unfollow is a no-op.

Following makes the Thread history and its Source resources available to `read`. Unfollowing removes that access; Triggers already delivered to the Ticket are still readable by id. A person writing on a context Thread doesn't give this Ticket ownership: absent another owner, Gate and matching still run.

`ack` rules. The worker may acknowledge:

- the ticket's origin, only when the playbook has `communication.ack: 'worker'` (with `'template'` the framework already did, and with `'none'` nobody does);
- a later message from a person that was delivered to the ticket, whatever the playbook's `ack` setting.

Each request is acknowledged at most once (the ack template counts), only requests from people, and only while the ticket is open. A refused ack tells the worker why. An ack with the same text as a message people already received is not posted again.

`handback` rules. A message from a person on a thread that a ticket owns belongs to that ticket, so a new request in the same chat reaches the busy worker, not a new ticket. The worker hands it back:

- The Input is marked `handedBack` and consumed. The original ticket's activity ignores it.
- If another open ticket owns one of the message's threads and hasn't handed it back, the message now belongs to that ticket (it was already delivered there).
- Otherwise the message goes through the Gate and Match as if no ticket owned it: one `start` creates a new ticket (which also owns the thread), candidates go to the [Router](engine.md#routing) with the handback reason, and anything else is ignored.
- The disposition record gets `handedBackBy`, and the worker's tool result says where the message went.

A worker can't hand back its ticket's origin (it reports `dropped` instead), an Input it already handed back, or one with an empty reason. Handing back a message the ticket never owned (a bot's message on its thread, say) is only recorded.

`read` resources, all within the worker's own ticket:

| `resource` | Returns |
|---|---|
| `ticket/<id>` | The ticket as JSON: stage, status, mandate, threads, reports, evidence (names, sizes, read pointers), tool calls (the total and the latest 20 with read pointers), messages sent. Only the worker's own ticket. |
| `ticket/<id>/evidence/<name>` | The latest evidence with that name, as text |
| `ticket/<id>/tool/<n>` | A host tool call: its number, tool, risk, outcome, time, duration, raw arguments and issues as JSON, a blank line, then the whole result text (at most 1,000,000 characters are kept; a cut result says so) |
| `trigger/<id>` | A Trigger's fields as JSON, a blank line, then its whole text. Only the origin, Triggers delivered to the ticket, and Triggers on the ticket's threads. |
| `thread/<ref>` | The messages on one of the ticket's threads, in time order: `{ offset, total, items: [{ id, at, from, kind, text, read? }], next? }`. Texts over 300 characters are cut, with a `read` pointer. Without `offset`, the latest page. |
| `source/<sourceId>/<ref>` | What the Source's `read` returns for `<ref>`, a text page or an items page as above. Only refs whose `threadOf` is one of the ticket's threads; the Source isn't asked about any other ref. A Source that throws gives `{ error: 'unavailable', message }`. See [`Source`](source.md). |

Text comes in pages of `limit` characters (default 8,000, at most 20,000) as `{ resource, offset, total, text, next? }`, and threads in pages of `limit` messages (default 20, at most 50). Pass `next` as the next `offset`. Anything outside the ticket's world returns `{ error: 'not_found' }`, the same as something that doesn't exist, so a worker can't probe for other tickets. An unknown resource or bad arguments return `{ error: 'invalid', message }`.
