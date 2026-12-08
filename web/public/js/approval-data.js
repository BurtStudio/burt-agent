// Use request-time facts; do not infer command effects or missing file lists.
export function approvalToolName(name) {
  return name === "bash" ? "Bash" : name;
}

export function approvalFacts(request) {
  const impact = request?.impact || {};
  const files = Array.isArray(impact.files) ? [...new Set(impact.files.filter(path => typeof path === "string" && path.trim()).map(path => path.slice(0, 1000)))].slice(0, 20) : [];
  return {
    kind: ["file-write", "file-edit", "shell", "network"].includes(impact.kind) ? impact.kind : "unknown",
    filesKnown: impact.filesKnown === true && files.length > 0,
    files: impact.filesKnown === true ? files : [],
    rule: request?.rule && typeof request.rule === "object" ? request.rule : null,
    runAllowed: Boolean(request?.runId && request?.agentId && request?.scopes?.includes("run")),
    sessionAllowed: !Array.isArray(request?.scopes) || request.scopes.includes("session"),
  };
}
