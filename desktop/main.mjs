// Burt desktop shell (macOS). The existing Burt web server runs as a private
// sidecar on the centrally approved Node; this window only shows its UI.
// The renderer has no Node access. Credentials stay in this process.
import { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, screen, session, shell } from "electron";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { fillsWindowArea, fitWindowBounds, initialWindowBounds, isWindowBounds, minimumWindowSize, preferredMacDisplay, receiptWindowBounds, sameWindowBounds, sameWindowSize } from "./window-bounds.mjs";
import { aboutTitle, showAbout } from "./about-window.mjs";
import { obsidianMemory } from "./obsidian-memory.mjs";
import { mobileAccessConfig, newMobileLogin, startMobileAccess } from "./mobile-access.mjs";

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
const multiProject = process.platform === "darwin";

// ---- tiny localisation for native menus and dialogs -------------------------
const locale = app.getLocale().startsWith("zh") ? "zh" : app.getLocale().startsWith("ja") ? "ja" : "en";
const T = {
  file: { zh: "文件", en: "File", ja: "ファイル" },
  open: { zh: "打开文件夹…", en: "Open Folder…", ja: "フォルダーを開く…" },
  reveal: { zh: "在访达中显示数据文件夹", en: "Show Data Folder in Finder", ja: "データフォルダーを Finder で表示" },
  mobileAccess: { zh: "iPhone 登录…", en: "iPhone sign-in…", ja: "iPhone ログイン…" },
  mobileReplace: { zh: "生成新密码后，iPhone 需要重新登录。", en: "Creating a new password requires your iPhone to sign in again.", ja: "新しいパスワードを作成すると、iPhone で再ログインが必要です。" },
  mobileGenerate: { zh: "生成密码", en: "Create password", ja: "パスワードを作成" },
  mobileCopy: { zh: "复制密码", en: "Copy password", ja: "パスワードをコピー" },
  mobileDetails: { zh: "在 iPhone 的 Burt 中输入上面的地址，使用用户名 burt 登录。密码可复制到通用剪贴板。", en: "Open the address above in Burt on your iPhone and sign in as burt. You can copy the password using Universal Clipboard.", ja: "iPhone の Burt で上のアドレスを開き、ユーザー名 burt でログインしてください。パスワードはユニバーサルクリップボードでコピーできます。" },
  mobileFailed: { zh: "iPhone 登录入口启动失败", en: "Could not start iPhone access", ja: "iPhone アクセスを起動できませんでした" },
  fillDisplay: { zh: "填满当前屏幕", en: "Fill Current Screen", ja: "現在の画面いっぱいに表示" },
  pick: { zh: "选择 Burt 要工作的项目文件夹", en: "Choose the project folder Burt works in", ja: "Burt が作業するプロジェクトフォルダーを選択" },
  newProject: { zh: "新建项目", en: "New project", ja: "新しいプロジェクト" },
  newProjectHint: { zh: "请新建一个文件夹，然后选择它。", en: "Create a new folder, then select it.", ja: "新しいフォルダーを作成して選択してください。" },
  addFolder: { zh: "添加项目", en: "Add Project", ja: "プロジェクトを追加" },
  pickHermes: { zh: "选择 Hermes 程序", en: "Choose the Hermes executable", ja: "Hermes の実行ファイルを選択" },
  pickHermesHome: { zh: "选择 Hermes 配置目录", en: "Choose the Hermes configuration folder", ja: "Hermes の設定フォルダーを選択" },
  switchQ: { zh: "切换文件夹会重启后台服务，正在运行的任务会停止。继续吗？", en: "Switching folders restarts the background service and stops running tasks. Continue?", ja: "フォルダーを切り替えるとバックグラウンドサービスが再起動し、実行中のタスクは停止します。続行しますか？" },
  cont: { zh: "继续", en: "Continue", ja: "続行" },
  cancel: { zh: "取消", en: "Cancel", ja: "キャンセル" },
  failed: { zh: "Burt 后台服务没有启动", en: "Burt's background service did not start", ja: "Burt のバックグラウンドサービスが起動しませんでした" },
  projectFailed: { zh: "无法打开该项目", en: "Could not open this project", ja: "プロジェクトを開けませんでした" },
  exited: { zh: "Burt 后台服务意外退出", en: "Burt's background service stopped unexpectedly", ja: "Burt のバックグラウンドサービスが予期せず終了しました" },
  restart: { zh: "重新启动", en: "Restart", ja: "再起動" },
  quit: { zh: "退出", en: "Quit", ja: "終了" },
  logs: { zh: "日志：", en: "Log: ", ja: "ログ：" },
};
const t = (key) => T[key][locale];

// ---- persistent desktop state ------------------------------------------------
const userData = app.getPath("userData");
const dirs = { data: join(userData, "data"), run: join(userData, "run"), logs: join(userData, "logs") };
const startupFolder = join(userData, ".workspace");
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

function registerProject(current, directory) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ directory });
    const req = http.request({
      host: "127.0.0.1", port: current.port, path: "/api/projects", method: "POST", timeout: 5000,
      headers: { Authorization: current.auth, Origin: ORIGIN, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, res => {
      let reply = "";
      res.setEncoding("utf8");
      res.on("data", data => { reply += data; });
      res.on("error", reject);
      res.on("end", () => {
        try {
          const project = JSON.parse(reply);
          if (![200, 201].includes(res.statusCode) || typeof project.id !== "string" || !/^(current|[0-9a-f-]{36})$/.test(project.id)) throw new Error(t("projectFailed"));
          resolve(project.id);
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error(t("projectFailed"))));
    req.end(body);
  });
}

// ---- sidecar -------------------------------------------------------------------
let server = null;      // { child, port, auth, origin, stopping }
let win = null;
let receiptWindow = null;
let receiptData = null;
let quitting = false;
let headerHook = null;
let stopMobile = null;
let changingMobileLogin = false;

async function openMobileAccess(reset = false) {
  const config = mobileAccessConfig(readState().mobileAccess);
  if (!config || changingMobileLogin || (!reset && stopMobile)) return;
  changingMobileLogin = true;
  try {
    if (reset && config.verifier) {
      const { response } = await dialog.showMessageBox({
        message: config.origin, detail: t("mobileReplace"),
        buttons: [t("mobileGenerate"), t("cancel")], cancelId: 1, defaultId: 1,
      });
      if (response === 1) return;
    }
    const login = reset || !config.verifier ? newMobileLogin() : null;
    if (stopMobile) {
      await stopMobile();
      stopMobile = null;
    }
    const settings = { origin: config.origin, port: config.port, verifier: login?.verifier ?? config.verifier };
    stopMobile = await startMobileAccess(settings, () => server, ORIGIN);
    if (!login) return;
    writeState({ mobileAccess: settings });
    // Confirm the externally served HTTPS origin with the credential still in memory.
    const check = https.get(new URL(multiProject ? "/api/projects" : "/", config.origin), {
      auth: `${login.username}:${login.password}`, timeout: 8000,
    }, reply => {
      reply.resume();
      log(`iPhone access HTTPS login check: HTTP ${reply.statusCode}`);
    });
    check.on("timeout", () => check.destroy());
    check.on("error", () => log("iPhone access HTTPS login check could not connect."));
    const { response } = await dialog.showMessageBox({
      message: config.origin, detail: t("mobileDetails"),
      buttons: [t("mobileCopy"), t("cancel")], cancelId: 1,
    });
    if (response === 0) clipboard.writeText(login.password);
  } catch (error) {
    log(`iPhone access failed: ${error.code ?? error.name}`);
    void dialog.showMessageBox({ type: "error", message: t("mobileFailed") });
  } finally {
    changingMobileLogin = false;
  }
}

async function startServer(workspace) {
  ensureDirs(); rotateLog();
  if (!existsSync(nodeBin) || !existsSync(join(serverRoot, "dist", "cli.js"))) throw new Error(`server bundle missing at ${serverRoot}`);
  const port = await choosePort();
  // Per-launch administrator password. It exists on disk only until the server has read it.
  const password = randomBytes(32).toString("base64url");
  const runDir = realpathSync(dirs.run), pwFile = join(runDir, "admin-password");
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
    BURT_PROJECTLESS_START: multiProject && existsSync(startupFolder) && workspace === realpathSync(startupFolder) ? "1" : "0",
    NODE_ENV: "production",
  });
  rmSync(pwFile, { force: true });
  writeFileSync(pwFile, password + "\n", { mode: 0o600, flag: "wx" });
  log(`\n--- ${new Date().toISOString()} start port=${port} workspace=${workspace}`);
  let child;
  try {
    const args = [join(serverRoot, "dist", "cli.js"), "web", "--port", String(port), "--host", "127.0.0.1"];
    if (multiProject) args.push("--projects-root", parse(workspace).root);
    child = spawn(nodeBin, args, { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    rmSync(pwFile, { force: true });
    throw error;
  }
  const current = { child, port, auth, origin: `http://127.0.0.1:${port}`, stopping: false };
  server = current;
  let failure = null;
  let ready = false;
  const ended = (reason) => {
    if (failure !== null) return;
    failure = reason;
    rmSync(pwFile, { force: true });
    log(`--- ${reason}`);
    if (server !== current) return;
    server = null;
    if (ready && !current.stopping && !quitting) void serverDied();
  };
  child.on("error", error => {
    // A failed spawn can emit error without ever emitting exit.
    const reason = `Background process error (${error.code ?? error.name})`;
    if (child.pid === undefined) ended(reason);
    else log(`--- ${reason}`);
  });
  child.once("exit", (code, signal) => ended(`Background process exited (code=${code}, signal=${signal})`));
  child.stdout?.on("data", (b) => log(String(b)));
  child.stderr?.on("data", (b) => log(String(b)));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !failure && !current.stopping && !quitting) {
    if (await request(port, auth) === 200 && !failure && !current.stopping && !quitting) {
      rmSync(pwFile, { force: true });
      ready = true;
      return current;
    }
    if (failure) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if (server === current) await stopServer();
  throw new Error(failure ?? "Timed out waiting for the background service");
}

function stopServer() {
  const current = server;
  if (!current) return Promise.resolve();
  current.stopping = true; server = null;
  return new Promise((resolve) => {
    if (current.child.pid === undefined || current.child.exitCode !== null || current.child.signalCode !== null) return resolve();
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
  // The secondary window can only load the receipt's static resources.
  // The page's own origin is rewritten to the configured HTTPS origin; "null"
  // (sandboxed plugin iframes) and any other origin are left for the server to reject.
  headerHook = (details, callback) => {
    const headers = details.requestHeaders;
    if (!win || server !== current) return callback({ requestHeaders: headers });
    const mainRequest = details.webContentsId === win.webContents.id;
    const receiptAsset = receiptWindow && !receiptWindow.isDestroyed() && details.webContentsId === receiptWindow.webContents.id &&
      details.method === "GET" && /^\/(?:spend-receipt\.html|app\.css|js\/[a-z0-9-]+\.js)$/.test(new URL(details.url).pathname);
    if (!mainRequest && !receiptAsset) return callback({ requestHeaders: headers });
    headers.Authorization = current.auth;
    for (const key of Object.keys(headers)) if (key.toLowerCase() === "origin" && headers[key] === current.origin) headers[key] = ORIGIN;
    callback({ requestHeaders: headers });
  };
  ses.webRequest.onBeforeSendHeaders({ urls: [`${current.origin}/*`, `ws://127.0.0.1:${current.port}/*`] }, headerHook);
}

const receiptPage = "/spend-receipt.html";
const receiptPreload = join(here, "spend-receipt-preload.cjs");
function receiptPayload(value) {
  const spend = value?.spend;
  if (!spend || !["inputTokens", "outputTokens", "reportedCalls", "runCount"].every(key => Number.isSafeInteger(spend[key]) && spend[key] >= 0) ||
    !["spentToday", "dailyBudgetUsd"].every(key => Number.isFinite(spend[key]) && spend[key] >= 0) ||
    !Number.isFinite(new Date(spend.dayStartedAt).getTime()) || !Number.isSafeInteger(spend.dayStartedAt) ||
    typeof spend.timeZone !== "string" || spend.timeZone.length > 64 ||
    typeof spend.costKnown !== "boolean" || typeof spend.usageKnown !== "boolean" || spend.currency !== "USD") return null;
  try { new Intl.DateTimeFormat("en", { timeZone: spend.timeZone }); } catch { return null; }
  const { inputTokens, outputTokens, reportedCalls, runCount, spentToday, dailyBudgetUsd, dayStartedAt, timeZone, costKnown, usageKnown, currency } = spend;
  return {
    spend: { inputTokens, outputTokens, reportedCalls, runCount, spentToday, dailyBudgetUsd, dayStartedAt, timeZone, costKnown, usageKnown, currency },
    project: typeof value.project === "string" ? value.project.slice(0, 255) : "",
    stale: value.stale === true,
  };
}

ipcMain.handle("burt:spend-receipt:open", async (event, input) => {
  const current = server;
  if (!multiProject || !current || !win || event.sender !== win.webContents ||
    event.senderFrame !== win.webContents.mainFrame || new URL(event.senderFrame.url).origin !== current.origin) return false;
  const bounds = receiptWindowBounds(screen.getAllDisplays(), screen.getPrimaryDisplay().id);
  const payload = receiptPayload(input);
  if (!bounds || !payload) return false;
  receiptWindow?.destroy();
  const popup = new BrowserWindow({
    ...bounds, show: false, maximizable: false, fullscreenable: false, backgroundColor: "#21201f", title: "Burt",
    webPreferences: { partition: "persist:burt", contextIsolation: true, sandbox: true, nodeIntegration: false,
      webSecurity: true, spellcheck: false, devTools, preload: receiptPreload },
  });
  receiptWindow = popup;
  receiptData = payload;
  popup.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  popup.webContents.on("will-navigate", event => event.preventDefault());
  popup.webContents.on("will-attach-webview", event => event.preventDefault());
  popup.once("closed", () => {
    if (receiptWindow === popup) { receiptWindow = null; receiptData = null; }
  });
  try {
    await popup.loadURL(current.origin + receiptPage);
    if (popup.isDestroyed() || current !== server) { if (!popup.isDestroyed()) popup.destroy(); return false; }
    popup.showInactive();
    if (!sameWindowBounds(popup.getBounds(), bounds)) popup.setBounds(bounds);
    return true;
  } catch {
    if (!popup.isDestroyed()) popup.destroy();
    return false;
  }
});

ipcMain.handle("burt:spend-receipt:read", event => {
  if (!server || !receiptWindow || event.sender !== receiptWindow.webContents ||
    event.senderFrame !== receiptWindow.webContents.mainFrame || event.senderFrame.url !== server.origin + receiptPage) return null;
  return receiptData;
});

function openExternal(url) {
  try { const u = new URL(url); if (u.protocol === "https:" || u.protocol === "http:") void shell.openExternal(u.href); } catch { /* ignore malformed */ }
}

ipcMain.handle("burt:project-folder:pick", async event => {
  if (!multiProject || !server || !win || event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame || new URL(event.senderFrame.url).origin !== server.origin) return null;
  const workspace = readState().workspace;
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: t("newProject"), message: t("newProjectHint"), buttonLabel: t("addFolder"),
    defaultPath: typeof workspace === "string" && (!existsSync(startupFolder) || workspace !== realpathSync(startupFolder))
      ? dirname(workspace) : homedir(),
    properties: ["openDirectory", "createDirectory"],
  });
  return canceled ? null : filePaths[0] ?? null;
});

ipcMain.handle("burt:hermes-path:pick", async (event, kind) => {
  if (!multiProject || !server || !win || event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame || new URL(event.senderFrame.url).origin !== server.origin ||
      (kind !== "program" && kind !== "home")) return null;
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: t(kind === "program" ? "pickHermes" : "pickHermesHome"),
    defaultPath: homedir(), properties: [kind === "program" ? "openFile" : "openDirectory", "showHiddenFiles"],
  });
  return canceled ? null : filePaths[0] ?? null;
});

ipcMain.handle("burt:obsidian-memory", async (event, action, input) => {
  const current = server;
  if (!multiProject || !current || !win || event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame || new URL(event.senderFrame.url).origin !== current.origin) return { error: "OBSIDIAN_UNAVAILABLE" };
  try {
    const memory = obsidianMemory(dirs.data);
    if (action === "list") return memory.list();
    if (action === "read") return memory.read(input?.path);
    if (action === "save") return memory.save(input?.path, input?.revision, input?.text);
    if (action !== "link") return { error: "OBSIDIAN_UNAVAILABLE" };
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: "Obsidian",
      defaultPath: homedir(), properties: ["openDirectory"],
    });
    if (canceled || !filePaths.length || current !== server) return { canceled: true };
    return memory.link(filePaths[0]);
  } catch (e) {
    return { error: /^OBSIDIAN_[A-Z]+$/.test(e.message) ? e.message : "OBSIDIAN_UNAVAILABLE" };
  }
});

function initialMacWindow() {
  const saved = readState().window;
  const preferred = isWindowBounds(saved?.bounds) ? screen.getDisplayMatching(saved.bounds)
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const primaryId = screen.getPrimaryDisplay().id;
  const display = preferredMacDisplay(screen.getAllDisplays(), primaryId, preferred);
  return { display, bounds: initialWindowBounds(display.workArea, saved, { fillWidth: display.id !== primaryId }) };
}

function followDisplay(window, lastDisplay) {
  let moveTimer;
  const isFilled = (bounds, display) => {
    const primary = screen.getPrimaryDisplay();
    return fillsWindowArea(bounds, display.workArea, Math.max(0, primary.workArea.y - primary.bounds.y));
  };
  let lastBounds = window.getBounds();
  function fit() {
    if (window.isDestroyed() || window.isFullScreen() || window.isMinimized()) return;
    const bounds = window.getBounds();
    const display = screen.getDisplayMatching(bounds);
    const area = display.workArea;
    const changed = display.id !== lastDisplay.id || !sameWindowBounds(area, lastDisplay.workArea);
    if (changed) {
      const { minWidth, minHeight } = minimumWindowSize(area);
      window.setMinimumSize(minWidth, minHeight);
    }
    const wasFilled = changed && isFilled(lastBounds, lastDisplay) && sameWindowSize(bounds, lastBounds);
    const next = wasFilled ? area : fitWindowBounds(bounds, area);
    lastDisplay = display;
    if (!sameWindowBounds(bounds, next)) window.setBounds(next);
    lastBounds = window.getBounds();
  }
  window.on("move", () => {
    clearTimeout(moveTimer);
    moveTimer = setTimeout(fit, 180);
  });
  window.on("resized", fit);
  window.on("restore", fit);
  window.on("leave-full-screen", fit);
  const changes = ["display-added", "display-removed", "display-metrics-changed"];
  for (const event of changes) screen.on(event, fit);
  window.on("close", () => {
    const bounds = window.getNormalBounds();
    try { writeState({ window: { bounds, filled: isFilled(bounds, screen.getDisplayMatching(bounds)) } }); }
    catch { log("Could not save window placement."); }
  });
  window.once("closed", () => {
    clearTimeout(moveTimer);
    for (const event of changes) screen.off(event, fit);
  });
}

function fillCurrentDisplay() {
  if (!win || win.isFullScreen()) return;
  if (win.isMinimized()) win.restore();
  const { workArea } = screen.getDisplayMatching(win.getBounds());
  const { minWidth, minHeight } = minimumWindowSize(workArea);
  win.setMinimumSize(minWidth, minHeight);
  win.setBounds(workArea);
}

function createWindow() {
  const placement = multiProject ? initialMacWindow() : null;
  win = new BrowserWindow({
    ...(placement ? {
      ...placement.bounds, ...minimumWindowSize(placement.display.workArea),
      titleBarStyle: "hidden", trafficLightPosition: { x: 13, y: 11 },
    }
      : { width: 1440, height: 960, minWidth: 900, minHeight: 600 }),
    title: "Burt", show: false, backgroundColor: "#ffffff",
    webPreferences: { partition: "persist:burt", contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
      spellcheck: false, devTools, ...(multiProject ? { preload: receiptPreload } : {}) },
  });
  if (placement) followDisplay(win, placement.display);
  const window = win;
  window.once("ready-to-show", () => {
    if (process.argv.includes("--show-inactive")) window.showInactive();
    else window.show();
    // AppKit may constrain the initial frame to the primary display while the window is hidden.
    if (placement && !sameWindowBounds(window.getBounds(), placement.bounds)) window.setBounds(placement.bounds);
  });
  win.on("closed", () => { receiptWindow?.destroy(); win = null; });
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
  try {
    if (typeof workspace !== "string" || !existsSync(workspace)) {
      const registry = join(dirs.data, "projects.json");
      if (multiProject && existsSync(registry)) {
        const saved = JSON.parse(readFileSync(registry, "utf8")).primary;
        if (typeof saved !== "string" || !existsSync(saved)) throw new Error(t("projectFailed"));
        workspace = realpathSync(saved);
      } else if (multiProject) {
        mkdirSync(startupFolder, { recursive: true, mode: 0o700 });
        workspace = realpathSync(startupFolder);
      } else {
        workspace = await chooseWorkspace();
        if (!workspace) { app.quit(); return; }
      }
      writeState({ workspace });
    }
    const current = await startServer(workspace);
    installHeaderHook(current);
    showApp();
  } catch (error) {
    if (quitting) return;
    const { response } = await dialog.showMessageBox({ type: "error", message: t("failed"), detail: `${error instanceof Error ? error.message : String(error)}\n${t("logs")}${logFile()}\n\n${tail()}`, buttons: [t("restart"), t("quit")], defaultId: 0, cancelId: 1 });
    if (response === 0) await boot(); else app.quit();
  }
}

async function switchWorkspace() {
  if (multiProject) {
    const current = server;
    if (!current || !win) return;
    try {
      const directory = await chooseWorkspace();
      if (!directory || current !== server || !win) return;
      const id = await registerProject(current, directory);
      if (current === server && win) await win.loadURL(`${current.origin}/#project/${id}`);
    } catch {
      void dialog.showMessageBox({ type: "error", message: t("projectFailed") });
    }
    return;
  }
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
    ...(multiProject ? [{ label: app.name, submenu: [
      { label: aboutTitle(locale), click: () => void showAbout(win, locale).catch(error => log(`About window failed: ${error.code ?? error.name}`)) },
      { type: "separator" },
      { role: "services" },
      { type: "separator" },
      { role: "hide" }, { role: "hideOthers" }, { role: "unhide" },
      { type: "separator" },
      { role: "quit" },
    ] }] : []),
    { label: t("file"), submenu: [
      { label: t("open"), accelerator: "CmdOrCtrl+O", click: () => void switchWorkspace() },
      { label: t("reveal"), click: () => void shell.openPath(userData) },
      ...(mobileAccessConfig(readState().mobileAccess) ? [{ label: t("mobileAccess"), click: () => void openMobileAccess(true) }] : []),
      { type: "separator" },
      { role: "close" },
    ] },
    { role: "editMenu" },
    { role: "viewMenu", submenu: [
      { role: "reload" }, { role: "forceReload" }, ...(devTools ? [{ role: "toggleDevTools" }] : []),
      { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" },
      ...(multiProject ? [{ label: t("fillDisplay"), click: fillCurrentDisplay }] : []),
      { role: "togglefullscreen" },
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
  if (quitting || (!server && !stopMobile)) return;
  event.preventDefault(); quitting = true;
  void Promise.all([stopServer(), stopMobile?.()]).finally(() => app.quit());
});

app.whenReady().then(() => {
  const ses = burtSession();
  // Copy buttons need clipboard writes; everything else (camera, notifications, …) is denied.
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === "clipboard-sanitized-write"));
  ses.setPermissionCheckHandler((_wc, permission) => permission === "clipboard-sanitized-write");
  buildMenu();
  void boot().then(() => { if (server && !quitting) void openMobileAccess(); });
});
