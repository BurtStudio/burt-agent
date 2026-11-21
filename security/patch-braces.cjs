/* Explicit security backport. No lifecycle hooks, network or package version rewrite. */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.resolve(process.argv[2] || '.');
const bundle = JSON.parse(fs.readFileSync(path.join(__dirname, 'braces-depth-guard.json'), 'utf8'));
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const modules = path.join(root, 'node_modules');
const found = new Set();
function visit(directory) {
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    const candidate = path.join(directory, item.name);
    if (item.name === 'braces' && fs.existsSync(path.join(candidate, 'package.json'))) {
      const actual = fs.realpathSync(candidate);
      if (!actual.startsWith(fs.realpathSync(modules) + path.sep)) throw new Error('BRACES_PATH_ESCAPED');
      found.add(actual);
    }
    if (item.isDirectory()) visit(candidate);
  }
}
if (fs.existsSync(modules)) visit(modules);
const changes = [];
for (const directory of found) {
  const pkg = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  if (pkg.name !== bundle.package || pkg.version !== bundle.version) throw new Error('BRACES_VERSION_NOT_REVIEWED');
  for (const [relative, entry] of Object.entries(bundle.files)) {
    const target = path.join(directory, relative);
    if (fs.lstatSync(target).isSymbolicLink()) throw new Error('BRACES_SOURCE_LINKED');
    const actual = hash(fs.readFileSync(target));
    if (hash(Buffer.from(entry.source)) !== entry.patched_sha256) throw new Error('BRACES_PATCH_CORRUPT');
    if (actual === entry.patched_sha256) continue;
    if (actual !== entry.original_sha256) throw new Error('BRACES_SOURCE_NOT_REVIEWED');
    changes.push([target, entry.source]);
  }
}
// Replace each inode so pnpm hardlinks never mutate the shared package store.
for (const [target, source] of changes) {
  const temporary = target + '.burt-security-' + process.pid;
  try {
    fs.writeFileSync(temporary, source, { flag: 'wx', mode: fs.statSync(target).mode & 0o777 });
    fs.renameSync(temporary, target);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}
console.log(JSON.stringify({ security_patch: bundle.advisory, packages_verified: found.size, files_changed: changes.length }));
