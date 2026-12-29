const http = require("http");
const { BrowserWindow } = require("electron");

function escapeHtml(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

class PrintHostService {
  constructor(getConfig, getActiveErpWebContents, onQueueChange) {
    this.getConfig = getConfig;
    this.getActiveErpWebContents = getActiveErpWebContents;
    this.onQueueChange = onQueueChange || (() => {});
    this.server = null;
    this.port = 19876;
    this.running = false;
    this.queue = [];
    this.nextJobId = 1;
  }

  async listPrinters(win) {
    try {
      const target = win && !win.isDestroyed() ? win.webContents : null;
      if (!target || typeof target.getPrintersAsync !== "function") return [];
      const list = await target.getPrintersAsync();
      return list.map((p) => ({
        name: p.name,
        displayName: p.displayName || p.name,
        isDefault: !!p.isDefault,
        status: p.status
      }));
    } catch (_e) {
      return [];
    }
  }

  _recordJob(title, kind, widthMode, printerName) {
    const job = {
      id: this.nextJobId++,
      time: new Date().toTimeString().slice(0, 8),
      title: String(title || "Receipt"),
      kind,
      widthMode: widthMode || "2inch",
      printerName: printerName || "(System Default)",
      status: "printing",
      error: ""
    };
    this.queue.unshift(job);
    if (this.queue.length > 50) this.queue.length = 50;
    this.onQueueChange(this.getStatus());
    return job;
  }

  getStatus() {
    const cfg = this.getConfig();
    return {
      running: this.running,
      url: `http://127.0.0.1:${this.port}`,
      thermalPrinter: cfg.thermalPrinter || "",
      thermalWidth: cfg.thermalWidth || "2inch",
      a4Printer: cfg.a4Printer || "",
      silentPrint: cfg.silentPrint !== false,
      queue: this.queue.slice(0, 25)
    };
  }

  async printThermalText(widthMode, title, text) {
    const cfg = this.getConfig();
    const effWidth = String(widthMode || cfg.thermalWidth || "2inch").toLowerCase();
    const is2 = effWidth.includes("2");
    const is3 = effWidth.includes("3") || effWidth.includes("576");
    const widthMm = is2 ? 56 : (is3 ? 78 : 96);
    const pageWidthMicrons = is2 ? 58000 : (is3 ? 80000 : 100000);
    const fontSizePx = is2 ? (Number(cfg.fontScale2Inch) || 11.5) : (Number(cfg.fontScale4Inch) || 12.5);
    const lines = String(text || "").split(/\r?\n/);
    const estHeightMicrons = Math.max(85000, Math.min(900000, (lines.length * 5200) + 32000));
    const deviceName = (cfg.thermalPrinter || "").trim();
    const silent = cfg.silentPrint !== false;

    const job = this._recordJob(title, "thermal", effWidth, deviceName);

    const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  @page { margin: 1mm; size: ${widthMm}mm auto; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 2px 3px; width: ${widthMm}mm;
    background: #fff; color: #000;
    font-family: 'Nirmala UI', 'Consolas', 'Courier New', monospace;
    font-size: ${fontSizePx}px; line-height: 1.32; font-weight: 600;
  }
  pre {
    margin: 0; white-space: pre-wrap; word-break: break-word;
    font-family: 'Consolas', 'Nirmala UI', 'Courier New', monospace;
    font-size: ${fontSizePx}px; line-height: 1.32;
  }
</style>
</head>
<body><pre>${escapeHtml(text)}</pre></body>
</html>`;

    return this._printHtmlHidden(html, {
      silent,
      printBackground: true,
      deviceName: deviceName || undefined,
      margins: { marginType: "none" },
      pageSize: { width: pageWidthMicrons, height: estHeightMicrons }
    }, job);
  }

  async printHtmlDocument(title, htmlContent, targetKind = "a4") {
    const cfg = this.getConfig();
    const deviceName = (targetKind === "thermal" ? cfg.thermalPrinter : cfg.a4Printer) || "";
    const silent = cfg.silentPrint !== false && !!deviceName;
    const job = this._recordJob(title, targetKind, targetKind.toUpperCase(), deviceName);

    return this._printHtmlHidden(htmlContent, {
      silent,
      printBackground: true,
      deviceName: deviceName || undefined,
      pageSize: targetKind === "a4" ? "A4" : undefined
    }, job);
  }

  async printCurrentErpPage(title) {
    const cfg = this.getConfig();
    const wc = this.getActiveErpWebContents();
    if (!wc || wc.isDestroyed()) {
      return { ok: false, error: "ERP view is not ready." };
    }
    const deviceName = (cfg.a4Printer || "").trim();
    const silent = cfg.silentPrint !== false && !!deviceName;
    const job = this._recordJob(title || "A4 Page", "a4", "A4", deviceName);

    return new Promise((resolve) => {
      wc.print(
        {
          silent,
          printBackground: true,
          deviceName: deviceName || undefined
        },
        (success, failureReason) => {
          job.status = success ? "printed" : "failed";
          job.error = success ? "" : String(failureReason || "Cancelled or failed");
          this.onQueueChange(this.getStatus());
          resolve({ ok: success, error: job.error, job });
        }
      );
    });
  }

  _printHtmlHidden(html, printOptions, job) {
    return new Promise((resolve) => {
      const hidden = new BrowserWindow({
        show: false,
        width: 820,
        height: 900,
        webPreferences: { offscreen: false, sandbox: true }
      });
      const done = (ok, errText) => {
        job.status = ok ? "printed" : "failed";
        job.error = ok ? "" : String(errText || "Print failed");
        this.onQueueChange(this.getStatus());
        try { if (!hidden.isDestroyed()) hidden.close(); } catch (_e) {}
        resolve({ ok, error: job.error, job });
      };

      hidden.webContents.once("did-finish-load", () => {
        setTimeout(() => {
          if (hidden.isDestroyed()) return done(false, "Print window closed");
          hidden.webContents.print(printOptions, (success, failureReason) => {
            done(success, failureReason);
          });
        }, 120);
      });
      hidden.webContents.once("did-fail-load", (_e, _code, desc) => {
        done(false, desc || "Failed to load print content");
      });
      hidden.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html)).catch((e) => done(false, e.message));
    });
  }

  startHttpServer(hwManager) {
    if (this.server) return;
    const ALLOWED_ORIGINS = new Set([
      "https://aavin.smitpark.co.in",
      "http://localhost",
      "http://127.0.0.1"
    ]);

    this.server = http.createServer((req, res) => {
      const origin = String(req.headers.origin || "");
      const allowOrigin = ALLOWED_ORIGINS.has(origin) || origin.startsWith("http://127.0.0.1:") || origin.startsWith("http://localhost:")
        ? origin : "https://aavin.smitpark.co.in";
      res.setHeader("Access-Control-Allow-Origin", allowOrigin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.setHeader("Content-Type", "application/json; charset=utf-8");

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200);
        res.end(JSON.stringify({
          ok: true,
          service: "AMPS-SM PrintHost",
          version: "1.0.0",
          printHost: this.getStatus(),
          hardware: hwManager ? hwManager.getState() : null
        }));
        return;
      }

      if (req.method === "POST" && (req.url === "/print/thermal" || req.url === "/print/html" || req.url === "/hw/tare")) {
        let body = "";
        req.on("data", (ch) => {
          body += ch;
          if (body.length > 2 * 1024 * 1024) req.destroy();
        });
        req.on("end", async () => {
          try {
            const j = body ? JSON.parse(body) : {};
            if (req.url === "/hw/tare") {
              const ok = hwManager ? hwManager.sendCommand("scale", (j.command || "T") + "\r\n") : false;
              res.writeHead(200);
              res.end(JSON.stringify({ ok }));
              return;
            }
            if (req.url === "/print/thermal") {
              const r = await this.printThermalText(j.width || "2inch", j.title || "Receipt", j.text || "");
              res.writeHead(r.ok ? 200 : 500);
              res.end(JSON.stringify(r));
              return;
            }
            const r = await this.printHtmlDocument(j.title || "Document", j.html || "", j.kind || "a4");
            res.writeHead(r.ok ? 200 : 500);
            res.end(JSON.stringify(r));
          } catch (err) {
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: err.message }));
          }
        });
        return;
      }

      res.writeHead(404);
      res.end(JSON.stringify({ ok: false, error: "Not found" }));
    });

    this.server.on("error", () => {
      this.running = false;
    });
    this.server.listen(this.port, "127.0.0.1", () => {
      this.running = true;
      this.onQueueChange(this.getStatus());
    });
  }

  stop() {
    if (this.server) {
      try { this.server.close(); } catch (_e) {}
      this.server = null;
      this.running = false;
    }
  }
}

module.exports = { PrintHostService };
