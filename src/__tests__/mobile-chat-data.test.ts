import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../../web/public/js/a2a-messages.js", import.meta.url), "utf8").replace(/^export /gm, "") + "\n" +
  readFileSync(new URL("../../web/public/js/mobile-chat-data.js", import.meta.url), "utf8").replace(/^export /gm, "").replace(/^import .*;$/gm, "");
const { mergeRunEvents, messagesWithModels, pendingForRun, activeGroupRun } = runInNewContext(source + "\n({mergeRunEvents,messagesWithModels,pendingForRun,activeGroupRun});");
const event = (seq: number, type: string, agentId = "a", data = {}, text = "", runId = "r") => ({ seq, type, agentId, data, text, runId });

it("joins remote text chunks without changing stored events or confusing different streams", () => {
  const chunk = (seq: number, text: string, append = true, streamId = "one") => event(seq, "message", "a", { a2a: true, streamId, append }, text);
  const events = [chunk(1, "first", false), chunk(2, " second"), chunk(3, "other", false, "two"), chunk(4, "replaced", false), chunk(5, "!")];
  const rows = messagesWithModels(events);
  expect(rows.map((row: any) => row.event.text)).toEqual(["replaced!", "other"]);
  expect(events[0].text).toBe("first");
});

it("merges overlapping event pages without duplicates or events from another run", () => {
  const first = [event(2, "message"), event(1, "model", "a", { model: "m1" })];
  const second = [event(2, "message", "a", {}, "newest copy"), event(3, "message"), event(4, "message", "a", {}, "wrong run", "other"), event(NaN, "message")];
  const merged = mergeRunEvents(first, second, "r");
  expect(merged.map((item: any) => item.seq)).toEqual([1, 2, 3]);
  expect(merged[1].text).toBe("newest copy");
  expect(first.map(item => item.seq)).toEqual([2, 1]);
});

it("uses only each agent's preceding recorded model and never backfills older messages", () => {
  const rows = messagesWithModels([
    event(1, "message", "a", {}, "legacy"), event(2, "model", "a", { model: "actual-a" }),
    event(3, "model", "b", { model: "actual-b" }), event(4, "message", "a"), event(5, "message", "b"),
    event(6, "model", "a", { model: "actual-a-next" }), event(7, "message", "a"),
  ]);
  expect(rows.filter((row: any) => row.event.type === "message").map((row: any) => row.model)).toEqual([null, "actual-a", "actual-b", "actual-a-next"]);
});

it("reports an unknown model when the latest model event has no data.model", () => {
  const rows = messagesWithModels([event(1, "model", "a", { model: "known" }), event(2, "model", "a", {}, "CLI name is not a model"), event(3, "message")]);
  expect(rows.at(-1).model).toBeNull();
});

it("does not infer a different run's model or alter the user's original message", () => {
  const raw = "原文 {0} / English / 日本語\n  exact spaces";
  const rows = messagesWithModels([event(1, "model", "a", { model: "run-a" }), event(2, "message", "a", {}, "next run", "r2"), event(3, "message", "user", {}, raw)]);
  expect(rows[1].model).toBeNull(); expect(rows[2].model).toBeNull(); expect(rows[2].event.text).toBe(raw);
});

it("counts only broker pending requests associated with the exact selected run", () => {
  const pending = [{ id: "p1", runId: "r" }, { id: "p2", runId: "other" }, { id: "p3", runId: "r" }];
  expect(pendingForRun(pending, "r").map((item: any) => item.id)).toEqual(["p1", "p3"]);
  expect(pendingForRun(pending, null)).toEqual([]);
});

it("does not allow stopped, finished or persisted interrupted runs to remain interactive", () => {
  expect(activeGroupRun({ status: "running", live: true, endedAt: null })).toBe(true);
  expect(activeGroupRun({ status: "awaiting", live: true, endedAt: null })).toBe(true);
  for (const run of [null, { status: "running", live: false, endedAt: null }, { status: "awaiting", live: false, endedAt: null }, { status: "done", live: true, endedAt: 1 }, { status: "stopped", endedAt: 1 }]) expect(activeGroupRun(run)).toBe(false);
});
