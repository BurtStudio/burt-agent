const { contextBridge, ipcRenderer } = require("electron");

if (process.platform === "darwin" && process.isMainFrame) {
  contextBridge.exposeInMainWorld("burtMacDesktop", {
    pickNewProjectFolder: () => ipcRenderer.invoke("burt:project-folder:pick"),
    pickHermesPath: kind => ipcRenderer.invoke("burt:hermes-path:pick", kind),
    obsidianMemory: (action, input) => ipcRenderer.invoke("burt:obsidian-memory", action, input),
  });
}

contextBridge.exposeInMainWorld("burtSpendReceipt", {
  open: payload => ipcRenderer.invoke("burt:spend-receipt:open", payload),
  read: () => ipcRenderer.invoke("burt:spend-receipt:read"),
});
