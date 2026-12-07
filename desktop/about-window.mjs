import { app, BrowserWindow, nativeImage, screen, shell } from "electron";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { preferredMacDisplay } from "./window-bounds.mjs";

const page = fileURLToPath(new URL("./about.html", import.meta.url));
const repository = "https://github.com/BurtStudio/burt-agent";
const links = new Set([repository, repository + "/releases"]);
const titles = { zh: "关于 Burt", en: "About Burt", ja: "Burt について" };
let aboutWindow;

export function aboutTitle(locale) {
  return titles[locale];
}

function buildDate() {
  if (!app.isPackaged) return "";
  try {
    const metadata = JSON.parse(readFileSync(join(process.resourcesPath, "desktop-build.json"), "utf8"));
    const date = new Date(metadata.builtAt);
    return typeof metadata.builtAt === "string" && date.toISOString() === metadata.builtAt ? metadata.builtAt : "";
  } catch {
    return "";
  }
}

export async function showAbout(parent, locale) {
  if (aboutWindow) {
    if (aboutWindow.isVisible()) aboutWindow.focus();
    return;
  }
  const preferred = parent && !parent.isDestroyed()
    ? screen.getDisplayMatching(parent.getBounds())
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const { workArea } = preferredMacDisplay(screen.getAllDisplays(), screen.getPrimaryDisplay().id, preferred);
  const width = Math.min(410, workArea.width);
  const height = Math.min(390, workArea.height);
  const popup = new BrowserWindow({
    x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + Math.round((workArea.height - height) / 2),
    width, height, show: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
    backgroundColor: "#f8f7f4", title: aboutTitle(locale),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: false },
  });
  aboutWindow = popup;
  popup.once("closed", () => { aboutWindow = undefined; });
  popup.webContents.on("will-navigate", event => event.preventDefault());
  popup.webContents.setWindowOpenHandler(({ url }) => {
    if (links.has(url)) void shell.openExternal(url).catch(() => {});
    return { action: "deny" };
  });
  try {
    const icon = nativeImage.createFromNamedImage("NSApplicationIcon").resize({ width: 160 });
    await popup.loadFile(page, { query: {
      locale, version: app.getVersion(), builtAt: buildDate(), icon: icon.isEmpty() ? "" : icon.toDataURL(),
    } });
    if (popup.isDestroyed()) return;
    const contentHeight = await popup.webContents.executeJavaScript(
      "Math.ceil(document.querySelector('main').getBoundingClientRect().height)",
    );
    if (popup.isDestroyed()) return;
    const titleBar = popup.getBounds().height - popup.getContentBounds().height;
    const fittedHeight = Math.min(contentHeight + titleBar, workArea.height);
    popup.setBounds({
      y: workArea.y + Math.round((workArea.height - fittedHeight) / 2),
      height: fittedHeight,
    });
    popup.show();
  } catch (error) {
    if (!popup.isDestroyed()) popup.destroy();
    throw error;
  }
}
