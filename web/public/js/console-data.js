// Pure console view models. No DOM, network, inferred progress percentages or ETAs.
const ACTIVE = new Set(["running", "awaiting"]);
const finite = value => typeof value === "number" && Number.isFinite(value);
const realAgent = id => typeof id === "string" && id && !["system", "group", "user"].includes(id);
const sequenceEvents = events => {
  const unique = new Map();
  for (const event of events || []) if (event && Number.isSafeInteger(event.seq) && !unique.has(event.seq)) unique.set(event.seq, event);
  return [...unique.values()].sort((a, b) => a.seq - b.seq);
};

/** Recognize actual test invocations, never prose/echo which merely mentions tests. */
export function isTestCommand(command) {
  if (typeof command !== "string" || /[;&|<>`\r\n]|\$\(/.test(command)) return false;
  return /^(?:(?:npm|pnpm|yarn)\s+(?:run\s+)?test(?::[^\s;&|]+)?(?:\s|$)|(?:npx\s+)?vitest(?:\s|$)|(?:python(?:\d(?:\.\d+)?)?\s+-m\s+)?pytest(?:\s|$)|go\s+test(?:\s|$)|cargo\s+test(?:\s|$))/.test(command.trim());
}

function mergeWaits(waits) {
  const out = [];
  for (const wait of [...waits].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const previous = out.at(-1);
    if (previous && wait.start <= previous.end) {
      previous.end = Math.max(previous.end, wait.end);
      previous.requestIds = [...new Set([...previous.requestIds, ...wait.requestIds])];
      previous.open ||= wait.open;
      previous.incomplete ||= wait.incomplete;
    } else out.push({ ...wait, requestIds: [...wait.requestIds] });
  }
  return out;
}
function subtractWaits(work, waits) {
  const out = [];
  for (const interval of work) {
    let cursor = interval.start;
    for (const wait of waits) {
      if (wait.end <= cursor || wait.start >= interval.end) continue;
      if (wait.start > cursor) out.push({ ...interval, start: cursor, end: Math.min(wait.start, interval.end), open: false });
      cursor = Math.max(cursor, Math.min(wait.end, interval.end));
      if (cursor >= interval.end) break;
    }
    if (cursor < interval.end || (interval.start === interval.end && !waits.some(wait => wait.start <= cursor && wait.end >= cursor))) out.push({ ...interval, start: cursor });
  }
  return out;
}

/**
 * All coordinates are milliseconds since epoch. Segments contain only observed
 * lifecycle/wait intervals. `planned` has NO timestamps or invented durations.
 * Set run.live=false for interrupted/stale persisted runs after a process restart.
 */
export function timeline(run, events, now = Date.now()) {
  const ordered = sequenceEvents(events);
  const start = finite(run?.startedAt) ? run.startedAt : 0;
  const ended = finite(run?.endedAt) ? run.endedAt : null;
  const live = run?.live !== false && ACTIVE.has(run?.status) && ended === null;
  const latest = ordered.reduce((value, event) => finite(event.at) ? Math.max(value, event.at) : value, start);
  const end = Math.max(start, ended ?? (live && finite(now) ? now : latest));
  const laneMap = new Map(), markers = [], active = new Map(), requests = new Map(), closedRequests = new Set();
  const counts = { started: 0, completed: 0, approvalRequests: 0, approvalResolved: 0 };
  const issues = { missingPermissionIds: 0, orphanResolutions: 0, missingStarts: 0, overlappingStarts: 0, clockSkew: false };
  let previousTime = start, plan = [], planSeq = null;
  const planStates = new Map();
  const lane = id => {
    if (!laneMap.has(id)) laneMap.set(id, { agentId: id, work: [], waits: [], markers: [] });
    return laneMap.get(id);
  };
  const mark = (event, kind, at, extra = {}) => {
    const marker = { kind, at, recordedAt: event.at, seq: event.seq, agentId: event.agentId, text: event.text || "", ...extra };
    markers.push(marker);
    if (realAgent(event.agentId)) lane(event.agentId).markers.push(marker);
  };
  for (const event of ordered) {
    const rawTime = finite(event.at) ? event.at : previousTime;
    if (rawTime < previousTime) issues.clockSkew = true;
    const time = Math.max(previousTime, Math.min(end, Math.max(start, rawTime)));
    previousTime = time;
    const id = event.agentId, data = event.data || {};
    if (realAgent(id)) lane(id);
    if (event.type === "agent_start" && realAgent(id)) {
      counts.started++;
      const previous = active.get(id);
      if (previous) { lane(id).work.push({ ...previous, end: time, open: false, incomplete: true }); issues.overlappingStarts++; }
      active.set(id, { kind: "work", start: time, startSeq: event.seq, open: true, incomplete: false });
    }
    if (event.type === "agent_end" && realAgent(id)) {
      if (event.text === "done") counts.completed++;
      const interval = active.get(id);
      if (interval) {
        lane(id).work.push({ ...interval, end: time, endSeq: event.seq, open: false, outcome: event.text, incomplete: false });
        active.delete(id);
      } else issues.missingStarts++;
    }
    if (event.type === "permission_request") {
      const requestId = typeof data.requestId === "string" && data.requestId ? data.requestId : `missing:${event.seq}`;
      if (requestId.startsWith("missing:")) issues.missingPermissionIds++;
      if (!requests.has(requestId) && !closedRequests.has(requestId)) {
        counts.approvalRequests++;
        requests.set(requestId, { agentId: id, start: time, requestId });
      }
    }
    if (event.type === "permission_resolved") {
      const requestId = data.requestId;
      if (typeof requestId !== "string" || !requests.has(requestId)) {
        if (!closedRequests.has(requestId)) issues.orphanResolutions++;
      } else {
        const request = requests.get(requestId);
        if (realAgent(request.agentId)) lane(request.agentId).waits.push({ kind: "wait", start: request.start, end: time, requestIds: [requestId], open: false, incomplete: false });
        requests.delete(requestId); closedRequests.add(requestId); counts.approvalResolved++;
      }
    }
    if (event.type === "error") mark(event, "error", time);
    if (event.type === "tool") {
      const exitCode = Number.isInteger(data.exitCode) ? data.exitCode : null;
      const toolName = typeof data.toolName === "string" ? data.toolName : "";
      const command = typeof data.command === "string" ? data.command : typeof data.input?.command === "string" ? data.input.command : toolName === "bash" && event.text?.startsWith("bash: ") ? event.text.slice(6) : "";
      if (data.ok === false || (exitCode !== null && exitCode !== 0)) {
        const failedTest = toolName === "bash" && exitCode !== null && exitCode !== 0 && isTestCommand(command);
        mark(event, failedTest ? "test-failed" : "error", time, { toolName, command, exitCode });
      }
    }
    if (event.type === "checkpoint") mark(event, "checkpoint", time, { sha: typeof data.sha === "string" ? data.sha : null });
    if (event.type === "plan" && Array.isArray(data.steps)) {
      const seen = new Set();
      plan = data.steps.filter(step => step && typeof step.id === "string" && step.id && typeof step.agentId === "string" && typeof step.title === "string" && !seen.has(step.id) && seen.add(step.id))
        .map(step => ({ id: step.id, agentId: step.agentId, title: step.title, status: ["running", "done"].includes(step.status) ? step.status : "pending" }));
      planSeq = event.seq;
      planStates.clear();
    }
    if (["step", "step_start", "step_complete"].includes(event.type) && typeof data.stepId === "string") {
      const status = event.type === "step_complete" ? "done" : event.type === "step_start" ? "running" : data.status;
      if (["pending", "running", "done"].includes(status)) planStates.set(data.stepId, status);
    }
  }
  for (const [id, interval] of active) lane(id).work.push({ ...interval, end, open: live, incomplete: !live });
  for (const request of requests.values()) if (realAgent(request.agentId)) lane(request.agentId).waits.push({ kind: "wait", start: request.start, end, requestIds: [request.requestId], open: live, incomplete: !live });
  const lanes = [...laneMap.values()].map(value => {
    const waits = mergeWaits(value.waits);
    const segments = [...subtractWaits(value.work, waits), ...waits].sort((a, b) => a.start - b.start || a.end - b.end || a.kind.localeCompare(b.kind));
    return { agentId: value.agentId, segments, markers: value.markers };
  });
  const planned = live ? plan.map(step => ({ ...step, status: planStates.get(step.id) ?? step.status, sourceSeq: planSeq })).filter(step => step.status !== "done") : [];
  return { start, end, duration: Math.max(1, end - start), live, endKnown: ended !== null || live, lanes, markers, counts, planned, issues };
}

/** Task badge counts task IDs; permission badge counts current broker requests. */
export function attentionItems(tasks, pending, runs = []) {
  const runMap = new Map((runs || []).filter(Boolean).map(run => [run.id, run]));
  const permissions = [...new Map((pending || []).filter(item => item && typeof item.id === "string").map(item => [item.id, item])).values()]
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.id.localeCompare(b.id));
  const items = [], seen = new Set();
  for (const task of tasks || []) {
    if (!task || !task.id || seen.has(task.id) || ["discarded", "merged"].includes(task.status)) continue;
    seen.add(task.id);
    const run = runMap.get(task.runId) ?? null;
    const waiting = task.runId ? permissions.filter(request => request.runId === task.runId) : [];
    const reasons = [];
    if (task.status === "awaiting") reasons.push("merge");
    if (task.status === "failed" || (run?.status === "failed" && !["done", "stopped"].includes(task.status))) reasons.push("failed");
    if (waiting.length) reasons.push("permission");
    if (reasons.length) items.push({ task, run, reasons, pending: waiting });
  }
  items.sort((a, b) => (a.task.createdAt || 0) - (b.task.createdAt || 0) || a.task.id.localeCompare(b.task.id));
  return { tasks: items, permissions, taskCount: items.length, permissionCount: permissions.length };
}

function gitPath(value, prefixed = true) {
  if (value === "/dev/null") return null;
  let decoded = value;
  if (value.startsWith('"') && value.endsWith('"')) {
    decoded = "";
    let bytes = [];
    const flush = () => {
      if (!bytes.length) return;
      try { decoded += decodeURIComponent(bytes.map(byte => "%" + byte.toString(16).padStart(2, "0")).join("")); }
      catch { decoded += bytes.map(byte => "\\" + byte.toString(8).padStart(3, "0")).join(""); }
      bytes = [];
    };
    for (let index = 1; index < value.length - 1; index++) {
      if (value[index] !== "\\") { flush(); decoded += value[index]; continue; }
      const next = value[++index];
      if (/[0-7]/.test(next || "")) {
        let octal = next;
        while (octal.length < 3 && /[0-7]/.test(value[index + 1] || "")) octal += value[++index];
        bytes.push(parseInt(octal, 8));
      } else {
        flush();
        decoded += ({ a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" })[next] ?? next;
      }
    }
    flush();
  }
  return prefixed ? decoded.replace(/^[ab]\//, "") : decoded;
}
/** Textual unified-diff counts; binary line counts remain unknown (null). */
export function diffFiles(diff) {
  if (typeof diff !== "string") return [];
  const files = [];
  let current = null, oldLeft = 0, newLeft = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const header = /^diff --git ("(?:\\.|[^"\\])*"|a\/.*?) ("(?:\\.|[^"\\])*"|b\/.*)$/.exec(line);
      current = { file: header ? gitPath(header[2]) : "", oldFile: header ? gitPath(header[1]) : null, add: 0, del: 0, binary: false };
      files.push(current); oldLeft = newLeft = 0; continue;
    }
    if (!current) continue;
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) { oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]); newLeft = hunk[2] === undefined ? 1 : Number(hunk[2]); continue; }
    if (oldLeft || newLeft) {
      if (line[0] === "+" && newLeft) { current.add++; newLeft--; }
      else if (line[0] === "-" && oldLeft) { current.del++; oldLeft--; }
      else if (line[0] === " ") { oldLeft = Math.max(0, oldLeft - 1); newLeft = Math.max(0, newLeft - 1); }
      continue;
    }
    if (line.startsWith("--- ")) current.oldFile = gitPath(line.slice(4));
    else if (line.startsWith("+++ ")) current.file = gitPath(line.slice(4)) ?? current.oldFile ?? current.file;
    else if (line.startsWith("rename from ")) current.oldFile = gitPath(line.slice(12), false);
    else if (line.startsWith("rename to ")) current.file = gitPath(line.slice(10), false);
    else if (line.startsWith("Binary files ") || line === "GIT binary patch") { current.binary = true; current.add = current.del = null; }
  }
  return files;
}
