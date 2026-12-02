import { parseReportInput, reportInputSchema } from '../core/report-input.js';
import type { Reply } from '../core/state.js';
import type { ReportInput } from '../domain/ticket.js';
import type { ToolBinding } from '../spi/runtime.js';

/** The `report` protocol tool for one ticket's worker. */
export function reportTool(
  submit: (report: ReportInput) => Promise<Reply | undefined>,
): ToolBinding {
  return {
    name: 'report',
    description:
      'Report state, request a stage transition, attach evidence, post a message for people or ask one question. The only way to change your ticket.',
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
