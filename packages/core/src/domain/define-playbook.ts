import type { Playbook } from './playbook.js';

/**
 * Declares a playbook, the way `defineConfig` declares a Vite config: one file per playbook,
 * `export default definePlaybook({ … })`. It only types the object.
 */
export function definePlaybook<P extends Playbook>(playbook: P): P {
  return playbook;
}
