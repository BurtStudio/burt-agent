import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { PlatformStore } from './store.js';
import { setPluginEnabled, setSkillEnabled } from './knowledge.js';
import { packageSnapshot, PackageError } from './package-files.js';
import { parsePanels } from './panels.js';
export interface CatalogEntry { id: string; kind: 'plugin' | 'skill'; title: Record<string,string>; description: Record<string,string>; sha256: string; source: { type: 'local'; path: string } | { type: 'git'; url: string; revision: string; subdir?: string } }
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const inside = (root: string, path: string) => { const rel = relative(root, path); return !rel.startsWith('..') && !rel.startsWith('/'); };
export function readCatalog(file: string): CatalogEntry[] {
  try {
    const raw = readFileSync(file); if (raw.length > 256000) throw new Error();
    const data = JSON.parse(raw.toString('utf8')); if (data.schemaVersion !== 1 || !Array.isArray(data.entries) || data.entries.length > 100) throw new Error();
    const ids = new Set<string>();
    return data.entries.map((entry: CatalogEntry) => {
      if (!entry || !ID.test(entry.id) || ids.has(entry.id) || !['plugin','skill'].includes(entry.kind) || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error(); ids.add(entry.id);
      for (const value of [entry.title, entry.description]) if (!value || typeof value !== 'object' || !['zh-CN','en','ja'].every(k => typeof value[k] === 'string' && value[k].length <= 2000)) throw new Error();
      const s = entry.source;
      if (s?.type === 'local') { if (typeof s.path !== 'string' || !s.path || s.path.includes('\\') || !inside(dirname(file), resolve(dirname(file), s.path))) throw new Error(); }
      else if (s?.type === 'git') {
        const url = new URL(s.url); if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || /[\x00-\x20\x7f]/.test(s.url) || !/^[a-f0-9]{40}$/.test(s.revision)) throw new Error();
        if (s.subdir && (!inside('/package', resolve('/package', s.subdir)) || s.subdir.includes('\\'))) throw new Error();
      } else throw new Error();
      return entry;
    });
  } catch { throw new PackageError('Plugin catalog is invalid'); }
}
/** Public HTTPS only; no user credentials, global git config, hooks or submodules. */
export function cloneCatalogGit(url: string, revision: string, destination: string): Promise<void> {
  const git = (args: string[]) => new Promise<void>((done, reject) => {
    const child = spawn('git', ['-c','credential.helper=','-c','core.hooksPath=/dev/null','-c','http.followRedirects=false','-c','protocol.file.allow=never','-c','protocol.ext.allow=never',...args], {
      env: { PATH: process.env.PATH, LANG: 'C', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }, stdio: ['ignore','ignore','pipe'], detached: process.platform !== 'win32',
    });
    let size = 0, failed = false; const stop = () => { failed = true; try { if (process.platform !== 'win32') process.kill(-child.pid!, 'SIGKILL'); else child.kill('SIGKILL'); } catch {} };
    const timer = setTimeout(stop, 60000);
    child.stderr.on('data', (bytes: Buffer) => { size += bytes.length; if (size > 64000) stop(); });
    child.once('error', () => { clearTimeout(timer); reject(new PackageError('Catalog Git clone failed')); });
    child.once('close', code => { clearTimeout(timer); code === 0 && !failed ? done() : reject(new PackageError('Catalog Git clone failed')); });
  });
  return git(['clone','--no-checkout','--',url,destination]).then(() => git(['-C',destination,'checkout','--detach',revision]));
}
const installing = new Set<string>();
export async function installCatalog(file: string, dataDir: string, store: PlatformStore, id: string, expectedHash: string, clone = cloneCatalogGit) {
  const entry = readCatalog(file).find(e => e.id === id); if (!entry || entry.sha256 !== expectedHash) throw new PackageError('Catalog entry changed; review its source again');
  const key = `${dataDir}/${entry.kind}/${id}`; if (installing.has(key)) throw new PackageError('This package is already being installed'); installing.add(key);
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'burt-catalog-'))); let staging = '';
  try {
    let source: string;
    if (entry.source.type === 'local') source = resolve(dirname(file), entry.source.path);
    else { const checkout = join(scratch,'checkout'); await clone(entry.source.url, entry.source.revision, checkout); source = resolve(checkout, entry.source.subdir || '.'); }
    const snapshot = packageSnapshot(source); if (snapshot.digest !== entry.sha256) throw new PackageError('Package checksum does not match the catalog');
    if (entry.kind === 'plugin') parsePanels(snapshot); else if (!snapshot.files.get('SKILL.md')?.toString('utf8').match(/^---\s*\n[\s\S]*?\n---/)) throw new PackageError('Invalid catalog skill');
    const root = resolve(dataDir, entry.kind === 'plugin' ? 'plugins' : 'skills'), destination = join(root,id);
    mkdirSync(root,{recursive:true,mode:0o700}); if (existsSync(destination)) throw new PackageError('Package is already installed');
    staging = mkdtempSync(join(root,'.install-'));
    for (const [path,bytes] of snapshot.files) { const target = join(staging,path); mkdirSync(dirname(target),{recursive:true,mode:0o700}); writeFileSync(target,bytes,{mode:0o600,flag:'wx'}); }
    if (packageSnapshot(staging).digest !== entry.sha256) throw new PackageError('Installed package checksum changed');
    writeFileSync(join(staging,'.burt-install.json'),JSON.stringify({source:entry.source,sha256:entry.sha256}),{mode:0o600});
    if (entry.kind === 'plugin') setPluginEnabled(store,id,false); else setSkillEnabled(store,`user:${id}`,false);
    if (existsSync(destination)) throw new PackageError('Package is already installed'); renameSync(staging,destination); staging = '';
    store.integrationsChanged(); return { id: entry.kind === 'skill' ? `user:${id}` : id, kind:entry.kind, sha256:entry.sha256, enabled:false };
  } finally { installing.delete(key); rmSync(scratch,{recursive:true,force:true}); if (staging) rmSync(staging,{recursive:true,force:true}); }
}
