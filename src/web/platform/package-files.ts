/** Bounded snapshots: no links, special files or changing files. Digests cover paths and bytes. */
import { createHash } from 'node:crypto';
import { constants, openSync, closeSync, fstatSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
export class PackageError extends Error { constructor(message: string) { super(message); this.name = 'PackageError'; } }
export interface PackageSnapshot { files: Map<string, Buffer>; digest: string }
export function packageSnapshot(directory: string): PackageSnapshot {
  const root = resolve(directory), files = new Map<string, Buffer>(), folded = new Set<string>(); let total = 0;
  try {
    if (realpathSync(root) !== root || !lstatSync(root).isDirectory()) throw new PackageError('Package must be a regular directory');
    const walk = (dir: string, prefix = '') => {
      for (const name of readdirSync(dir).sort()) {
        if (name === '.git' || name === 'node_modules' || name === '.burt-install.json') continue;
        if (name.includes('\\') || /[\x00-\x1f\x7f]/.test(name)) throw new PackageError('Invalid package path');
        const full = join(dir, name), path = prefix + name, st = lstatSync(full);
        if (st.isSymbolicLink()) throw new PackageError('Package symbolic links are not supported');
        if (st.isDirectory()) { if (path.split('/').length > 12) throw new PackageError('Package is too deep'); walk(full, path + '/'); continue; }
        if (!st.isFile()) throw new PackageError('Package contains a special file');
        if (folded.has(path.toLowerCase())) throw new PackageError('Package paths collide'); folded.add(path.toLowerCase());
        if (files.size >= 200 || st.size > 2 * 1024 * 1024 || (total += st.size) > 5 * 1024 * 1024) throw new PackageError('Package exceeds size limits');
        const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const before = fstatSync(fd); if (!before.isFile() || before.ino !== st.ino || before.dev !== st.dev || before.size !== st.size) throw new PackageError('Package changed during reading');
          const data = readFileSync(fd), after = fstatSync(fd);
          if (data.length !== st.size || after.mtimeMs !== before.mtimeMs || after.size !== before.size) throw new PackageError('Package changed during reading');
          files.set(path, data);
        } finally { closeSync(fd); }
      }
    };
    walk(root);
    const hash = createHash('sha256');
    for (const [path, data] of [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) hash.update(path).update('\0').update(createHash('sha256').update(data).digest('hex')).update('\n');
    return { files, digest: hash.digest('hex') };
  } catch (error) { if (error instanceof PackageError) throw error; throw new PackageError('Package could not be read'); }
}
