# Workflow guidelines

Every agent working in this repository follows these rules.

## Scope

- Do only what the user asked. Add no extra features, options or hardening.
- List other ideas in one line each, and let the user choose.
- The user decides the direction. When a decision belongs to the user, stop and ask one clear question with 2–3 options, smallest first, and your recommendation.

## Design before code

- Show any design change by itself, and wait for the user's OK before coding.
- A new package, SPI, public option or configuration field is a design change.
- Check the change against the [design docs](../docs/design/README.md) and the [code guidelines](code.md) before you start.

## Size alarm

- Before a change bigger than about 300 lines, stop and tell the user why it is needed.

## Commits

- Commit only when the user asks, and push only when the user asks.
- One commit per finished piece of work, with `pnpm check` passing.

## Reports

- After a task, give 3–5 bullets: what changed, where, and what is not done.
- Clearly mark guesses, failures and skipped steps.
