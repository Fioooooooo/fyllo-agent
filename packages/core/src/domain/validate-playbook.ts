import type { Playbook } from './playbook.js';

/**
 * Checks playbooks the way `createFramework` does at startup. Returns one message per problem;
 * an empty array means the playbooks are valid.
 */
export function validatePlaybooks(playbooks: readonly Playbook[]): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const playbook of playbooks) {
    if (seen.has(playbook.id)) errors.push(`playbook '${playbook.id}': duplicate id`);
    seen.add(playbook.id);
    errors.push(...validatePlaybook(playbook).map((e) => `playbook '${playbook.id}': ${e}`));
  }
  return errors;
}

function validatePlaybook(playbook: Playbook): string[] {
  const errors: string[] = [];
  const { stages, initialStage, communication } = playbook;

  if (!playbook.id) errors.push('id is empty');
  if (!Number.isInteger(playbook.version) || playbook.version < 1) {
    errors.push('version must be a positive integer');
  }
  if (!(initialStage in stages)) errors.push(`initialStage '${initialStage}' is not a stage`);

  for (const [name, stage] of Object.entries(stages)) {
    for (const next of stage.next) {
      if (!(next in stages)) errors.push(`stage '${name}': next names unknown stage '${next}'`);
    }
    if (stage.terminal && stage.next.length > 0) {
      errors.push(`stage '${name}': a terminal stage cannot have next stages`);
    }
    if (!stage.terminal && stage.next.length === 0) {
      // A waiting stage ends only through an end rule (`endOn`), which arrives in M3.
      errors.push(`stage '${name}': a non-terminal stage needs next stages`);
    }
  }

  if (initialStage in stages && !terminalReachable(playbook)) {
    errors.push(`no terminal stage is reachable from '${initialStage}'`);
  }

  if (!Number.isInteger(communication.maxWords) || communication.maxWords < 1) {
    errors.push('communication.maxWords must be a positive integer');
  }
  if (communication.ack === 'template' && !communication.ackTemplate) {
    errors.push("communication.ack is 'template' but ackTemplate is missing");
  }
  return errors;
}

function terminalReachable(playbook: Playbook): boolean {
  const seen = new Set<string>();
  const queue = [playbook.initialStage];
  while (queue.length > 0) {
    const name = queue.shift() as string;
    if (seen.has(name)) continue;
    seen.add(name);
    const stage = playbook.stages[name];
    if (!stage) continue;
    if (stage.terminal) return true;
    queue.push(...stage.next);
  }
  return false;
}
