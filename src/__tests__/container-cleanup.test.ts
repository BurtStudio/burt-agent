import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAllTools } from "../core/tool-registry.js";
import "../tools/index.js";
import { guardTools, normalizePolicy } from "../web/platform/sandbox.js";

describe("owned container cleanup", () => {
  let dir: string, state: string, originalPath: string | undefined;
  const originalMode = process.env.BURT_CONTAINER_TEST_MODE;
  const read = () => JSON.parse(readFileSync(state, "utf8")) as { active: string[]; log: { action: string; name?: string }[] };
  const call = (signal = new AbortController().signal, timeout = 1000) => guardTools(getAllTools(), normalizePolicy({ mode: "container", commandSeconds: 5 }))
    .find(t => t.name === "bash")!.call({ command: "fixture-command", timeout }, { cwd: dir, abortSignal: signal, getTools: () => [], getMessages: () => [], sessionData: new Map() });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "burt-docker-cleanup-")); state = join(dir, "state.json");
    writeFileSync(state, JSON.stringify({ active: ["unrelated-container"], log: [] }));
    const shim = join(dir, "docker");
    writeFileSync(shim, `#!${process.execPath}\nconst fs=require('node:fs'),file=${JSON.stringify(state)},args=process.argv.slice(2),mode=process.env.BURT_CONTAINER_TEST_MODE;
const s=JSON.parse(fs.readFileSync(file,'utf8')),action=args[0];
if(action==='version'){process.stdout.write('fixture-daemon');process.exit(0);}
const name=action==='run'?args[args.indexOf('--name')+1]:args.at(-1);s.log.push({action,name});
if(action==='run'){s.active.push(name);fs.writeFileSync(file,JSON.stringify(s));if(mode==='complete')process.exit(0);process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000);}
else if(action==='rm'){if(mode==='remove-fails'){process.stderr.write('DO_NOT_REFLECT_DAEMON_DIAGNOSTICS');process.exit(1);}if(mode!=='remove-lies')s.active=s.active.filter(n=>n!==name);fs.writeFileSync(file,JSON.stringify(s));process.exit(0);}
else if(action==='inspect'){fs.writeFileSync(file,JSON.stringify(s));if(mode==='inspect-fails'){process.stderr.write('DO_NOT_REFLECT_DAEMON_DIAGNOSTICS');process.exit(1);}if(s.active.includes(name)){process.stdout.write(name);process.exit(0);}process.stderr.write('Error: No such object: '+name);process.exit(1);}
else process.exit(2);
`);
    chmodSync(shim, 0o700); originalPath = process.env.PATH; process.env.PATH = dir; process.env.BURT_CONTAINER_TEST_MODE = "complete";
  });
  afterEach(() => {
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    if (originalMode === undefined) delete process.env.BURT_CONTAINER_TEST_MODE; else process.env.BURT_CONTAINER_TEST_MODE = originalMode;
    rmSync(dir, { recursive: true, force: true });
  });

  it("uses unique names and removes only its own containers after normal completion", async () => {
    expect((await call()).data).toMatchObject({ exitCode: 0 });
    expect((await call()).data).toMatchObject({ exitCode: 0 });
    const s = read(), names = s.log.filter(x => x.action === "run").map(x => x.name);
    expect(new Set(names).size).toBe(2); expect(names.every(n => /^burt-command-[a-f0-9-]{36}$/.test(n!))).toBe(true);
    expect(s.active).toEqual(["unrelated-container"]);
    expect(s.log.filter(x => x.action === "rm").every(x => names.includes(x.name))).toBe(true);
    expect(s.log.filter(x => x.action === "inspect")).toHaveLength(2);
  });
  it("removes an orphan even when the CLI exits successfully after timeout", async () => {
    process.env.BURT_CONTAINER_TEST_MODE = "orphan";
    const out = (await call(undefined, 500)).data;
    expect(out).toMatchObject({ exitCode: 1 }); expect((out as { stderr: string }).stderr).toContain("time limit");
    expect(read().log.some(x => x.action === "run")).toBe(true); expect(read().active).toEqual(["unrelated-container"]);
  }, 10000);
  it("removes a running container when the caller cancels", async () => {
    process.env.BURT_CONTAINER_TEST_MODE = "orphan";
    const ctrl = new AbortController(), result = call(ctrl.signal, 4000), end = Date.now() + 3000;
    while (read().active.length < 2 && Date.now() < end) await new Promise(r => setTimeout(r, 10));
    expect(read().active).toHaveLength(2); ctrl.abort();
    expect((await result).data).toMatchObject({ exitCode: 1 }); expect(read().active).toEqual(["unrelated-container"]);
  }, 10000);
  it("does not start Docker for a pre-cancelled call", async () => {
    const ctrl = new AbortController(); ctrl.abort();
    expect((await call(ctrl.signal)).data).toMatchObject({ exitCode: 1 }); expect(read().log).toEqual([]);
  });
  for (const mode of ["remove-fails", "remove-lies", "inspect-fails"]) it(`fails closed for ${mode} without reflecting daemon diagnostics`, async () => {
    process.env.BURT_CONTAINER_TEST_MODE = mode;
    // In these modes the fake Docker client exits normally; the cleanup path
    // itself is what must turn the tool call into a failure.
    const ctrl = new AbortController(), promise = call(ctrl.signal, 5000).catch(error => error);
    // Wait for the container to exist. A fixed short timeout can expire during
    // worker startup and accidentally test the already-absent cleanup branch.
    const deadline = Date.now() + 4000;
    while (read().active.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    const started = read().active.length === 2;
    ctrl.abort();
    const failure = await promise as Error;
    expect(started).toBe(true);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toBe("Container cleanup could not be verified. Stop this run and check Docker.");
    expect(read().log.filter(x => x.action === "rm").every(x => x.name?.startsWith("burt-command-"))).toBe(true);
    expect(read().active.includes("unrelated-container")).toBe(true);
  }, 10000);
});
