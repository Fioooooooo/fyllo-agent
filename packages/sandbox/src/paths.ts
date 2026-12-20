import { posix } from 'node:path';

export function sandboxPath(root: string, path: string) {
  const relative = posix.normalize(path);
  if (posix.isAbsolute(relative) || relative === '..' || relative.startsWith('../')) {
    throw Object.assign(new Error(`Path outside Sandbox: ${path}`), { code: 'EINVAL' });
  }
  return posix.join(root, relative);
}
