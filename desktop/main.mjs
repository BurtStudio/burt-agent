// Burt desktop shell (macOS). The existing Burt web server runs as a private
// sidecar on the centrally approved Node; this window only shows its UI.
// The renderer has no Node access and no preload. Credentials stay in this process.
import { app, BrowserWindow, Menu, dialog, session, shell } from "electron";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ORIGIN = "https://burt.desktop"; // fixed HTTPS origin the server checks; never reachable on the network
const USER = "burt";
const here = dirname(fileURLToPath(import.meta.url));

app.setName("Burt");
// BURT_DESKTOP_USER_DATA isolates test runs from the real profile.
const userDataOverride = process.env.BURT_DESKTOP_USER_DATA;
app.setPath("userData", userDataOverride && userDataOverride.startsWith("/") ? userDataOverride : join(app.getPath("appData"), "Burt"));
if (!app.requestSingleInstanceLock()) app.exit(0);

const serverRoot = app.isPackaged ? join(process.resourcesPath, "server") : join(here, "build", "server");
const nodeBin = join(serverRoot, "node", "bin", "node");
const devTools = !app.isPackaged || process.env.BURT_DESKTOP_DEVTOOLS === "1";

// ---- tiny localisation for native menus and dialogs -------------------------
const locale = app.getLocale().startsWith("zh") ? "zh" : app.getLocale().startsWith("ja") ? "ja" : "en";
const T = {
  file: { zh: "文件", en: "File", ja: "ファイル" },
  open: { zh: "打开文件夹…", en: "Open Folder…", ja: "フォルダーを開く…" },
  reveal: { zh: "在访达中显示数据文件夹", en: "Show Data Folder in Finder", ja: "データフォルダーを Finder で表示" },
  pick: { zh: "选择 Burt 要工作的项目文件夹", en: "Choose the project folder Burt works in", ja: "Burt が作業するプロジェクトフォルダーを選択" },
  switchQ: { zh: "切换文件夹会重启后台服务，正在运行的任务会停止。继续吗？", en: "Switching folders restarts the background service and stops running tasks. Continue?", ja: "フォルダーを切り替えるとバックグラウンドサービスが再起動し、実行中のタスクは停止します。続行しますか？" },
  cont: { zh: "继续", en: "Continue", ja: "続行" },
  cancel: { zh: "取消", en: "Cancel", ja: "キャンセル" },
  failed: { zh: "Burt 后台服务没有启动", en: "Burt's background service did not start", ja: "Burt のバックグラウンドサービスが起動しませんでした" },
  exited: { zh: "Burt 后台服务意外退出", en: "Burt's background service stopped unexpectedly", ja: "Burt のバックグラウンドサービスが予期せず終了しました" },
  restart: { zh: "重新启动", en: "Restart", ja: "再起動" },
  quit: { zh: "退出", en: "Quit", ja: "終了" },
  logs: { zh: "日志：", en: "Log: ", ja: "ログ：" },
};
const t = (key) => T[key][locale];

// ---- persistent desktop state ------------------------------------------------
const userData = app.getPath("userData");
const dirs = { data: join(userData, "data"), run: join(userData, "run"), logs: join(userData, "logs") };
const stateFile = join(userData, "desktop.json");
function ensureDirs() {
  for (const dir of Object.values(dirs)) { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700); }
}
function readState() { try { return JSON.parse(readFileSync(stateFile, "utf8")); } catch { return {}; } }
function writeState(patch) {
  const next = { ...readState(), ...patch }, tmp = `${stateFile}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, stateFile);
}

// ---- helpers -------------------------------------------------------------------
const logFile = () => join(dirs.logs, "server.log");
function log(line) { try { appendFileSync(logFile(), line.endsWith("\n") ? line : line + "\n"); } catch { /* logging is best effort */ } }
function rotateLog() {
  try { if (statSync(logFile()).size > 5 * 1024 * 1024) renameSync(logFile(), logFile() + ".1"); } catch { /* no log yet */ }
}
function tail(n = 12) { try { return readFileSync(logFile(), "utf8").trimEnd().split("\n").slice(-n).join("\n"); } catch { return ""; } }

function portFree(port) {
  return new Promise((resolve) => {
    const probe = createServer().once("error", () => resolve(false)).once("listening", () => probe.close(() => resolve(true)));
    probe.listen(port, "127.0.0.1");
  });
}
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = probe.address(); probe.close(() => resolve(port));
    });
  });
}
// A stable port keeps the window's origin, so UI preferences in localStorage survive restarts.
async function choosePort() {
  const saved = readState().port;
  if (Number.isInteger(saved) && saved >= 1024 && saved <= 65535 && await portFree(saved)) return saved;
  const port = await freePort(); writeState({ port }); return port;
}

// GUI apps start with a minimal PATH; agents should see the same tools as the user's shell.
function loginPath() {
  const fallback = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  return new Promise((resolve) => {
    const sh = process.env.SHELL && process.env.SHELL.startsWith("/") ? process.env.SHELL : "/bin/zsh";
    execFile(sh, ["-ilc", 'printf "__BURT_PATH__%s__BURT_PATH__" "$PATH"'], { timeout: 5000, env: { HOME: homedir(), USER: process.env.USER ?? "", SHELL: sh } }, (_err, stdout) => {
      const found = /__BURT_PATH__(.*?)__BURT_PATH__/s.exec(String(stdout ?? ""))?.[1];
      resolve(found && found.includes("/usr/bin") ? found : fallback);
    });
  });
}

function request(port, auth, path = "/") {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path, headers: { Authorization: auth }, timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on("error", () => resolve(0)); req.on("timeout", () => { req.destroy(); resolve(0); });
  });
}

// ---- sidecar -------------------------------------------------------------------
let server = null;      // { child, port, auth, origin, stopping }
let win = null;
let quitting = false;
let headerHook = null;

async function startServer(workspace) {
  ensureDirs(); rotateLog();
  if (!existsSync(nodeBin) || !existsSync(join(serverRoot, "dist", "cli.js"))) throw new Error(`server bundle missing at ${serverRoot}`);
  const port = await choosePort();
  // Per-launch administrator password. It exists on disk only until the server has read it.
  const password = randomBytes(32).toString("base64url");
  const runDir = realpathSync(dirs.run), pwFile = join(runDir, "admin-password");
  rmSync(pwFile, { force: true });
  writeFileSync(pwFile, password + "\n", { mode: 0o600, flag: "wx" });
  const auth = "Basic " + Buffer.from(`${USER}:${password}`).toString("base64");
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("ELECTRON_") || key === "NODE_OPTIONS") delete env[key];
  Object.assign(env, {
    PATH: `${await loginPath()}:${dirname(nodeBin)}`,
    BURT_DATA_DIR: dirs.data,
    BURT_ADMIN_USER: USER,
    BURT_ADMIN_PASSWORD_FILE: pwFile,
    BURT_PUBLIC_ORIGIN: ORIGIN,
    BURT_DESKTOP: "1",
    NODE_ENV: "production",
  });
  log(`\n--- ${new Date().toISOString()} start port=${port} workspace=${workspace}`);
  const child = spawn(nodeBin, [join(serverRoot, "dist", "cli.js"), "web", "--port", String(port), "--host", "127.0.0.1"], { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] });
  const current = { child, port, auth, origin: `http://127.0.0.1:${port}`, stopping: false };
  server = current;
  child.stdout.on("data", (b) => log(String(b)));
  child.stderr.on("data", (b) => log(String(b)));
  let exited = false;
  child.once("exit", (code, signal) => {
    exited = true; rmSync(pwFile, { force: true });
    log(`--- exit code=${code} signal=${signal}`);
    if (server === current) server = null;
    if (!current.stopping && !quitting) void serverDied();
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !exited) {
    if (await request(port, auth) === 200) { rmSync(pwFile, { force: true }); return current; }
    await new Promise((r) => setTimeout(r, 250));
  }
  current.stopping = true; child.kill("SIGKILL");
  throw new Error(exited ? "exited during startup" : "timed out waiting for the server");
}

function stopServer() {
  const current = server;
  if (!current) return Promise.resolve();
  current.stopping = true; server = null;
  return new Promise((resolve) => {
    if (current.child.exitCode !== null || current.child.signalCode !== null) return resolve();
    const timer = setTimeout(() => current.child.kill("SIGKILL"), 5000);
    current.child.once("exit", () => { clearTimeout(timer); resolve(); });
    current.child.kill("SIGTERM");
  });
}

async function serverDied() {
  const { response } = await dialog.showMessageBox({ type: "error", message: t("exited"), detail: `${t("logs")}${logFile()}\n\n${tail()}`, buttons: [t("restart"), t("quit")], defaultId: 0, cancelId: 1 });
  if (response === 0) await boot(); else app.quit();
}

// ---- window ----------------------------------------------------------------------
const burtSession = () => session.fromPartition("persist:burt");

function installHeaderHook(current) {
  const ses = burtSession();
  // Only the main window's requests to this exact server get the credentials.
  // The page's own origin is rewritten to the configured HTTPS origin; "null"
  // (sandboxed plugin iframes) and any other origin are left for the server to reject.
  headerHook = (details, callback) => {
    const headers = details.requestHeaders;
    if (!win || details.webContentsId !== win.webContents.id || !server || server !== current) return callback({ requestHeaders: headers });
    headers.Authorization = current.auth;
    for (const key of Object.keys(headers)) if (key.toLowerCase() === "origin" && headers[key] === current.origin) headers[key] = ORIGIN;
    callback({ requestHeaders: headers });
  };
  ses.webRequest.onBeforeSendHeaders({ urls: [`${current.origin}/*`, `ws://127.0.0.1:${current.port}/*`] }, headerHook);
}

function openExternal(url) {
  try { const u = new URL(url); if (u.protocol === "https:" || u.protocol === "http:") void shell.openExternal(u.href); } catch { /* ignore malformed */ }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 960, minWidth: 900, minHeight: 600, title: "Burt", show: false, backgroundColor: "#ffffff",
    webPreferences: { partition: "persist:burt", contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, spellcheck: false, devTools },
  });
  win.once("ready-to-show", () => win?.show());
  win.on("closed", () => { win = null; });
  win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: "deny" }; });
  win.webContents.on("will-navigate", (event, url) => {
    if (server && url.startsWith(server.origin + "/")) return;
    event.preventDefault(); openExternal(url);
  });
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
}

function showApp() {
  if (!server) return;
  if (!win) createWindow();
  void win.loadURL(server.origin + "/");
}

async function chooseWorkspace() {
  const { canceled, filePaths } = await dialog.showOpenDialog({ title: t("pick"), message: t("pick"), properties: ["openDirectory", "createDirectory"] });
  return canceled || !filePaths[0] ? null : realpathSync(filePaths[0]);
}

async function boot() {
  let workspace = readState().workspace;
  if (typeof workspace !== "string" || !existsSync(workspace)) {
    workspace = await chooseWorkspace();
    if (!workspace) { app.quit(); return; }
    writeState({ workspace });
  }
  try {
    const current = await startServer(workspace);
    installHeaderHook(current);
    showApp();
  } catch (error) {
    const { response } = await dialog.showMessageBox({ type: "error", message: t("failed"), detail: `${error instanceof Error ? error.message : String(error)}\n${t("logs")}${logFile()}\n\n${tail()}`, buttons: [t("restart"), t("quit")], defaultId: 0, cancelId: 1 });
    if (response === 0) await boot(); else app.quit();
  }
}

async function switchWorkspace() {
  const { response } = await dialog.showMessageBox({ type: "question", message: t("switchQ"), buttons: [t("cont"), t("cancel")], defaultId: 0, cancelId: 1 });
  if (response !== 0) return;
  const workspace = await chooseWorkspace();
  if (!workspace) return;
  writeState({ workspace });
  await stopServer();
  await boot();
}

function buildMenu() {
  const template = [
    { role: "appMenu" },
    { label: t("file"), submenu: [
      { label: t("open"), accelerator: "CmdOrCtrl+O", click: () => void switchWorkspace() },
      { label: t("reveal"), click: () => void shell.openPath(userData) },
      { type: "separator" },
      { role: "close" },
    ] },
    { role: "editMenu" },
    { role: "viewMenu", submenu: [
      { role: "reload" }, { role: "forceReload" }, ...(devTools ? [{ role: "toggleDevTools" }] : []),
      { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" },
    ] },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---- lifecycle -------------------------------------------------------------------
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } else showApp(); });
app.on("activate", () => { if (!win) showApp(); });
app.on("window-all-closed", () => { /* macOS: keep running in the Dock; tasks continue */ });
app.on("web-contents-created", (_event, contents) => {
  contents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: "deny" }; });
});
app.on("before-quit", (event) => {
  if (quitting || !server) return;
  event.preventDefault(); quitting = true;
  void stopServer().finally(() => app.quit());
});

app.whenReady().then(() => {
  const ses = burtSession();
  // Copy buttons need clipboard writes; everything else (camera, notifications, …) is denied.
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === "clipboard-sanitized-write"));
  ses.setPermissionCheckHandler((_wc, permission) => permission === "clipboard-sanitized-write");
  buildMenu();
  void boot();
});
