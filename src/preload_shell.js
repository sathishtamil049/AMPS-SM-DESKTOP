const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("AmpsShellApi", {
  // Navigation & Window Controls
  navBack: () => ipcRenderer.send("nav:back"),
  navForward: () => ipcRenderer.send("nav:forward"),
  navRefreshKeepHw: () => ipcRenderer.send("nav:refresh"),
  navZoom: (delta) => ipcRenderer.send("nav:zoom", delta),
  openHardwareWindow: (tab) => ipcRenderer.send("ui:open-hw-window", { tab: tab || "devices" }),
  minimizeToTray: () => ipcRenderer.send("ui:to-tray"),
  checkUpdates: () => ipcRenderer.invoke("app:check-updates"),
  openExternal: (url) => ipcRenderer.invoke("app:open-external", url),

  // Config & Hardware
  getConfig: () => ipcRenderer.invoke("cfg:get"),
  saveConfig: (partial) => ipcRenderer.invoke("cfg:save", partial),
  getPresets: () => ipcRenderer.invoke("hw:presets"),
  listPorts: () => ipcRenderer.invoke("hw:list-ports"),
  getHardwareState: () => ipcRenderer.invoke("hw:state"),
  connectSerial: (kind, comPath, baud) => ipcRenderer.invoke("hw:connect-serial", { kind, comPath, baud }),
  connectTcp: (kind, host, port) => ipcRenderer.invoke("hw:connect-tcp", { kind, host, port }),
  disconnectHw: (kind) => ipcRenderer.invoke("hw:disconnect", { kind }),
  sendHwCmd: (kind, cmd) => ipcRenderer.invoke("hw:send", { kind, cmd }),
  triggerDemoReading: () => ipcRenderer.invoke("hw:demo"),
  armNextSample: () => ipcRenderer.invoke("hw:next-sample"),
  acceptNextSample: () => ipcRenderer.invoke("hw:accept-next"),
  testShiftPrint: (widthMode) => ipcRenderer.invoke("print:test-shift", { widthMode }),

  // PrintHost
  listPrinters: () => ipcRenderer.invoke("print:list-printers"),
  getPrintHostStatus: () => ipcRenderer.invoke("print:status"),
  testThermalPrint: (widthMode) => ipcRenderer.invoke("print:test-thermal", { widthMode }),
  testA4Print: () => ipcRenderer.invoke("print:test-a4"),

  // Live Listeners
  onHardwareStatus: (cb) => ipcRenderer.on("hw:status", (_e, p) => cb(p)),
  onHardwareConsole: (cb) => ipcRenderer.on("hw:console", (_e, line) => cb(line)),
  onHardwareData: (cb) => ipcRenderer.on("hw:data", (_e, p) => cb(p)),
  onPrintHostStatus: (cb) => ipcRenderer.on("print:status", (_e, p) => cb(p)),
  onNavState: (cb) => ipcRenderer.on("nav:state", (_e, p) => cb(p)),
  onSwitchTab: (cb) => ipcRenderer.on("hw:switch-tab", (_e, tab) => cb(tab)),

  // Stage 2: Offline SQLite Counter & Sync
  openOfflineWindow: () => ipcRenderer.send("ui:open-offline-window"),
  offlineGetSummary: () => ipcRenderer.invoke("offline:summary"),
  offlineGetMembers: () => ipcRenderer.invoke("offline:members"),
  offlineLookupRate: (animal, fat, snf) => ipcRenderer.invoke("offline:rate", { animal, fat, snf }),
  offlineAddEntry: (entry) => ipcRenderer.invoke("offline:add", entry),
  offlineGetQueue: () => ipcRenderer.invoke("offline:queue"),
  offlineDelete: (uuid) => ipcRenderer.invoke("offline:delete", uuid),
  offlineClearSynced: () => ipcRenderer.invoke("offline:clear-synced"),
  offlineReprint: (uuid) => ipcRenderer.invoke("offline:reprint", uuid),
  offlineSyncCatalog: () => ipcRenderer.invoke("offline:sync-catalog"),
  offlineSyncPending: () => ipcRenderer.invoke("offline:sync-pending"),
  onOfflineSummary: (cb) => ipcRenderer.on("offline:summary", (_e, p) => cb(p)),

  // Stage 2: Local 4-Digit Counter PIN Lock
  lockNow: () => ipcRenderer.invoke("lock:now"),
  unlockWithPin: (pin) => ipcRenderer.invoke("lock:unlock", pin),
  setLockPin: (pin) => ipcRenderer.invoke("lock:set-pin", pin),
  getLockState: () => ipcRenderer.invoke("lock:state"),
  onLockState: (cb) => ipcRenderer.on("lock:state", (_e, p) => cb(p)),

  // v1.2.1: Session RBAC & SaaS Plan Entitlements
  getSessionStatus: () => ipcRenderer.invoke("session:status"),
  refreshSessionStatus: () => ipcRenderer.invoke("session:refresh"),
  onSessionStatus: (cb) => ipcRenderer.on("session:status", (_e, p) => cb(p)),
  openSubscription: (lockedKey) => ipcRenderer.send("ui:open-subscription", lockedKey || "")
});
