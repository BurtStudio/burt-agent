import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';

/** The overview is the board inventory. Validate it before opening a browser. */
export function designBoards(root) {
  const index = readFileSync(join(root, 'index.html'), 'utf8'), boards = [], seen = new Set();
  for (const tag of index.matchAll(/<iframe\b([^>]*)>/gi)) {
    const attrs = Object.fromEntries([...tag[1].matchAll(/([\w-]+)\s*=\s*(["'])(.*?)\2/g)].map(m => [m[1].toLowerCase(), m[3]]));
    const file = attrs.src;
    if (!file || !/^[\w-]+\.html$/.test(file)) throw new Error(`Invalid board filename: ${file ?? '(missing src)'}`);
    if (seen.has(file)) throw new Error(`Duplicate board: ${file}`); seen.add(file);
    if (!/^\d+$/.test(attrs.width ?? '') || !/^\d+$/.test(attrs.height ?? '') || +attrs.width < 1 || +attrs.height < 1 || +attrs.width > 8192 || +attrs.height > 8192) throw new Error(`Invalid board dimensions: ${file}`);
    boards.push({ file, width: +attrs.width, height: +attrs.height });
  }
  if (!boards.length) throw new Error('No boards declared in index.html');
  const expected = new Set(boards.map(b => b.file.replace(/\.html$/, '.png')));
  const pngs = readdirSync(join(root, 'png')).filter(f => /\.png$/i.test(f));
  const actual = new Set(pngs), missing = [...expected].filter(f => !actual.has(f)), extra = pngs.filter(f => !expected.has(f));
  const invalid = [];
  for (const file of [...boards.map(b => b.file), ...pngs.map(f => 'png/' + f)]) {
    try { const stat = lstatSync(join(root, file)); if (!stat.isFile() || stat.isSymbolicLink()) invalid.push(file); }
    catch { invalid.push(file); }
  }
  const errors = [missing.length && `Missing PNG: ${missing.join(', ')}`, extra.length && `Extra PNG: ${extra.join(', ')}`, invalid.length && `Missing or nonregular file: ${invalid.join(', ')}`].filter(Boolean);
  if (errors.length) throw new Error(errors.join('; '));
  return boards;
}
