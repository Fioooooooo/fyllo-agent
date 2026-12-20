import { parseReportInput, reportInputSchema } from '../core/report-input.js';
import type { Reply } from '../core/state.js';
import type { ThreadRef, TriggerId } from '../domain/common.js';
import type { ReportInput } from '../domain/ticket.js';
import type { ToolBinding } from '../spi/runtime.js';

/** The `report` protocol tool for one ticket's worker. */
export function reportTool(
  submit: (report: ReportInput) => Promise<Reply | undefined>,
): ToolBinding {
  return {
    name: 'report',
    description:
      'Report state, request a stage transition, attach evidence, post a message for people or ask one question.',
    inputSchema: reportInputSchema,
    async invoke(args) {
      const parsed = parseReportInput(args);
      if (!parsed.ok) return { text: `Report refused: ${parsed.reason}`, data: parsed };
      const reply = await submit(parsed.value);
      if (reply?.type !== 'report') return { text: 'Report refused: no reply', data: reply };
      if (reply.ok) {
        const note = reply.alreadySent
          ? ' Your message was not posted again: people already received the same text.'
          : '';
        return {
          text: `Report accepted. Stage: ${reply.stage}. Ticket: ${reply.status}.${note}`,
          data: reply,
        };
      }
      const hints = [
        reply.allowedStages && `Allowed next stages: ${reply.allowedStages.join(', ') || 'none'}.`,
        reply.missingEvidence && `Missing evidence: ${reply.missingEvidence.join(', ')}.`,
      ].filter(Boolean);
      return { text: [`Report refused: ${reply.reason}.`, ...hints].join(' '), data: reply };
    },
  };
}

/** The `ack` protocol tool for one ticket's worker. */
export function ackTool(
  submit: (trigger: TriggerId, text: string) => Promise<Reply | undefined>,
): ToolBinding {
  return {
    name: 'ack',
    description:
      "Confirm a person's request once, before you start on it: name what you will do and the result to expect. Use the request's Trigger id from your card or the Input.",
    inputSchema: {
      type: 'object',
      properties: {
        triggerId: { type: 'string', description: 'The Trigger id of the request.' },
        text: { type: 'string', description: 'The acknowledgement, one or two sentences.' },
      },
      required: ['triggerId', 'text'],
      additionalProperties: false,
    },
    async invoke(args) {
      const parsed = triggerArgs(args, 'text');
      if (!parsed) return { text: 'Ack refused: ack takes { triggerId: string, text: string }.' };
      const reply = await submit(parsed.triggerId, parsed.value);
      if (reply?.type !== 'ack') return { text: 'Ack refused: no reply', data: reply };
      if (!reply.ok) return { text: `Ack refused: ${reply.reason}.`, data: reply };
      return {
        text: reply.alreadySent
          ? 'Acknowledged. The text was not posted again: people already received the same text.'
          : 'Acknowledged. The message is posted.',
        data: reply,
      };
    },
  };
}

/** The `handback` protocol tool for one ticket's worker. */
export function handbackTool(
  submit: (trigger: TriggerId, reason: string) => Promise<Reply | undefined>,
): ToolBinding {
  return {
    name: 'handback',
    description:
      "Hand back a message that is not part of this ticket's work, such as an unrelated request. Don't act on it; the framework passes it on. Use the Input's Trigger id.",
    inputSchema: {
      type: 'object',
      properties: {
        triggerId: { type: 'string', description: 'The Trigger id of the Input.' },
        reason: {
          type: 'string',
          description: 'Why it is not part of this ticket, in one sentence.',
        },
      },
      required: ['triggerId', 'reason'],
      additionalProperties: false,
    },
    async invoke(args) {
      const parsed = triggerArgs(args, 'reason');
      if (!parsed) {
        return { text: 'Handback refused: handback takes { triggerId: string, reason: string }.' };
      }
      const reply = await submit(parsed.triggerId, parsed.value);
      if (reply?.type !== 'handback') return { text: 'Handback refused: no reply', data: reply };
      if (!reply.ok) return { text: `Handback refused: ${reply.reason}.`, data: reply };
      return { text: `Handed back. ${reply.result}`, data: reply };
    },
  };
}

/** `triggerId` and the string argument `key`, or undefined when either is not a string. */
function triggerArgs(
  args: unknown,
  key: string,
): { triggerId: TriggerId; value: string } | undefined {
  const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  const { triggerId } = a;
  const value = a[key];
  if (typeof triggerId !== 'string' || typeof value !== 'string') return undefined;
  return { triggerId: triggerId as TriggerId, value };
}

export function subscriptionTool(
  name: 'follow_thread' | 'unfollow_thread',
  submit: (thread: ThreadRef) => Promise<Reply | undefined>,
): ToolBinding {
  return {
    name,
    description:
      name === 'follow_thread'
        ? 'Follow a linked Thread for context only, without taking ownership.'
        : 'Stop following a context Thread. Owner Threads cannot be removed.',
    inputSchema: {
      type: 'object',
      properties: { thread: { type: 'string', description: 'Full Thread ref: <source>:<key>.' } },
      required: ['thread'],
      additionalProperties: false,
    },
    async invoke(args) {
      if (
        !args ||
        typeof args !== 'object' ||
        !('thread' in args) ||
        typeof args.thread !== 'string' ||
        !/^[^:]+:.+$/s.test(args.thread)
      ) {
        return { text: `${name} refused: expected { thread: "<source>:<key>" }.` };
      }
      const reply = await submit(args.thread as ThreadRef);
      if (reply?.type !== 'subscription') return { text: `${name} refused: no reply` };
      return {
        text: reply.ok ? `${name} accepted.` : `${name} refused: ${reply.reason}.`,
        data: reply,
      };
    },
  };
}
