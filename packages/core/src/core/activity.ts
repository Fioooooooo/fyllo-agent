import type { Activity, Ticket } from '../domain/ticket.js';

/**
 * What an open Ticket is doing, for the panel (design 01, "Derived activity"). The first
 * matching rule wins. Returns `null` for an ended Ticket.
 *
 * A person "has answered" when a human Input arrived after the latest report. An Input the
 * worker handed back doesn't count: it wasn't for this Ticket.
 */
export function activityOf(ticket: Ticket): Activity | null {
  if (ticket.status === 'ended') return null;
  if (ticket.assignments.at(-1)?.endReason === 'limit_exceeded') return 'needs_person/blocked';
  const humanSince = (at: Date) =>
    ticket.inputs.some((i) => i.fromHuman && !i.handedBack && i.at > at);
  // A failed effect comes before questions and reviews: the person may never have received them.
  if (ticket.effectFailures.some((f) => !f.resolvedAt && !humanSince(f.at))) {
    return 'needs_person/blocked';
  }
  const latest = ticket.reports.at(-1);
  const answered = latest !== undefined && humanSince(latest.at);
  if (latest && !answered) {
    if (latest.question) return 'needs_person/answer';
    if (latest.state === 'ready') return 'needs_person/review';
    if (latest.state === 'blocked' || latest.state === 'failed') return 'needs_person/blocked';
  }
  const running = ticket.assignments.find((a) => a.status === 'running');
  if (!running) {
    const pending = ticket.assignments.find((a) => a.status === 'pending');
    return pending?.waitsForInput ? 'idle' : 'queued';
  }
  if (!running.inTurn) return 'idle';
  return 'working';
}
