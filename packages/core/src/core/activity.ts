import type { Activity, Ticket } from '../domain/ticket.js';

/**
 * What an open Ticket is doing, for the panel (design 01, "Derived activity"). The first
 * matching rule wins. Returns `null` for an ended Ticket.
 *
 * A person "has answered" when a human Input arrived after the latest report.
 */
export function activityOf(ticket: Ticket): Activity | null {
  if (ticket.status === 'ended') return null;
  const latest = ticket.reports.at(-1);
  const answered =
    latest !== undefined && ticket.inputs.some((i) => i.fromHuman && i.at > latest.at);
  if (latest && !answered) {
    if (latest.question) return 'needs_person/answer';
    if (latest.state === 'ready') return 'needs_person/review';
    if (latest.state === 'blocked' || latest.state === 'failed') return 'needs_person/blocked';
  }
  const running = ticket.assignments.find((a) => a.status === 'running');
  if (!running) return 'queued';
  if (!running.inTurn) return 'idle';
  return 'working';
}
