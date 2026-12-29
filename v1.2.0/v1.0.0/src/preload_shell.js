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
  onSwitchTab: (cb) => ipcRenderer.on("hw:switch-tab", (_e, tab) => cb(tab))
});
