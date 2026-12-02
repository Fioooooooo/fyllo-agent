import { TransitionBuilder } from './builder.js';
import type { Command } from './commands.js';
import { receive } from './receive.js';
import type { Env, State, Transition } from './state.js';

/**
 * The functional core: given a state snapshot, one command and the environment, return what
 * changes, which effects to run after commit, and which events to emit. Pure: no I/O, no
 * clock, no randomness, and the input state is never mutated.
 */
export function decide(state: State, command: Command, env: Env): Transition {
  const b = new TransitionBuilder(state, env);
  switch (command.type) {
    case 'Receive':
      receive(b, command);
      break;
    default:
      b.reply = { type: 'ignored', reason: `command '${command.type}' is not implemented yet` };
  }
  return b.build();
}
