import { workerAcked } from './ack.js';
import { TransitionBuilder } from './builder.js';
import type { Command } from './commands.js';
import { effectFailed, effectRecovered } from './effect-failures.js';
import { handedBack } from './handback.js';
import { messageSent } from './outbox.js';
import { receive, routerCommand } from './receive.js';
import { recover } from './recover.js';
import { runtimeError } from './runtime-error.js';
import type { Env, State, Transition } from './state.js';
import { changeSubscription } from './subscription.js';
import { toolCallEnded, toolCallStarted } from './tool-calls.js';
import {
  assignmentStarted,
  inputConsumed,
  turnEnded,
  turnStalled,
  turnStarted,
  workerReported,
} from './worker.js';
import { workspacePrepared, workspaceReleased } from './workspace.js';

/**
 * The functional core: given a state snapshot, one command and the environment, return what
 * changes, which effects to run after commit, and which events to emit. Pure: no I/O, no
 * clock, no randomness, and the input state is never mutated.
 */
export function decide(state: State, command: Command, env: Env): Transition {
  const b = new TransitionBuilder(state, env);
  switch (command.type) {
    case 'TurnStalled':
      turnStalled(b, command);
      break;
    case 'RouterDecided':
    case 'RouterFinished':
    case 'RouterDelivered':
      routerCommand(b, command);
      break;
    case 'Receive':
      receive(b, command);
      break;
    case 'AssignmentStarted':
      assignmentStarted(b, command);
      break;
    case 'TurnStarted':
      turnStarted(b, command);
      break;
    case 'TurnEnded':
      turnEnded(b, command);
      break;
    case 'InputConsumed':
      inputConsumed(b, command);
      break;
    case 'WorkerReported':
      workerReported(b, command);
      break;
    case 'HandedBack':
      handedBack(b, command);
      break;
    case 'ThreadFollowed':
    case 'ThreadUnfollowed':
      changeSubscription(b, command);
      break;
    case 'WorkerAcked':
      workerAcked(b, command);
      break;
    case 'RuntimeError':
      runtimeError(b, command);
      break;
    case 'Recover':
      recover(b, command);
      break;
    case 'MessageSent':
      messageSent(b, command);
      break;
    case 'EffectFailed':
      effectFailed(b, command);
      break;
    case 'EffectRecovered':
      effectRecovered(b, command);
      break;
    case 'ToolCallStarted':
      toolCallStarted(b, command);
      break;
    case 'ToolCallEnded':
      toolCallEnded(b, command);
      break;
    case 'WorkspacePrepared':
      workspacePrepared(b, command);
      break;
    case 'WorkspaceReleased':
      workspaceReleased(b, command);
      break;
  }
  return b.build();
}
