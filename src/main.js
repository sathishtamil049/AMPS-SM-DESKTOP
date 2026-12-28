const path = require("path");
const fs = require("fs");
const https = require("https");
const http = require("http");
const { app, BrowserWindow, WebContentsView, ipcMain, Menu, Tray, shell, dialog, nativeImage } = require("electron");
const { HardwareManager } = require("./hardwareManager");
const { PrintHostService } = require("./printHost");
const pkg = require("../package.json");

const DEFAULT_SERVER_URL = "https://aavin.smitpark.co.in";
const TOOLBAR_HEIGHT = 46;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let mainWindow = null;
let erpView = null;
let hwWindow = null;
let tray = null;
let isQuitting = false;
let currentZoom = 0;

function getConfigPath() {
  return path.join(app.getPath("userData"), "amps_desktop_config.json");
}

function defaultConfig() {
  return {
    serverUrl: DEFAULT_SERVER_URL,
    autoConnectHardware: true,
    minimizeToTray: true,
    scaleMode: "serial",
    scalePort: "",
    scaleBaud: 9600,
    scaleTcpHost: "192.168.1.50",
    scaleTcpPort: 5001,
    tareCommand: "T",
    analyserMode: "serial",
    analyserPort: "",
    analyserBaud: 2400,
    analyserPreset: "universal_auto",
    analyserTcpHost: "192.168.1.50",
    analyserTcpPort: 5002,
    thermalPrinter: "",
    thermalWidth: "2inch",
    thermalPrintEngine: "win_gdi",
    fontScale2Inch: 11.5,
    fontScale4Inch: 12.5,
    a4Printer: "",
    silentPrint: true
  };
}

let cachedConfig = null;
function getConfig() {
  if (cachedConfig) return cachedConfig;
  const defs = defaultConfig();
  try {
    const p = getConfigPath();
    if (fs.existsSync(p)) {
      const raw = JSON.parse(fs.readFileSync(p, "utf8"));
      cachedConfig = Object.assign({}, defs, raw);
      return cachedConfig;
    }
  } catch (_e) {}
  cachedConfig = defs;
  return cachedConfig;
}

function saveConfig(nextCfg) {
  cachedConfig = Object.assign({}, defaultConfig(), nextCfg);
  try {
    fs.mkdirSync(path.dirname(getConfigPath()), { recursive: true });
    fs.writeFileSync(getConfigPath(), JSON.stringify(cachedConfig, null, 2), "utf8");
  } catch (_e) {}
  return cachedConfig;
}

const hwManager = new HardwareManager(getConfig, saveConfig);
const printHost = new PrintHostService(
  getConfig,
  () => (erpView ? erpView.webContents : null),
  (status) => broadcastToShellAndHw("print:status", status)
);

function broadcastToShellAndHw(channel, payload) {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
  } catch (_e) {}
  try {
    if (hwWindow && !hwWindow.isDestroyed()) hwWindow.webContents.send(channel, payload);
  } catch (_e) {}
}

function broadcastToErp(channel, payload) {
  try {
    if (erpView && erpView.webContents && !erpView.webContents.isDestroyed()) {
      erpView.webContents.send(channel, payload);
    }
  } catch (_e) {}
}

function dispatchSerialToErpMainWorld(eventName, kind, value) {
  try {
    if (!erpView || !erpView.webContents || erpView.webContents.isDestroyed()) return;
    const kq = JSON.stringify(String(kind || ""));
    const vq = JSON.stringify(String(value || ""));
    const js = eventName === "status"
      ? `(function(){try{window._androidSerialOpen=window._androidSerialOpen||{scale:false,analyser:false};window._androidSerialOpen[${kq}]=String(${vq}).startsWith("connected");if(typeof window.onAndroidSerialStatus==="function"){window.onAndroidSerialStatus(${kq},${vq});}}catch(e){}})();`
      : `(function(){try{if(typeof window.onAndroidSerialData==="function"){window.onAndroidSerialData(${kq},${vq});}}catch(e){}})();`;
    erpView.webContents.executeJavaScript(js, true).catch(() => {});
  } catch (_e) {}
}

hwManager.on("status", (p) => {
  broadcastToShellAndHw("hw:status", p);
  broadcastToErp("hw:status", p);
  if (p && p.kind) dispatchSerialToErpMainWorld("status", p.kind, p.status);
});
hwManager.on("data", (p) => {
  broadcastToShellAndHw("hw:data", p);
  broadcastToErp("hw:data", p);
  if (p && p.kind && p.line) dispatchSerialToErpMainWorld("data", p.kind, p.line);
});
hwManager.on("console", (line) => {
  broadcastToShellAndHw("hw:console", line);
});

function layoutErpView() {
  if (!mainWindow || mainWindow.isDestroyed() || !erpView) return;
  const [w, h] = mainWindow.getContentSize();
  erpView.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width: Math.max(200, w), height: Math.max(200, h - TOOLBAR_HEIGHT) });
}

function safeCanGoBack(wc) {
  try {
    if (!wc || wc.isDestroyed()) return false;
    if (wc.navigationHistory && typeof wc.navigationHistory.canGoBack === "function") return !!wc.navigationHistory.canGoBack();
    if (wc.navigationHistory && typeof wc.navigationHistory.canGoBack === "boolean") return wc.navigationHistory.canGoBack;
    if (typeof wc.canGoBack === "function") return !!wc.canGoBack();
  } catch (_e) {}
  return false;
}

function safeCanGoForward(wc) {
  try {
    if (!wc || wc.isDestroyed()) return false;
    if (wc.navigationHistory && typeof wc.navigationHistory.canGoForward === "function") return !!wc.navigationHistory.canGoForward();
    if (wc.navigationHistory && typeof wc.navigationHistory.canGoForward === "boolean") return wc.navigationHistory.canGoForward;
    if (typeof wc.canGoForward === "function") return !!wc.canGoForward();
  } catch (_e) {}
  return false;
}

function safeGoBack(wc) {
  try {
    if (!safeCanGoBack(wc)) return;
    if (wc.navigationHistory && typeof wc.navigationHistory.goBack === "function") wc.navigationHistory.goBack();
    else if (typeof wc.goBack === "function") wc.goBack();
  } catch (_e) {}
}

function safeGoForward(wc) {
  try {
    if (!safeCanGoForward(wc)) return;
    if (wc.navigationHistory && typeof wc.navigationHistory.goForward === "function") wc.navigationHistory.goForward();
    else if (typeof wc.goForward === "function") wc.goForward();
  } catch (_e) {}
}

function pushNavState() {
  if (!erpView || !erpView.webContents || erpView.webContents.isDestroyed()) return;
  const wc = erpView.webContents;
  broadcastToShellAndHw("nav:state", {
    canGoBack: safeCanGoBack(wc),
    canGoForward: safeCanGoForward(wc),
    url: wc.getURL() || ""
  });
}

function createMainWindow() {
  const iconPath = path.join(__dirname, "..", "assets", "icon.png");
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 820,
    minWidth: 960,
    minHeight: 620,
    title: `AMPS-SM Dairy ERP — Desktop v${pkg.version}`,
    icon: iconPath,
    backgroundColor: "#005344",
    webPreferences: {
      preload: path.join(__dirname, "preload_shell.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  Menu.setApplicationMenu(null);
  mainWindow.loadFile(path.join(__dirname, "shell.html"));

  erpView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  mainWindow.contentView.addChildView(erpView);
  layoutErpView();

  const cfg = getConfig();
  const baseUrl = String(cfg.serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, "");
  erpView.webContents.setUserAgent(`${erpView.webContents.getUserAgent()} AMPS-SM-Desktop/${pkg.version}`);
  erpView.webContents.loadURL(`${baseUrl}/login`);

  const syncHwStatusToErp = () => {
    const st = hwManager.getState();
    if (st.scale.connected) {
      broadcastToErp("hw:status", { kind: "scale", status: st.scale.status });
      dispatchSerialToErpMainWorld("status", "scale", st.scale.status);
    }
    if (st.analyser.connected) {
      broadcastToErp("hw:status", { kind: "analyser", status: st.analyser.status });
      dispatchSerialToErpMainWorld("status", "analyser", st.analyser.status);
    }
  };
  erpView.webContents.on("did-finish-load", () => {
    pushNavState();
    syncHwStatusToErp();
    setTimeout(syncHwStatusToErp, 450);
  });
  erpView.webContents.on("did-navigate", pushNavState);
  erpView.webContents.on("did-navigate-in-page", pushNavState);

  erpView.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://") || url.startsWith("https://")) {
      // Allow report print preview popups in a clean child window
      if (url.startsWith(baseUrl) && (url.includes("print") || url.includes("receipt") || url.includes("letterhead"))) {
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            width: 960,
            height: 760,
            icon: iconPath,
            autoHideMenuBar: true,
            webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true }
          }
        };
      }
      shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.on("resize", layoutErpView);
  mainWindow.on("maximize", () => setTimeout(layoutErpView, 40));
  mainWindow.on("unmaximize", () => setTimeout(layoutErpView, 40));

  mainWindow.on("close", (ev) => {
    const c = getConfig();
    if (!isQuitting && c.minimizeToTray) {
      ev.preventDefault();
      mainWindow.hide();
      return;
    }
  });
}

function openHardwareWindow(initialTab = "devices") {
  if (hwWindow && !hwWindow.isDestroyed()) {
    hwWindow.show();
    hwWindow.focus();
    hwWindow.webContents.send("hw:switch-tab", initialTab);
    return;
  }
  const iconPath = path.join(__dirname, "..", "assets", "icon.png");
  hwWindow = new BrowserWindow({
    width: 820,
    height: 680,
    minWidth: 640,
    minHeight: 520,
    parent: mainWindow || undefined,
    title: "AMPS-SM — Hardware Manager & Silent PrintHost",
    icon: iconPath,
    autoHideMenuBar: true,
    backgroundColor: "#F5F7F6",
    webPreferences: {
      preload: path.join(__dirname, "preload_shell.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  hwWindow.loadFile(path.join(__dirname, "hardwareWindow.html"), { query: { tab: initialTab } });
  hwWindow.on("closed", () => { hwWindow = null; });
}

function createTray() {
  const iconPath = path.join(__dirname, "..", "assets", "icon.png");
  const img = nativeImage.createFromPath(iconPath).resize({ width: 20, height: 20 });
  tray = new Tray(img);
  tray.setToolTip(`AMPS-SM Dairy ERP v${pkg.version} (PrintHost Active)`);
  const rebuildMenu = () => {
    const menu = Menu.buildFromTemplate([
      { label: `AMPS-SM Dairy ERP v${pkg.version}`, enabled: false },
      { label: `PrintHost: ${printHost.running ? "Active (127.0.0.1:19876)" : "Starting..."}`, enabled: false },
      { type: "separator" },
      { label: "Open AMPS-SM Window", click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } } },
      { label: "Hardware & PrintHost Setup", click: () => openHardwareWindow("devices") },
      { label: "Refresh ERP (Keep Hardware)", click: () => { if (erpView) erpView.webContents.reload(); } },
      { label: "Check for Desktop Updates", click: () => checkDesktopUpdates(true) },
      { type: "separator" },
      { label: "Quit AMPS-SM & PrintHost", click: () => { isQuitting = true; app.quit(); } }
    ]);
    tray.setContextMenu(menu);
  };
  rebuildMenu();
  tray.on("double-click", () => {
    if (mainWindow) { mainWindow.show(); mainWindow.focus(); }
  });
}

function fetchJsonUrl(urlStr) {
  return new Promise((resolve, reject) => {
    const lib = urlStr.startsWith("https://") ? https : http;
    const req = lib.get(urlStr, { timeout: 12000 }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(new Error("Invalid JSON manifest")); }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("Update check timed out")); });
  });
}

async function checkDesktopUpdates(interactive = false) {
  const cfg = getConfig();
  const baseUrl = String(cfg.serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, "");
  try {
    const j = await fetchJsonUrl(`${baseUrl}/api/desktop/app-update`);
    const latestCode = Number(j.version_code || 1);
    const curCode = Number(pkg.buildCode || 1);
    const hasUpdate = latestCode > curCode && !!j.download_url;
    if (hasUpdate && mainWindow && !mainWindow.isDestroyed()) {
      const notes = Array.isArray(j.release_notes) ? j.release_notes.map((x) => `• ${x}`).join("\n") : "";
      const ans = await dialog.showMessageBox(mainWindow, {
        type: "info",
        title: `AMPS-SM Desktop Update Available (v${j.version_name})`,
        message: `A newer version (v${j.version_name}, build ${latestCode}) is ready.`,
        detail: `${notes}\n\nClick Download Installer to open the latest Windows .exe in your browser.`,
        buttons: ["Download Installer", "Later"],
        defaultId: 0
      });
      if (ans.response === 0) shell.openExternal(j.download_url);
    } else if (interactive && mainWindow && !mainWindow.isDestroyed()) {
      dialog.showMessageBox(mainWindow, {
        type: "info",
        title: "AMPS-SM Desktop is Up to Date",
        message: `You are running AMPS-SM Desktop v${pkg.version} (build ${curCode}).`
      });
    }
    return { ok: true, hasUpdate, currentVersion: pkg.version, currentCode: curCode, manifest: j };
  } catch (err) {
    if (interactive && mainWindow && !mainWindow.isDestroyed()) {
      dialog.showMessageBox(mainWindow, { type: "warning", title: "Update Check Failed", message: err.message });
    }
    return { ok: false, error: err.message };
  }
}

// IPC Handlers
ipcMain.on("nav:back", () => {
  if (erpView) safeGoBack(erpView.webContents);
});
ipcMain.on("nav:forward", () => {
  if (erpView) safeGoForward(erpView.webContents);
});
ipcMain.on("nav:refresh", () => {
  if (erpView) erpView.webContents.reload();
});
ipcMain.on("nav:zoom", (_ev, delta) => {
  if (!erpView) return;
  currentZoom = delta === 0 ? 0 : Math.max(-3, Math.min(4, currentZoom + delta));
  erpView.webContents.setZoomLevel(currentZoom);
});
ipcMain.on("ui:open-hw-window", (_ev, p) => openHardwareWindow(p && p.tab ? p.tab : "devices"));
ipcMain.on("ui:to-tray", () => { if (mainWindow) mainWindow.hide(); });
ipcMain.on("hw:open-picker", () => openHardwareWindow("devices"));

ipcMain.handle("cfg:get", () => getConfig());
ipcMain.handle("cfg:save", (_ev, partial) => {
  const updated = saveConfig(Object.assign({}, getConfig(), partial || {}));
  broadcastToShellAndHw("print:status", printHost.getStatus());
  return updated;
});
ipcMain.handle("hw:presets", () => hwManager.getPresets());
ipcMain.handle("hw:list-ports", () => hwManager.listPorts());
ipcMain.handle("hw:state", () => hwManager.getState());
ipcMain.handle("hw:connect-serial", (_ev, p) => hwManager.connectSerial(p.kind, p.comPath, p.baud));
ipcMain.handle("hw:connect-tcp", (_ev, p) => hwManager.connectTcp(p.kind, p.host, p.port));
ipcMain.handle("hw:disconnect", (_ev, p) => hwManager.disconnect(p.kind));
ipcMain.handle("hw:send", (_ev, p) => hwManager.sendCommand(p.kind, p.cmd));
ipcMain.handle("hw:demo", () => hwManager.triggerDemoReading());

ipcMain.handle("print:list-printers", () => printHost.listPrinters(mainWindow));
ipcMain.handle("print:status", () => printHost.getStatus());
ipcMain.handle("print:thermal", (_ev, p) => printHost.printThermalText(p.widthMode, p.title, p.text));
ipcMain.handle("print:html", (_ev, p) => printHost.printHtmlDocument(p.title, p.html, p.kind || "a4"));
ipcMain.handle("print:page", (_ev, p) => printHost.printCurrentErpPage(p.title));
ipcMain.handle("print:test-thermal", (_ev, p) => {
  const w = (p && p.widthMode) || getConfig().thermalWidth || "2inch";
  const cols = w.includes("2") ? 32 : 48;
  const sep = "-".repeat(cols);
  const sample = [
    "VRPD-19 KOOVADU MPCS (AAVIN)",
    `SILENT PRINTHOST TEST (${w.toUpperCase()})`,
    sep,
    "BILL: TEST-001   SHIFT: AM",
    "MEMBER: #01 S.ANITHA (Cow)",
    "QTY: 12.500 L  FAT: 4.50%  SNF: 8.55%",
    "RATE: Rs.38.50/L",
    sep,
    "NET TOTAL : Rs.481.25",
    "தமிழ் சோதனை: பால் கொள்முதல் ரசீது OK",
    sep
  ].join("\n");
  return printHost.printThermalText(w, "PrintHost Test Slip", sample);
});
ipcMain.handle("print:test-a4", () => {
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>body{font-family:'Nirmala UI','Segoe UI',sans-serif;padding:28px;color:#0f172a;}h1{color:#005344;margin:0 0 8px;}.box{border:2px solid #005344;border-radius:12px;padding:18px;background:#eaf5ea;}</style></head><body><div class="box"><h1>AMPS-SM Dairy ERP — A4 Silent PrintHost Test</h1><p>Windows PrintHost (<code>127.0.0.1:19876</code>) is active and ready for A4 Registers, Bank Copies &amp; Tamil/English Letterheads.</p><p><strong>தமிழ் சோதனை:</strong> வி.ஆர்.பி.டி-19 கூவாடு பால் உற்பத்தியாளர்கள் கூட்டுறவு சங்கம்</p></div></body></html>`;
  return printHost.printHtmlDocument("AMPS-SM A4 Test", html, "a4");
});

ipcMain.handle("app:check-updates", () => checkDesktopUpdates(true));
ipcMain.handle("app:open-external", (_ev, u) => { if (u) shell.openExternal(u); });

app.on("second-instance", () => {
  if (mainWindow) {
    if (!mainWindow.isVisible()) mainWindow.show();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(() => {
  createMainWindow();
  createTray();
  printHost.startHttpServer(hwManager);
  setTimeout(() => hwManager.autoConnectSaved(), 1200);
  setTimeout(() => checkDesktopUpdates(false), 5000);
});

app.on("before-quit", async () => {
  isQuitting = true;
  printHost.stop();
  await hwManager.shutdown();
});
