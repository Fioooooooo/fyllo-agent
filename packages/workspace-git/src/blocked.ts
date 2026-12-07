/**
 * Commands `workspace_exec` refuses by default: pushing (a host tool does that), remote shells,
 * cluster and cloud CLIs. The workspace holds no credentials for them anyway; refusing them
 * stops a worker from trying.
 */
export const DEFAULT_BLOCKED_COMMANDS: readonly string[] = [
  'git push',
  'ssh',
  'scp',
  'sftp',
  'kubectl',
  'helm',
  'gh',
  'aws',
  'gcloud',
  'gsutil',
  'az',
  'doctl',
  'terraform',
];

/** Run another command: skip them (and their options) to find the command they run. */
const WRAPPERS = new Set([
  'env',
  'sudo',
  'doas',
  'nohup',
  'time',
  'command',
  'exec',
  'nice',
  'ionice',
  'timeout',
  'xargs',
  'stdbuf',
  'setsid',
  'builtin',
]);
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh']);
/** Options of a command that take the next word as their value (`git -C dir push`). */
const OPTION_ARGS: Record<string, Set<string>> = {
  git: new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']),
};

/**
 * The entry of `blocked` that `command` runs, or `undefined`. Best effort, to stop mistakes, not
 * an adversary: it splits the command line at `;`, `&&`, `||`, `|`, `&`, newlines, `$(`,
 * backticks and parentheses, drops quotes, skips variable assignments and wrappers such as
 * `env`, `sudo` and `nohup`, looks into `sh -c '…'`, and compares the command's name (`/usr/bin/ssh`
 * is `ssh`). An entry of several words (`git push`) also needs its next words as the first
 * words after the command's options.
 */
export function blockedBy(command: string, blocked: readonly string[]): string | undefined {
  const entries = blocked.map((b) => b.trim().split(/\s+/)).filter((w) => w[0]);
  for (const segment of command.split(/&&|\|\||[;|&\n()`{}]|\$\(/)) {
    const hit = check(words(segment), entries, 0);
    if (hit) return hit;
  }
  return undefined;
}

function check(tokens: string[], entries: string[][], depth: number): string | undefined {
  let i = 0;
  // Variable assignments, then wrappers and their options.
  for (;;) {
    const t = tokens[i];
    if (t === undefined) return undefined;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) i++;
    else if (WRAPPERS.has(base(t))) {
      i++;
      while (tokens[i]?.startsWith('-') || /^\d+[smhd]?$/.test(tokens[i] ?? '')) i++;
    } else break;
  }
  const name = base(tokens[i] as string);
  const rest = tokens.slice(i + 1);
  if (SHELLS.has(name) && depth < 3) {
    const c = rest.findIndex((w) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w)); // -c, -lc, -ec
    // Quotes are gone and the line is already split, so `sh -c 'git push'` is `sh -c git push`.
    if (c >= 0) return check(rest.slice(c + 1), entries, depth + 1);
  }
  const args = positional(name, rest);
  for (const entry of entries) {
    if (entry[0] !== name) continue;
    if (entry.slice(1).every((w, k) => args[k] === w)) return entry.join(' ');
  }
  return undefined;
}

/** The words after the command, without its options (and their values, where known). */
function positional(name: string, rest: string[]): string[] {
  const withValue = OPTION_ARGS[name];
  const out: string[] = [];
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k] as string;
    if (t.startsWith('-')) {
      if (withValue?.has(t)) k++;
      continue;
    }
    out.push(t);
  }
  return out;
}

function words(segment: string): string[] {
  return segment
    .replace(/\\(.)/g, '$1')
    .replace(/["']/g, '')
    .split(/\s+/)
    .filter((w) => w !== '');
}

function base(word: string): string {
  return word.slice(word.lastIndexOf('/') + 1);
}
