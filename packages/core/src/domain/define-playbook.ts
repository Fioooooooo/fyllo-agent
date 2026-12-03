import type { Playbook } from './playbook.js';
import { validatePlaybooks } from './validate-playbook.js';

/**
 * Declares a playbook, the way `defineConfig` declares a Vite config: one file per playbook,
 * `export default definePlaybook({ … })`. It types the object and runs the checks that need
 * only this playbook, so a mistake fails where the playbook is defined. Checks across
 * playbooks (duplicate ids) still run in `createFramework`.
 *
 * @throws Error listing every problem `validatePlaybooks` finds in this playbook.
 */
export function definePlaybook<P extends Playbook>(playbook: P): P {
  const problems = validatePlaybooks([playbook]);
  if (problems.length > 0) {
    throw new Error(`Invalid playbook:\n- ${problems.join('\n- ')}`);
  }
  return playbook;
}
