import type { EvidenceInput, ReportInput, ReportState } from '../domain/ticket.js';
import type { JsonSchema } from '../spi/runtime.js';

const STATES: ReportState[] = ['progress', 'ready', 'blocked', 'failed', 'dropped'];
const EVIDENCE_KINDS: EvidenceInput['kind'][] = ['text', 'log', 'url', 'file'];

/** JSON Schema of the `report` protocol tool's arguments. */
export const reportInputSchema: JsonSchema = {
  type: 'object',
  properties: {
    state: { type: 'string', enum: STATES },
    stage: { type: 'string', description: 'Requested stage transition' },
    evidence: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          kind: { type: 'string', enum: EVIDENCE_KINDS },
          value: { type: 'string' },
        },
        required: ['name', 'kind', 'value'],
        additionalProperties: false,
      },
    },
    summary: { type: 'string', description: 'Internal summary for the panel' },
    message: { type: 'string', description: 'For people; posted per the communication policy' },
    question: { type: 'string', description: 'One concrete question for a person' },
  },
  required: ['state', 'summary'],
  additionalProperties: false,
};

/** Checks untrusted tool arguments (model output) against the report shape. */
export function parseReportInput(
  args: unknown,
): { ok: true; value: ReportInput } | { ok: false; reason: string } {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return { ok: false, reason: 'arguments must be an object' };
  }
  const a = args as Record<string, unknown>;
  if (!STATES.includes(a.state as ReportState)) {
    return { ok: false, reason: `state must be one of: ${STATES.join(', ')}` };
  }
  if (typeof a.summary !== 'string' || a.summary.trim() === '') {
    return { ok: false, reason: 'summary must be a non-empty string' };
  }
  for (const key of ['stage', 'message', 'question'] as const) {
    if (a[key] !== undefined && typeof a[key] !== 'string') {
      return { ok: false, reason: `${key} must be a string` };
    }
  }
  const value: ReportInput = { state: a.state as ReportState, summary: a.summary };
  if (typeof a.stage === 'string') value.stage = a.stage;
  if (typeof a.message === 'string') value.message = a.message;
  if (typeof a.question === 'string') value.question = a.question;

  if (a.evidence !== undefined) {
    if (!Array.isArray(a.evidence)) return { ok: false, reason: 'evidence must be an array' };
    const evidence: EvidenceInput[] = [];
    for (const [i, e] of a.evidence.entries()) {
      const item = (e ?? {}) as Record<string, unknown>;
      if (
        typeof item.name !== 'string' ||
        item.name === '' ||
        !EVIDENCE_KINDS.includes(item.kind as EvidenceInput['kind']) ||
        typeof item.value !== 'string'
      ) {
        return {
          ok: false,
          reason: `evidence[${i}] needs name, kind (${EVIDENCE_KINDS.join(', ')}) and value`,
        };
      }
      evidence.push({
        name: item.name,
        kind: item.kind as EvidenceInput['kind'],
        value: item.value,
      });
    }
    value.evidence = evidence;
  }
  return { ok: true, value };
}
