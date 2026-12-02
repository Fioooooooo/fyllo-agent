import type { Activity, Ticket } from '../domain/ticket.js';

/**
 * What an open Ticket is doing, for the panel (design 01, "Derived activity"). The first
 * matching rule wins. Returns `null` for an ended Ticket.
 *
 * A person "has answered" when a human Input arrived after the latest report.
 */
export function activityOf(ticket: Ticket): Activity | null {
  if (ticket.status === 'ended') return null;
  const humanSince = (at: Date) => ticket.inputs.some((i) => i.fromHuman && i.at > at);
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
