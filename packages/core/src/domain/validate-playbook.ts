import { actionPolicyProblems, PROTOCOL_TOOLS, toolNameProblem } from './actions.js';
import type { Playbook } from './playbook.js';

/**
 * Checks playbooks the way `createFramework` does at startup, except for what needs the rest
 * of the configuration (that every tool a playbook names exists). Returns one message per
 * problem; an empty array means the playbooks are valid.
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
      // A waiting stage ends only through an end rule (`endOn`), which arrives in M5.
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

  if (playbook.tools !== undefined) {
    if (!Array.isArray(playbook.tools)) errors.push('tools must be an array of tool names');
    else {
      const seen = new Set<string>();
      for (const name of playbook.tools) {
        const problem = toolNameProblem(name);
        if (problem) errors.push(`tools: '${String(name)}': ${problem}`);
        else if (PROTOCOL_TOOLS.includes(name)) {
          errors.push(`tools: '${name}' is a protocol tool; every worker has it already`);
        } else if (seen.has(name)) errors.push(`tools: '${name}' is listed twice`);
        seen.add(name);
      }
    }
  }
  if (
    playbook.workspace !== undefined &&
    (typeof playbook.workspace !== 'string' || playbook.workspace.trim() === '')
  ) {
    errors.push('workspace must be the kind of a workspace provider');
  }
  if (playbook.builtinTools !== undefined) {
    if (
      !Array.isArray(playbook.builtinTools) ||
      playbook.builtinTools.some((t) => typeof t !== 'string' || t === '')
    ) {
      errors.push('builtinTools must be an array of tool names');
    } else {
      const twice = playbook.builtinTools.filter((t, i, all) => all.indexOf(t) !== i);
      for (const name of new Set(twice)) errors.push(`builtinTools: '${name}' is listed twice`);
      if (playbook.builtinTools.length > 0 && playbook.workspace === undefined) {
        errors.push(
          'builtinTools needs a workspace: built-in tools run in the workspace, which makes them safe',
        );
      }
    }
  }
  if (playbook.actions !== undefined) errors.push(...actionPolicyProblems(playbook.actions));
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
