const { contextBridge, ipcRenderer } = require("electron");

const serialState = { scale: false, analyser: false };

const desktopApi = {
  isDesktopApp: true,
  platform: process.platform,
  printThermal: (widthMode, title, text) => ipcRenderer.invoke("print:thermal", { widthMode, title, text }),
  printPage: (title) => ipcRenderer.invoke("print:page", { title }),
  printHtml: (title, html, kind) => ipcRenderer.invoke("print:html", { title, html, kind: kind || "a4" }),
  openSerialPicker: (kind, baud) => ipcRenderer.send("hw:open-picker", { kind, baud }),
  disconnectSerial: (kind) => ipcRenderer.invoke("hw:disconnect", { kind }),
  sendSerial: (kind, cmd) => ipcRenderer.invoke("hw:send", { kind, cmd }),
  isSerialOpen: (kind) => !!serialState[kind],
  getHardwareState: () => ipcRenderer.invoke("hw:state"),
  openHardwareWindow: (tab) => ipcRenderer.send("ui:open-hw-window", { tab: tab || "devices" })
};

// Expose native Desktop API AND drop-in AndroidBridge compatibility for existing Web ERP JS hooks
contextBridge.exposeInMainWorld("AmpsDesktopBridge", desktopApi);
contextBridge.exposeInMainWorld("AndroidBridge", {
  printThermal: (widthMode, title, text) => { ipcRenderer.invoke("print:thermal", { widthMode, title, text }); },
  printPage: (title) => { ipcRenderer.invoke("print:page", { title }); },
  openSerialPicker: (kind, baud) => { ipcRenderer.send("hw:open-picker", { kind, baud }); },
  disconnectSerial: (kind) => { ipcRenderer.invoke("hw:disconnect", { kind }); },
  sendSerial: (kind, cmd) => { ipcRenderer.invoke("hw:send", { kind, cmd }); },
  isSerialOpen: (kind) => !!serialState[kind]
});

// Forward persistent main-process hardware events into the live ERP page
ipcRenderer.on("hw:status", (_ev, payload) => {
  if (!payload || !payload.kind) return;
  serialState[payload.kind] = String(payload.status || "").startsWith("connected");
  try {
    if (typeof window.onAndroidSerialStatus === "function") {
      window.onAndroidSerialStatus(payload.kind, payload.status);
    }
  } catch (_e) {}
});

ipcRenderer.on("hw:data", (_ev, payload) => {
  if (!payload || !payload.kind) return;
  try {
    if (typeof window.onAndroidSerialData === "function") {
      window.onAndroidSerialData(payload.kind, payload.line);
    }
  } catch (_e) {}
});
