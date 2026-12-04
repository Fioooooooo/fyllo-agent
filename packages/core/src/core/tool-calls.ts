import type { Ticket } from '../domain/ticket.js';
import {
  TOOL_TEXT_STORED_MAX,
  type ToolCall,
  type ToolCallEntry,
  toolCallId,
} from '../domain/tool-call.js';
import type { TransitionBuilder } from './builder.js';
import type { Command } from './commands.js';

type Of<T extends Command['type']> = Extract<Command, { type: T }>;

/**
 * The tool call ledger (design 04, "Observability"): number the call, record its raw
 * arguments and risk, and mark it `running`. Ended tickets record calls too: a worker may still be in
 * the turn that ended its ticket, and the ledger is the audit trail.
 */
export function toolCallStarted(b: TransitionBuilder, cmd: Of<'ToolCallStarted'>): void {
  const ticket = b.ticket(cmd.ticket);
  if (!ticket) {
    b.reply = { type: 'ignored', reason: `no ticket '${cmd.ticket}'` };
    return;
  }
  const n = ticket.toolCalls.length + 1;
  const entry: ToolCallEntry = { n, tool: cmd.tool, outcome: 'running', at: b.env.now };
  if (cmd.risk) entry.risk = cmd.risk;
  ticket.toolCalls.push(entry);
  b.toolCall({
    id: toolCallId(ticket.id, n),
    ticket: ticket.id,
    n,
    tool: cmd.tool,
    args: cmd.args,
  });
  b.reply = { type: 'tool_call', n };
}

/** The call is over: set its outcome, duration and length, and write the full record. */
export function toolCallEnded(b: TransitionBuilder, cmd: Of<'ToolCallEnded'>): void {
  const current = b.peekTicket(cmd.ticket)?.toolCalls.find((e) => e.n === cmd.n);
  if (current?.outcome !== 'running') {
    b.reply = {
      type: 'ignored',
      reason: current
        ? `tool call ${cmd.n} is already ${current.outcome}`
        : `no tool call ${cmd.n} on this ticket`,
    };
    return;
  }
  const ticket = b.ticket(cmd.ticket) as Ticket;
  const entry = ticket.toolCalls.find((e) => e.n === cmd.n) as ToolCallEntry;
  entry.outcome = cmd.outcome;
  entry.durationMs = Math.max(0, b.env.now.getTime() - entry.at.getTime());
  if (cmd.risk) entry.risk = cmd.risk;
  if (cmd.text !== undefined) entry.chars = cmd.text.length;

  const record: ToolCall = {
    id: toolCallId(ticket.id, cmd.n),
    ticket: ticket.id,
    n: cmd.n,
    tool: entry.tool,
    args: cmd.args,
  };
  if (cmd.issues) record.issues = cmd.issues;
  if (cmd.text !== undefined) record.text = cmd.text.slice(0, TOOL_TEXT_STORED_MAX);
  if (cmd.data !== undefined) record.data = cmd.data;
  b.toolCall(record);
  b.event(calledEvent(ticket, entry));
}

/**
 * Marks the ticket's `running` calls `interrupted` (the host stopped during them) and returns
 * them, for the recovery note.
 */
export function interruptToolCalls(b: TransitionBuilder, ticket: Ticket): ToolCallEntry[] {
  const interrupted: ToolCallEntry[] = [];
  for (const entry of ticket.toolCalls) {
    if (entry.outcome !== 'running') continue;
    entry.outcome = 'interrupted';
    interrupted.push(entry);
    b.event(calledEvent(ticket, entry));
  }
  return interrupted;
}

function calledEvent(ticket: Ticket, entry: ToolCallEntry) {
  const event = {
    type: 'tool.called' as const,
    ticket: ticket.id,
    n: entry.n,
    tool: entry.tool,
    outcome: entry.outcome,
    ...(entry.risk ? { risk: entry.risk } : {}),
    ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
  };
  return event;
}
