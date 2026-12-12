import { type ToolInput, type ToolInputIssue, toolInput } from '@fyllo-agent/core';

/** One field of a tool's input object. */
export interface Field {
  type: 'string' | 'integer' | 'boolean';
  description: string;
  required?: boolean;
}

/**
 * A tool input for a flat object of fields: the JSON Schema the model sees and the validation
 * behind it, built from one description so the two agree.
 */
export function objectInput<A>(fields: Record<string, Field>): ToolInput<A> {
  const properties: Record<string, unknown> = {};
  for (const [name, f] of Object.entries(fields)) {
    properties[name] = { type: f.type, description: f.description };
  }
  const required = Object.entries(fields)
    .filter(([, f]) => f.required)
    .map(([name]) => name);

  return toolInput<A>({
    jsonSchema: { type: 'object', properties, ...(required.length > 0 ? { required } : {}) },
    validate(value) {
      const args = (value ?? {}) as Record<string, unknown>;
      const issues: ToolInputIssue[] = [];
      for (const [name, f] of Object.entries(fields)) {
        const v = args[name];
        if (v === undefined || v === null) {
          if (f.required) issues.push({ message: 'is required', path: [name] });
        } else if (typeof v !== (f.type === 'integer' ? 'number' : f.type)) {
          issues.push({ message: `must be a ${f.type}`, path: [name] });
        }
      }
      return issues.length > 0 ? { issues } : { value: args as A };
    },
  });
}
