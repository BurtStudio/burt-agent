import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { captureLocalCommand, connectionState, readLocalJson, type ConnectionConfig } from "./local-agent-connections.js";

type Source = "openclaw" | "hermes" | "mac";
type Row = {
  id: string; source: Source; name: string; enabled: boolean;
  next?: number; last?: number; result?: "success" | "failed" | "skipped"; running?: boolean; rule?: string;
};
type SourceResult = { source: Source; available: boolean; jobs: Row[] };
type Item = Record<string, unknown>;

function record(value: unknown): Item {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Item : {};
}
function field(value: unknown, max = 160) {
  return typeof value === "string" ? value.slice(0, max).replace(/[\u0000-\u001f\u007f]/g, " ").trim() : "";
}
function instant(value: unknown) {
  const time = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time > 0 && time < 8.64e15 ? time : undefined;
}
function outcome(value: unknown): Row["result"] {
  if (value === "ok" || value === "success") return "success";
  if (value === "error" || value === "failed") return "failed";
  if (value === "skipped") return "skipped";
  return undefined;
}
function normalize(source: "openclaw" | "hermes", value: unknown): Row[] {
  const jobs = Array.isArray(value) ? value : record(value).jobs;
  if (!Array.isArray(jobs)) throw new Error("Missing scheduled jobs");
  return jobs.slice(0, 500).flatMap((raw): Row[] => {
    const job = record(raw), state = record(job.state), schedule = record(job.schedule);
    const id = field(job.id), name = field(job.name);
    if (!id || !name || typeof job.enabled !== "boolean") return [];
    const openclaw = source === "openclaw";
    const next = instant(openclaw ? state.nextRunAtMs : job.next_run_at);
    return [{
      id, name, source, enabled: job.enabled, next: job.enabled ? next : undefined,
      last: instant(openclaw ? state.lastRunAtMs : job.last_run_at),
      result: outcome(openclaw ? state.lastRunStatus ?? state.lastStatus : job.last_status ?? job.last_run_status),
      running: openclaw ? Boolean(instant(state.runningAtMs)) : job.state === "running",
      rule: field(job.schedule_display ?? schedule.display ?? schedule.expr ?? schedule.at),
    }];
  });
}

async function userLaunchAgents() {
  const dir = join(homedir(), "Library", "LaunchAgents");
  const [entries, running] = await Promise.all([
    readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    }),
    captureLocalCommand("/bin/launchctl", ["list"], { timeout: 4_000 }),
  ]);
  if (running.code !== 0) throw new Error("launchctl unavailable");
  const loaded = new Map(running.stdout.split("\n").slice(1).flatMap((line) => {
    const [pid, code, label] = line.trim().split(/\s+/);
    return label ? [[label, { pid, code }] as const] : [];
  }));
  const rows: Row[] = [];
  const files = entries.filter(entry => entry.isFile() && entry.name.endsWith(".plist")).slice(0, 100);
  for (let i = 0; i < files.length; i += 8) {
    const parsed = await Promise.all(files.slice(i, i + 8).map(async (entry) => {
      try {
        const result = await captureLocalCommand("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", join(dir, entry.name)], { timeout: 3_000 });
        if (result.code === 0) return record(JSON.parse(result.stdout));
      } catch { /* An unreadable LaunchAgent does not establish a valid timed job. */ }
      return {};
    }));
    for (const item of parsed) {
      if (typeof item.Label !== "string" || !loaded.has(item.Label)) continue;
      const label = field(item.Label);
      const isInterval = typeof item.StartInterval === "number" && item.StartInterval > 0;
      if (!isInterval && !item.StartCalendarInterval) continue;
      rows.push({ id: "launchd/" + label, name: label, source: "mac", enabled: true,
        running: loaded.get(item.Label)?.pid !== "-", rule: isInterval ? "StartInterval (" + item.StartInterval + "s)" : "StartCalendarInterval" });
    }
  }
  return rows;
}

async function userCron() {
  const result = await captureLocalCommand("/usr/bin/crontab", ["-l"], { timeout: 4_000 });
  if (result.code !== 0) {
    if (/no crontab for/i.test(result.stderr)) return [];
    throw new Error("crontab unavailable");
  }
  return result.stdout.split("\n").flatMap((line, index): Row[] => {
    // Cron payloads and environment assignments stay on the host.
    const fields = /^\s*((?:[\dA-Za-z*/,-]+\s+){5})\S/.exec(line)?.[1].trim().replace(/\s+/g, " ");
    const alias = /^\s*(@(?:hourly|daily|midnight|weekly|monthly|yearly|annually))\s+\S/.exec(line)?.[1];
    return fields || alias ? [{ id: "cron/" + index, name: "cron " + (index + 1), source: "mac", enabled: true, rule: fields ?? alias }] : [];
  });
}

export async function readLocalSchedules(config: ConnectionConfig, dataDir: string): Promise<SourceResult[]> {
  const source = async (id: Source, list: () => Promise<Row[]>): Promise<SourceResult> => {
    try { return { source: id, available: true, jobs: await list() }; }
    catch { return { source: id, available: false, jobs: [] }; }
  };
  return Promise.all([
    source("openclaw", async () => {
      if (await connectionState("openclaw", config, dataDir) !== "ready") throw new Error("Gateway unavailable");
      const result = await captureLocalCommand(config.openclawBin, ["cron", "list", "--all", "--json"], { timeout: 7_000, maxBytes: 2_000_000 });
      if (result.code !== 0) throw new Error("OpenClaw scheduled jobs unavailable");
      return normalize("openclaw", JSON.parse(result.stdout));
    }),
    source("hermes", async () => {
      const file = join(config.hermesHome, "cron", "jobs.json");
      return normalize("hermes", await readLocalJson(file));
    }),
    source("mac", async () => {
      if (process.platform !== "darwin") throw new Error("This computer is not a Mac");
      const results = await Promise.allSettled([userLaunchAgents(), userCron()]);
      const jobs = results.flatMap(result => result.status === "fulfilled" ? result.value : []);
      if (results.every(result => result.status === "rejected")) throw new Error("User schedulers unavailable");
      return jobs;
    }),
  ]);
}
