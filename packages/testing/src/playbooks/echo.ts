import type { Playbook } from '@fyllo-agent/core';

/**
 * A toy playbook for tests and demos: `!echo <text>` asks the agent to post `<text>` back.
 *
 * Stages: `received` → `echoed` (requires evidence `echo_text`) → `done`; or `received` →
 * `gave_up` (dropped).
 */
export const echoPlaybook: Playbook = {
  id: 'echo',
  version: 1,
  description: 'Post the text after "!echo" back to the person',
  match(trigger) {
    if (trigger.kind !== 'message') return 'no';
    return trigger.text.startsWith('!echo') ? 'start' : 'no';
  },
  mode: 'auto',
  priority: 'normal',
  instructions: [
    'The person wrote "!echo <text>". Post <text> back to them:',
    '1. report state "ready", stage "echoed", evidence echo_text = <text>, message = <text>.',
    '2. When the person replies, report stage "done".',
    'If there is no text after "!echo", report state "dropped", stage "gave_up".',
  ].join('\n'),
  initialStage: 'received',
  stages: {
    received: { description: 'Read the request', next: ['echoed', 'gave_up'] },
    echoed: {
      description: 'Echo posted; waiting for the reply',
      next: ['done'],
      evidence: ['echo_text'],
    },
    done: { description: 'Finished', next: [], terminal: 'done' },
    gave_up: { description: 'Nothing to echo', next: [], terminal: 'dropped' },
  },
  communication: { ack: 'none', progress: 'none', maxWords: 50 },
};
