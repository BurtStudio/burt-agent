import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { PlatformStore } from "../web/platform/store.js";
import { PermissionBroker } from "../web/permission-broker.js";
import type { ReviewComment, WorkspaceChange } from "../web/platform/store.js";
import { memberStatus, workspaceActivity } from "../web/platform/activity.js";

let root: string, store: PlatformStore;
beforeEach(async () => { root = mkdtempSync(join(tmpdir(), "burt-events-")); store = await PlatformStore.open(root); });
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
const review = (id: string, patch: Partial<ReviewComment> = {}): ReviewComment => ({ id, runId: "run", agentId: "auditor", file: "src/app.ts", line: 1, text: "Review", severity: "warning", status: "open", taskId: "", createdAt: Date.now(), ...patch });

it("keeps old open reviews, hides old closed reviews by default, and paginates stable timestamp ties", () => {
  const now = Date.now(), old = now - 8 * 86400_000;
  store.saveReview(review("a", { createdAt: old, updatedAt: old }));
  store.saveReview(review("b", { status: "dismissed", createdAt: old, updatedAt: old }));
  store.saveReview(review("c", { status: "applied", createdAt: now, updatedAt: now }));
  store.saveReview(review("d", { status: "dismissed", createdAt: now, updatedAt: now }));
  expect(store.reviewPage({ now }).reviews.map(r => r.id)).toEqual(["d", "c", "a"]);
  expect(store.reviewPage({ status: "open" }).reviews.map(r => r.id)).toEqual(["a"]);
  const first = store.reviewPage({ status: "all", limit: 2 });
  expect(first.reviews.map(r => r.id)).toEqual(["d", "c"]);
  store.saveReview(review("new", { createdAt: now + 1 }));
  const second = store.reviewPage({ status: "all", limit: 2, cursor: first.nextCursor! });
  expect(second.reviews.map(r => r.id)).toEqual(["b", "a"]); expect(second.nextCursor).toBeNull();
  expect(store.reviewPage({ file: "other.ts" }).reviews).toEqual([]);
  expect(store.reviewPage({ runId: "other-run" }).reviews).toEqual([]);
  expect(() => store.reviewPage({ cursor: "garbage" })).toThrow("cursor");
  expect(() => store.reviewPage({ limit: 1000 })).toThrow("limit");
});
it("publishes scoped review counts and run lifecycle changes, then unsubscribes cleanly", () => {
  const changes: WorkspaceChange[] = []; const stop = store.subscribe(event => changes.push(event));
  const one = store.saveReview(review("one"));
  expect(changes.at(-1)).toMatchObject({ type: "review_comment", file: "src/app.ts", openCount: 1, runOpenCount: 1 });
  store.saveReview({ ...one, status: "dismissed" });
  expect(changes.at(-1)).toMatchObject({ type: "review_status", openCount: 0 });
  const run = store.createRun("group", "Group", "g"); store.updateRun(run.id, { status: "done" });
  expect(changes.at(-1)).toMatchObject({ type: "activity", runId: run.id });
  expect(changes.map(c => c.seq)).toEqual([...changes.map(c => c.seq)].sort((a, b) => a - b));
  const length = changes.length; stop(); store.saveReview(review("two")); expect(changes).toHaveLength(length);
});
it("migrates existing review rows without losing status or making old closed comments recent", async () => {
  store.close();
  const specifier = "node:sqlite", { DatabaseSync } = await import(specifier);
  const db = new DatabaseSync(join(root, "platform.db"));
  db.exec("DROP TABLE review_comments; CREATE TABLE review_comments (id TEXT PRIMARY KEY, file TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL)");
  const old = review("legacy", { status: "dismissed", createdAt: Date.now() - 8 * 86400_000 });
  db.prepare("INSERT INTO review_comments VALUES (?, ?, ?, ?)").run(old.id, old.file, JSON.stringify(old), old.createdAt); db.close();
  store = await PlatformStore.open(root);
  expect(store.reviewPage().reviews).toEqual([]);
  expect(store.reviewPage({ runId: "run", status: "dismissed" }).reviews).toEqual([old]);
  expect(store.reviewCounts()).toEqual([]);
  store.saveReview({ ...old, status: "open" });
  expect(store.reviewCounts("run")).toEqual([{ file: old.file, count: 1 }]);
});
it("summarizes actual group activity and never labels an untested member as tested", () => {
  store.saveGroup({ id: "g", name: "Group", mode: "pipeline", leaderId: "auditor", members: [{ agentId: "auditor", duty: "review" }, { agentId: "burt", duty: "code" }], rules: { maxRounds: 1, threshold: "majority", budgetTokens: 0, onStall: "ask", share: { workspace: true, history: false, memory: false, proposals: false } }, createdAt: Date.now() });
  const run = store.createRun("group", "Review", "g");
  store.appendEvent(run.id, "auditor", "agent_start", "Auditor"); store.appendEvent(run.id, "auditor", "agent_end", "done");
  store.appendEvent(run.id, "burt", "agent_start", "Burt"); store.appendEvent(run.id, "burt", "permission_request", "command");
  expect(workspaceActivity(store).activity?.states).toMatchObject({ auditor: "done", burt: "awaiting" });
  store.appendEvent(run.id, "burt", "permission_resolved", "allow"); store.appendEvent(run.id, "burt", "tool", "bash: npm test", { ok: true }); store.appendEvent(run.id, "burt", "agent_end", "done");
  expect(memberStatus(store.memberEvents(run.id), "burt", "running")).toBe("tested");
  store.updateRun(run.id, { status: "done" }); expect(workspaceActivity(store).activity).toBeNull();
});
it("counts descendants on a collapsed directory without counting similarly named directories", async () => {
  const url = pathToFileURL(resolve("web/public/js/review-data.js")).href;
  const { reviewCountForPath } = await import(url);
  const counts = [{ file: "src/app.ts", count: 2 }, { file: "src/deep/x.ts", count: 1 }, { file: "src2/x.ts", count: 9 }];
  expect(reviewCountForPath(counts, "src", true)).toBe(3);
  expect(reviewCountForPath(counts, "src/app.ts", false)).toBe(2);
});

it('shows ended group member states only when a history run was explicitly selected',()=>{
 store.saveGroup({id:'history',name:'History',mode:'pipeline',leaderId:'burt',members:[{agentId:'burt',duty:'code'},{agentId:'tester',duty:'test'}],rules:{maxRounds:1,threshold:'majority',budgetTokens:0,onStall:'ask',share:{workspace:true,history:false,memory:false,proposals:false}},createdAt:Date.now()});
 const run=store.createRun('group','Ended history','history');store.appendEvent(run.id,'burt','agent_start','');store.appendEvent(run.id,'burt','agent_end','done');store.appendEvent(run.id,'tester','agent_start','');store.appendEvent(run.id,'tester','error','failed');store.appendEvent(run.id,'tester','agent_end','failed');store.updateRun(run.id,{status:'failed'});
 expect(workspaceActivity(store).activity).toBeNull();expect(workspaceActivity(store,run.id).activity).toMatchObject({run:{id:run.id,status:'failed'},states:{burt:'done',tester:'failed'}});
});

it('publishes permission activity for both broker timeout and cancellation',async()=>{
 const broker=new PermissionBroker(20), changes:WorkspaceChange[]=[];
 const stop=store.subscribe(e=>changes.push(e)), unsubscribe=broker.subscribe(e=>store.permissionsChanged(e.runId));
 const timed=broker.request('one','file_write','fixture',{runId:'timed'});await timed.reply;
 const canceled=broker.request('two','file_write','fixture',{runId:'canceled'});broker.cancelSession('two');await canceled.reply;
 expect(changes.filter(e=>e.type==='activity'&&e.reason==='permission').map(e=>e.runId)).toEqual(['timed','timed','canceled','canceled']);expect(broker.size).toBe(0);unsubscribe();stop();
});
