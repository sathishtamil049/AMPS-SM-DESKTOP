const path = require("path");
const fs = require("fs");
const https = require("https");
const http = require("http");
const { app, BrowserWindow, WebContentsView, ipcMain, Menu, Tray, shell, dialog, nativeImage } = require("electron");
const crypto = require("crypto");
const { powerMonitor } = require("electron");
const { HardwareManager } = require("./hardwareManager");
const { PrintHostService } = require("./printHost");
const { OfflineStore } = require("./offlineStore");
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
let offlineWindow = null;
let offlineStore = null;
let isCounterLocked = false;
let tray = null;
let isQuitting = false;
let currentZoom = 0;
let desktopSession = {
  checked: false,
  logged_in: false,
  username: "",
  full_name: "",
  role: "",
  is_superadmin: false,
  is_demo: false,
  can_procurement: true,
  can_add: true,
  can_desktop_exe: true,
  can_hardware_serial: true,
  can_offline_counter: true,
  plan: { is_tenant: false, society_code: "", society_name: "", plan_code: "enterprise", plan_name: "", status: "active", expires_at: "", read_only: false, features: {} }
};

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
    thermalPrintEngine: "auto_smart",
    analyserIgnoreRepeats: true,
    fontScale2Inch: 11.5,
    fontScale4Inch: 12.5,
    a4Printer: "",
    silentPrint: true,
    lockPinHash: "",
    idleLockMinutes: 0,
    lastAllowedOffline: true,
    lastAllowedHardware: true,
    lastPlanName: "",
    lastPlanReadOnly: false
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
  try {
    if (offlineWindow && !offlineWindow.isDestroyed()) offlineWindow.webContents.send(channel, payload);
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
function isHardwareAutoFillAllowed() {
  if (desktopSession.checked && desktopSession.logged_in) {
    return !!desktopSession.can_hardware_serial;
  }
  return getConfig().lastAllowedHardware !== false;
}

hwManager.on("data", (p) => {
  if (!isHardwareAutoFillAllowed()) return;
  broadcastToShellAndHw("hw:data", p);
  broadcastToErp("hw:data", p);
  if (p && p.kind && p.line) dispatchSerialToErpMainWorld("data", p.kind, p.line);
});
hwManager.on("console", (line) => {
  broadcastToShellAndHw("hw:console", line);
});
hwManager.on("state", (st) => {
  broadcastToShellAndHw("hw:state-update", st);
});

function layoutErpView() {
  if (!mainWindow || mainWindow.isDestroyed() || !erpView) return;
  if (isCounterLocked) {
    erpView.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width: 0, height: 0 });
    return;
  }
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
    syncDesktopSessionFromErp().then((sess) => {
      const curU = (erpView.webContents.getURL() || "").toLowerCase();
      if (sess && sess.logged_in && sess.can_offline_counter && (curU.includes("/procurement") || curU.includes("/dashboard") || curU.includes("/members"))) {
        setTimeout(() => syncOfflineCatalogFromErp().catch(() => {}), 1200);
      }
    }).catch(() => {});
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
  const prevUrl = String(getConfig().serverUrl || "").replace(/\/+$/, "");
  const updated = saveConfig(Object.assign({}, getConfig(), partial || {}));
  broadcastToShellAndHw("print:status", printHost.getStatus());
  const nextUrl = String(updated.serverUrl || "").replace(/\/+$/, "");
  if (partial && partial.reloadToServer && nextUrl && erpView && erpView.webContents && !erpView.webContents.isDestroyed()) {
    erpView.webContents.loadURL(`${nextUrl}/login`);
  } else if (nextUrl && nextUrl !== prevUrl && erpView && erpView.webContents && !erpView.webContents.isDestroyed()) {
    erpView.webContents.loadURL(`${nextUrl}/login`);
  }
  return updated;
});
ipcMain.handle("hw:presets", () => hwManager.getPresets());
ipcMain.handle("hw:list-ports", () => hwManager.listPorts());
ipcMain.handle("hw:state", () => hwManager.getState());
ipcMain.handle("hw:connect-serial", (_ev, p) => hwManager.connectSerial(p.kind, p.comPath, p.baud));
ipcMain.handle("hw:connect-tcp", (_ev, p) => hwManager.connectTcp(p.kind, p.host, p.port));
ipcMain.handle("hw:disconnect", (_ev, p) => hwManager.disconnect(p.kind));
ipcMain.handle("hw:send", (_ev, p) => {
  const ok = hwManager.sendCommand(p.kind, p.cmd);
  if (p && p.kind === "scale") hwManager.armNextSample("scale_tare");
  return ok;
});
ipcMain.handle("hw:next-sample", () => hwManager.armNextSample("manual_next"));
ipcMain.handle("hw:accept-next", () => hwManager.forceAcceptNext());
ipcMain.handle("hw:demo", () => hwManager.triggerDemoReading());

ipcMain.handle("print:list-printers", () => printHost.listPrinters(mainWindow));
ipcMain.handle("print:status", () => printHost.getStatus());
ipcMain.handle("print:thermal", (_ev, p) => {
  if (p && String(p.title || "").toLowerCase().includes("bill")) {
    hwManager.armNextSample("bill_printed");
  }
  return printHost.printThermalText(p.widthMode, p.title, p.text);
});
ipcMain.handle("print:test-shift", (_ev, p) => {
  const w = (p && p.widthMode) || getConfig().thermalWidth || "2inch";
  const is2 = String(w).includes("2");
  const sep = "-".repeat(is2 ? 32 : 48);
  const sample = is2 ? [
    "VRPD-19 KOOVADU MPCS (AAVIN)",
    sep,
    "SHIFT SUMMARY (AM)        Rec:7",
    "PER: 2026-12-29            M:1",
    sep,
    "M.C   Ltr   F   S   R/L    Total",
    sep,
    "1     5.5 4.3 8.1 39.20   215.60",
    "8     8.2 4.5 8.4 41.10   337.02",
    "18    4.0 4.1 8.0 37.80   151.20",
    "29    6.5 4.4 8.2 40.00   260.00",
    "30    3.2 5.1 8.5 44.50   142.40",
    "56    5.5 4.3 8.0 39.05   214.77",
    "68   10.5 4.2 8.3 39.50   414.75",
    sep,
    "TOTAL LTR: 43.40  AMT: Rs.1735.74",
    sep
  ].join("\n") : [
    "VRPD-19 KOOVADU MPCS (AAVIN)",
    sep,
    "SHIFT SUMMARY (AM)                2026-12-29",
    sep,
    "M.C  Name          Ltr    F    S    R/L    Total",
    sep,
    "1    VENKATESAN    5.50  4.3  8.1  39.20   215.60",
    "8    S.ANITHA      8.20  4.5  8.4  41.10   337.02",
    "18   KATHAYEE      4.00  4.1  8.0  37.80   151.20",
    "29   MURUGADOSS    6.50  4.4  8.2  40.00   260.00",
    "30   KANAGAMBARAM  3.20  5.1  8.5  44.50   142.40",
    "56   TAMILSELVI    5.50  4.3  8.0  39.05   214.77",
    "68   SAKTHIVEL    10.50  4.2  8.3  39.50   414.75",
    sep,
    "GRAND TOTAL LTR: 43.400   AMT: Rs.1735.74",
    sep
  ].join("\n");
  return printHost.printThermalText(w, "Shift Summary Test (7 Rows)", sample);
});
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


// ============================================================================
// STAGE 2: 4-DIGIT PBKDF2 COUNTER LOCK + OFFLINE SQLITE SYNC & COUNTER WINDOW
// ============================================================================
function hashDesktopPin(pin) {
  const salt = crypto.randomBytes(16).toString("hex");
  const dk = crypto.pbkdf2Sync(String(pin), salt, 100000, 32, "sha256").toString("hex");
  return `pbkdf2$${salt}$${dk}`;
}

function verifyDesktopPin(pin, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 3 || parts[0] !== "pbkdf2") return false;
  const dk = crypto.pbkdf2Sync(String(pin), parts[1], 100000, 32, "sha256").toString("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(dk, "hex"), Buffer.from(parts[2], "hex"));
  } catch (_e) {
    return false;
  }
}

function setCounterLocked(locked) {
  isCounterLocked = !!locked;
  layoutErpView();
  broadcastToShellAndHw("lock:state", { locked: isCounterLocked, pinEnabled: !!getConfig().lockPinHash });
}

async function syncDesktopSessionFromErp() {
  if (!erpView || !erpView.webContents || erpView.webContents.isDestroyed()) {
    return desktopSession;
  }
  try {
    const res = await erpView.webContents.executeJavaScript(`(async function(){
      try {
        const r = await fetch("/api/desktop/session-status", { credentials: "same-origin" });
        if (r.status === 404) return { ok: true, legacy_server: true };
        if (!r.ok) return { ok: false, status: r.status };
        return await r.json();
      } catch (e) { return { ok: false, error: e.message }; }
    })();`, true);

    if (res && res.legacy_server) {
      // Backward compatible with pre-v2.11.2 servers
      desktopSession = Object.assign({}, desktopSession, {
        checked: false,
        can_desktop_exe: true,
        can_hardware_serial: true,
        can_offline_counter: true
      });
      broadcastToShellAndHw("session:status", desktopSession);
      return desktopSession;
    }

    if (res && res.ok) {
      const wasLoggedIn = !!desktopSession.logged_in;
      desktopSession = Object.assign({}, desktopSession, res, { checked: true });
      if (desktopSession.logged_in) {
        const curCfg = getConfig();
        const nextOff = !!desktopSession.can_offline_counter;
        const nextHw = !!desktopSession.can_hardware_serial;
        const pName = String((desktopSession.plan && desktopSession.plan.plan_name) || "");
        const pRo = !!(desktopSession.plan && desktopSession.plan.read_only);
        if (
          curCfg.lastAllowedOffline !== nextOff ||
          curCfg.lastAllowedHardware !== nextHw ||
          curCfg.lastPlanName !== pName ||
          curCfg.lastPlanReadOnly !== pRo
        ) {
          saveConfig(Object.assign({}, curCfg, {
            lastAllowedOffline: nextOff,
            lastAllowedHardware: nextHw,
            lastPlanName: pName,
            lastPlanReadOnly: pRo
          }));
        }
        // Close offline window immediately if user switched to a locked role/plan/expired session
        if (!nextOff && offlineWindow && !offlineWindow.isDestroyed()) {
          offlineWindow.close();
        }
      } else if (wasLoggedIn && offlineWindow && !offlineWindow.isDestroyed()) {
        // Keep offline window usable only if last authorized session permitted it
        if (getConfig().lastAllowedOffline === false) offlineWindow.close();
      }
      broadcastToShellAndHw("session:status", desktopSession);
    }
  } catch (_e) {}
  return desktopSession;
}

function getOfflineAccessDenialReason() {
  const cfg = getConfig();
  if (desktopSession.checked && desktopSession.logged_in) {
    const p = desktopSession.plan || {};
    if (p.read_only) {
      return {
        title: "Subscription Expired (Read-Only Mode)",
        detail: `Your society subscription (${p.plan_name || "Plan"}) expired on ${p.expires_at || "recent date"}. Renew in My Plan & Limits to resume Offline Counter entries.`,
        showUpgrade: true
      };
    }
    if (!desktopSession.can_desktop_exe) {
      return {
        title: "Pro Plan Required for Offline SQLite Counter",
        detail: `Windows Desktop Offline SQLite Counter is not included in your current ${p.plan_name || "Basic/Standard"} plan. Upgrade to Pro or Enterprise in My Plan & Limits to unlock Offline Counter & Sync.`,
        showUpgrade: true
      };
    }
    if (!desktopSession.can_procurement || !desktopSession.can_add) {
      return {
        title: "Role Permission Required",
        detail: `Your role (${String(desktopSession.role || "viewer").toUpperCase()}) does not have Milk Procurement Add permission. Contact your Society Admin to enable procurement access.`,
        showUpgrade: false
      };
    }
    return null;
  }
  // When offline or not yet signed in, honor the last verified plan/role entitlement
  if (cfg.lastAllowedOffline === false) {
    return {
      title: cfg.lastPlanReadOnly ? "Subscription Expired (Read-Only)" : "Offline Counter Locked",
      detail: cfg.lastPlanReadOnly
        ? "Your society subscription is in Read-Only mode. Sign in and renew your plan to unlock the Offline Counter."
        : `Offline Counter is not enabled for your last signed-in account (${cfg.lastPlanName || "Basic/Standard Plan"} or non-procurement role). Sign in with an authorized Pro/Enterprise procurement account.`,
      showUpgrade: true
    };
  }
  return null;
}

function openOfflineCounterWindow() {
  const denial = getOfflineAccessDenialReason();
  if (denial) {
    const btns = denial.showUpgrade ? ["Open My Plan / Upgrade", "Close"] : ["OK"];
    dialog.showMessageBox(mainWindow || undefined, {
      type: "warning",
      title: denial.title,
      message: denial.title,
      detail: denial.detail,
      buttons: btns,
      defaultId: 0
    }).then((r) => {
      if (denial.showUpgrade && r.response === 0 && erpView && erpView.webContents && !erpView.webContents.isDestroyed()) {
        const baseUrl = String(getConfig().serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, "");
        erpView.webContents.loadURL(`${baseUrl}/subscription?locked=desktop_exe`);
      }
    }).catch(() => {});
    return;
  }
  if (offlineWindow && !offlineWindow.isDestroyed()) {
    offlineWindow.show();
    offlineWindow.focus();
    return;
  }
  const iconPath = path.join(__dirname, "..", "assets", "icon.png");
  offlineWindow = new BrowserWindow({
    width: 1020,
    height: 680,
    minWidth: 740,
    minHeight: 540,
    parent: mainWindow || undefined,
    title: "AMPS-SM — Offline SQLite Milk Collection Counter",
    icon: iconPath,
    autoHideMenuBar: true,
    backgroundColor: "#F5F7F6",
    webPreferences: {
      preload: path.join(__dirname, "preload_shell.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  offlineWindow.loadFile(path.join(__dirname, "offlineCounter.html"));
  offlineWindow.on("closed", () => { offlineWindow = null; });
}

async function syncOfflineCatalogFromErp() {
  if (!offlineStore || !erpView || !erpView.webContents || erpView.webContents.isDestroyed()) {
    return { ok: false, error: "ERP view not ready." };
  }
  const res = await erpView.webContents.executeJavaScript(`(async function(){
    try {
      const r1 = await fetch("/api/members/list", { credentials: "same-origin" });
      if (!r1.ok) return { ok: false, error: "Sign in to ERP first (HTTP " + r1.status + ")" };
      const d1 = await r1.json();
      const r2 = await fetch("/api/rate-matrix", { credentials: "same-origin" });
      const d2 = r2.ok ? await r2.json() : {};
      const brandEl = document.querySelector(".brand-name");
      return {
        ok: true,
        members: d1.members || [],
        rates: d2.rates || [],
        slabs: d2.slabs || [],
        rateMode: d2.rate_mode || "matrix_table",
        tsFactor: d2.default_ts_factor || 3.40,
        societyName: brandEl ? brandEl.textContent.trim() : ""
      };
    } catch (e) { return { ok: false, error: e.message }; }
  })();`, true);
  if (!res || !res.ok) return res || { ok: false, error: "Catalog sync failed." };
  const summary = offlineStore.saveCatalog(res);
  broadcastToShellAndHw("offline:summary", summary);
  return { ok: true, summary };
}

async function syncOfflinePendingToErp() {
  if (!offlineStore || !erpView || !erpView.webContents || erpView.webContents.isDestroyed()) {
    return { ok: false, error: "ERP view not ready." };
  }
  const denial = getOfflineAccessDenialReason();
  if (denial) {
    return { ok: false, error: denial.detail };
  }
  const pending = offlineStore.getQueue(false);
  if (!pending.length) return { ok: true, synced: 0, message: "No pending offline entries." };
  const payload = JSON.stringify({ items: pending });
  const res = await erpView.webContents.executeJavaScript(`(async function(){
    try {
      const meta = document.querySelector('meta[name="csrf-token"]');
      const tok = meta ? meta.getAttribute("content") : "";
      const r = await fetch("/api/procurement/sync-batch", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": tok },
        body: ${JSON.stringify(payload)}
      });
      const d = await r.json();
      return d;
    } catch (e) { return { ok: false, error: e.message }; }
  })();`, true);
  if (res && res.ok) {
    offlineStore.markSynced(pending.map((x) => x.uuid));
    const sum = offlineStore.getSummary();
    broadcastToShellAndHw("offline:summary", sum);
    return Object.assign({}, res, { summary: sum });
  }
  return res || { ok: false, error: "Sync failed (offline or not signed in)." };
}

function buildCompactOfflineReceiptText(row, societyName, widthMode) {
  const is2 = String(widthMode || "2inch").includes("2");
  const cols = is2 ? 32 : 46;
  const rule = "-".repeat(cols);
  const pair = (l, r) => {
    const gap = cols - l.length - r.length;
    return gap >= 1 ? (l + " ".repeat(gap) + r).slice(0, cols) : `${l} ${r}`.slice(0, cols);
  };
  return [
    String(societyName || "DAIRY SOCIETY").slice(0, cols),
    "MILK PROCUREMENT RECEIPT (OFFLINE)",
    rule,
    pair(`DATE:${row.proc_date}`, `SHIFT:${row.shift}`),
    `#${row.mem_code} ${row.member_name}`.slice(0, cols),
    rule,
    pair(`QTY:${Number(row.qty_ltr).toFixed(3)}L`, `FAT:${Number(row.fat).toFixed(1)}%`),
    pair(`RATE:${Number(row.rate_per_ltr).toFixed(2)}`, `SNF:${Number(row.snf).toFixed(1)}%`),
    rule,
    pair("NET TOTAL", `Rs.${Number(row.gross_amount).toFixed(2)}`),
    rule,
    pair("MODE:OFFLINE", "Operator")
  ].join("\n");
}

ipcMain.on("ui:open-offline-window", () => openOfflineCounterWindow());
ipcMain.handle("offline:summary", () => (offlineStore ? offlineStore.getSummary() : {}));
ipcMain.handle("offline:members", () => (offlineStore ? offlineStore.getMembers() : []));
ipcMain.handle("offline:rate", (_ev, p) => (offlineStore ? offlineStore.lookupRate(p.animal, p.fat, p.snf) : { rate: 0, source: "none" }));
ipcMain.handle("offline:queue", () => (offlineStore ? offlineStore.getQueue(true) : []));
ipcMain.handle("offline:delete", (_ev, uuid) => {
  if (offlineStore) {
    offlineStore.deleteQueueEntry(uuid);
    broadcastToShellAndHw("offline:summary", offlineStore.getSummary());
  }
  return { ok: true };
});
ipcMain.handle("offline:clear-synced", () => {
  if (offlineStore) {
    offlineStore.clearSynced();
    broadcastToShellAndHw("offline:summary", offlineStore.getSummary());
  }
  return { ok: true };
});
ipcMain.handle("offline:add", async (_ev, entry) => {
  if (!offlineStore) return { ok: false, error: "Offline DB not ready" };
  const denial = getOfflineAccessDenialReason();
  if (denial) return { ok: false, error: denial.detail };
  const row = offlineStore.addOfflineEntry(entry || {});
  const sum = offlineStore.getSummary();
  broadcastToShellAndHw("offline:summary", sum);
  if (entry && entry.autoPrint) {
    const w = getConfig().thermalWidth || "2inch";
    const txt = buildCompactOfflineReceiptText(row, sum.societyName, w);
    printHost.printThermalText(w, `Offline #${row.mem_code}`, txt).catch(() => {});
  }
  return { ok: true, row, summary: sum };
});
ipcMain.handle("offline:reprint", async (_ev, uuid) => {
  if (!offlineStore) return { ok: false };
  const row = offlineStore.getQueue(true).find((x) => x.uuid === uuid);
  if (!row) return { ok: false, error: "Entry not found" };
  const w = getConfig().thermalWidth || "2inch";
  const txt = buildCompactOfflineReceiptText(row, offlineStore.getSummary().societyName, w);
  return printHost.printThermalText(w, `Offline #${row.mem_code}`, txt);
});
ipcMain.handle("offline:sync-catalog", () => syncOfflineCatalogFromErp());
ipcMain.handle("offline:sync-pending", () => syncOfflinePendingToErp());
ipcMain.handle("session:status", () => desktopSession);
ipcMain.handle("session:refresh", () => syncDesktopSessionFromErp());
ipcMain.on("ui:open-subscription", (_ev, lockedKey) => {
  if (erpView && erpView.webContents && !erpView.webContents.isDestroyed()) {
    const baseUrl = String(getConfig().serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, "");
    const q = lockedKey ? `?locked=${encodeURIComponent(String(lockedKey))}` : "";
    erpView.webContents.loadURL(`${baseUrl}/subscription${q}`);
    if (hwWindow && !hwWindow.isDestroyed()) hwWindow.hide();
    if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); }
  }
});

ipcMain.handle("lock:state", () => ({ locked: isCounterLocked, pinEnabled: !!getConfig().lockPinHash }));
ipcMain.handle("lock:set-pin", (_ev, rawPin) => {
  const clean = String(rawPin || "").replace(/\D+/g, "");
  const cfg = getConfig();
  if (!clean) {
    cfg.lockPinHash = "";
    saveConfig(cfg);
    setCounterLocked(false);
    return { ok: true, pinEnabled: false };
  }
  if (clean.length !== 4) return { ok: false, error: "PIN must be exactly 4 digits." };
  cfg.lockPinHash = hashDesktopPin(clean);
  saveConfig(cfg);
  broadcastToShellAndHw("lock:state", { locked: isCounterLocked, pinEnabled: true });
  return { ok: true, pinEnabled: true };
});
ipcMain.handle("lock:now", () => {
  const cfg = getConfig();
  if (!cfg.lockPinHash) return { ok: false, needSetup: true, error: "Set a 4-digit Counter PIN in Desktop Settings first." };
  setCounterLocked(true);
  return { ok: true };
});
ipcMain.handle("lock:unlock", (_ev, pin) => {
  const cfg = getConfig();
  if (!cfg.lockPinHash || verifyDesktopPin(pin, cfg.lockPinHash)) {
    setCounterLocked(false);
    return { ok: true };
  }
  return { ok: false, error: "Incorrect 4-digit PIN. Try again." };
});


app.whenReady().then(async () => {
  offlineStore = new OfflineStore(app.getPath("userData"));
  await offlineStore.init();
  createMainWindow();
  createTray();
  printHost.startHttpServer(hwManager);
  setTimeout(() => hwManager.autoConnectSaved(), 1200);
  setTimeout(() => checkDesktopUpdates(false), 5000);

  // Background auto-sync of pending offline entries every 45s & idle lock monitor every 15s
  setInterval(() => {
    if (offlineStore && offlineStore.getSummary().pendingCount > 0) {
      syncOfflinePendingToErp().catch(() => {});
    }
  }, 45000);
  setInterval(() => {
    try {
      const cfg = getConfig();
      const idleMins = Number(cfg.idleLockMinutes || 0);
      if (idleMins > 0 && cfg.lockPinHash && !isCounterLocked) {
        const idleSec = powerMonitor.getSystemIdleTime();
        if (idleSec >= idleMins * 60) {
          setCounterLocked(true);
        }
      }
    } catch (_e) {}
  }, 15000);
});

app.on("before-quit", async () => {
  isQuitting = true;
  printHost.stop();
  await hwManager.shutdown();
});
