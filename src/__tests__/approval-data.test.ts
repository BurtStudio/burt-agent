import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
const source = readFileSync(new URL("../../web/public/js/approval-data.js", import.meta.url), "utf8").replace(/^export /gm, "");
const { approvalFacts } = runInNewContext(source + "\n({approvalFacts})");

it("does not infer command effects or files from a shell summary", () => {
  const data = approvalFacts({ toolName: "bash", summary: "git commit -am change", impact: { kind: "shell", filesKnown: false, files: ["guessed.ts"] } });
  expect(data).toMatchObject({ kind: "shell", filesKnown: false, files: [], runAllowed: false });
  expect(approvalFacts({})).toMatchObject({ kind: "unknown", filesKnown: false, rule: null });
});
it("uses the declared file snapshot and explicit run-scope capability only", () => {
  const request = { runId: "r", agentId: "a", scopes: ["once", "run"], impact: { kind: "file-edit", filesKnown: true, files: ["web/a.js", "web/a.js", null] } };
  expect(approvalFacts(request)).toMatchObject({ kind: "file-edit", files: ["web/a.js"], filesKnown: true, runAllowed: true, sessionAllowed: false });
  expect(approvalFacts({ ...request, agentId: undefined }).runAllowed).toBe(false);
  expect(approvalFacts({ ...request, scopes: ["once", "session"] }).runAllowed).toBe(false);
  expect(approvalFacts({ impact: { filesKnown: true, files: [] } }).filesKnown).toBe(false);
});
