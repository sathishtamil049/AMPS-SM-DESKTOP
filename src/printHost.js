const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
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
      thermalPrintEngine: cfg.thermalPrintEngine || "win_gdi",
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
    const widthMm = is2 ? 54 : (is3 ? 74 : 96);
    const fontSizePx = is2 ? (Number(cfg.fontScale2Inch) || 10.5) : (Number(cfg.fontScale4Inch) || 12);
    const deviceName = (cfg.thermalPrinter || "").trim();
    const silent = cfg.silentPrint !== false;
    const engine = (cfg.thermalPrintEngine || "win_gdi").toLowerCase();

    const job = this._recordJob(title, "thermal", effWidth, deviceName);

    // Primary Windows Engine: Native .NET GDI PrintDocument (immune to Electron 31 Chromium blank thermal page bug)
    if (process.platform === "win32" && silent && engine === "win_gdi") {
      const winRes = await this._printWindowsGdiThermal(deviceName, title, text, effWidth, fontSizePx, job);
      if (winRes.ok) return winRes;
      job.status = "retrying";
      this.onQueueChange(this.getStatus());
    }

    const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  @page { margin: 1mm; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 2px 3px; width: ${widthMm}mm;
    background: #ffffff; color: #000000;
    font-family: 'Consolas', 'Nirmala UI', 'Courier New', monospace;
    font-size: ${fontSizePx}px; line-height: 1.3; font-weight: 700;
  }
  pre {
    margin: 0; white-space: pre-wrap; word-break: break-word;
    font-family: 'Consolas', 'Nirmala UI', 'Courier New', monospace;
    font-size: ${fontSizePx}px; line-height: 1.3; font-weight: 700; color: #000000;
  }
</style>
</head>
<body><pre>${escapeHtml(text)}</pre></body>
</html>`;

    return this._printHtmlHidden(html, {
      silent,
      printBackground: true,
      deviceName: deviceName || undefined,
      margins: { marginType: "printableArea" },
      dpi: { horizontal: 600, vertical: 600 }
    }, job, is2 ? 260 : 380);
  }

  _printWindowsGdiThermal(printerName, title, text, widthMode, fontSizePx, job) {
    return new Promise((resolve) => {
      const stamp = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
      const tmpDir = os.tmpdir();
      const txtFile = path.join(tmpDir, `amps_slip_${stamp}.txt`);
      const psFile = path.join(tmpDir, `amps_print_${stamp}.ps1`);

      const is2 = String(widthMode || "2inch").includes("2");
      const is3 = String(widthMode || "").includes("3") || String(widthMode || "").includes("576");
      const ptSize = Math.max(6.5, Math.min(14, Number(fontSizePx || (is2 ? 10.5 : 12)) * 0.72)).toFixed(1);
      const hasTamil = /[\u0B80-\u0BFF]/.test(String(text || ""));
      const fontName = hasTamil ? "Nirmala UI" : "Consolas";
      const widthHundredths = is2 ? 225 : (is3 ? 310 : 390);

      const safePrinter = String(printerName || "").replace(/'/g, "''");
      const safeTitle = String(title || "AMPS-SM Receipt").replace(/'/g, "''");
      const safeTxtPath = txtFile.replace(/'/g, "''");

      const psLines = [
        "Add-Type -AssemblyName System.Drawing",
        "$txtPath = '" + safeTxtPath + "'",
        "$rawText = [System.IO.File]::ReadAllText($txtPath, [System.Text.Encoding]::UTF8)",
        "$lines = [System.Text.RegularExpressions.Regex]::Split($rawText, '\\r?\\n')",
        "$doc = New-Object System.Drawing.Printing.PrintDocument",
        "$doc.DocumentName = '" + safeTitle + "'"
      ];
      if (safePrinter) {
        psLines.push("$doc.PrinterSettings.PrinterName = '" + safePrinter + "'");
      }
      psLines.push(
        "if (-not $doc.PrinterSettings.IsValid) { throw ('Printer not found: ' + $doc.PrinterSettings.PrinterName) }",
        "$doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController",
        "$font = New-Object System.Drawing.Font('" + fontName + "', " + ptSize + ", [System.Drawing.FontStyle]::Bold)",
        "$brush = [System.Drawing.Brushes]::Black",
        "$lineHeight = [Math]::Ceiling($font.GetHeight(96)) + 2",
        "$calcHeight = [Math]::Max(260, [Math]::Min(3200, ($lines.Count * $lineHeight) + 90))",
        "$doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(4, 4, 6, 16)",
        "try {",
        "  $doc.DefaultPageSettings.PaperSize = New-Object System.Drawing.Printing.PaperSize('AMPS_Roll', " + widthHundredths + ", $calcHeight)",
        "} catch {}",
        "$script:idx = 0",
        "$doc.add_PrintPage({",
        "  param($sender, $e)",
        "  $g = $e.Graphics",
        "  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::SingleBitPerPixelGridFit",
        "  $x = 4",
        "  $y = 6",
        "  $maxW = [Math]::Max(175, $e.PageBounds.Width - 10)",
        "  $fmt = New-Object System.Drawing.StringFormat",
        "  while ($script:idx -lt $lines.Count) {",
        "    $ln = $lines[$script:idx]",
        "    if ([string]::IsNullOrEmpty($ln)) { $ln = ' ' }",
        "    $rect = New-Object System.Drawing.RectangleF($x, $y, $maxW, ($lineHeight * 3))",
        "    $sz = $g.MeasureString($ln, $font, $maxW, $fmt)",
        "    $g.DrawString($ln, $font, $brush, $rect, $fmt)",
        "    $y += [Math]::Max($lineHeight, [Math]::Ceiling($sz.Height))",
        "    $script:idx++",
        "    if ($y -ge ($e.PageBounds.Height - 24) -and $script:idx -lt $lines.Count) {",
        "      $e.HasMorePages = $true",
        "      return",
        "    }",
        "  }",
        "  $e.HasMorePages = $false",
        "})",
        "$doc.Print()",
        "$font.Dispose()",
        "$doc.Dispose()",
        "Write-Output 'PRINT_OK'"
      );
      const psScript = psLines.join("\r\n");

      const cleanup = () => {
        try { if (fs.existsSync(txtFile)) fs.unlinkSync(txtFile); } catch (_e) {}
        try { if (fs.existsSync(psFile)) fs.unlinkSync(psFile); } catch (_e) {}
      };

      try {
        fs.writeFileSync(txtFile, "\uFEFF" + String(text || ""), "utf8");
        fs.writeFileSync(psFile, "\uFEFF" + psScript, "utf8");
      } catch (wErr) {
        cleanup();
        resolve({ ok: false, error: wErr.message, job });
        return;
      }

      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile],
        { timeout: 25000, windowsHide: true },
        (err, stdout, stderr) => {
          cleanup();
          const ok = !err && String(stdout || "").includes("PRINT_OK");
          job.status = ok ? "printed" : "failed";
          job.error = ok ? "" : String((stderr || (err && err.message) || "GDI print failed")).trim().slice(0, 220);
          this.onQueueChange(this.getStatus());
          resolve({ ok, error: job.error, job });
        }
      );
    });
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
      dpi: { horizontal: 600, vertical: 600 },
      pageSize: targetKind === "a4" ? "A4" : undefined
    }, job, targetKind === "a4" ? 820 : 320);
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
          deviceName: deviceName || undefined,
          dpi: { horizontal: 600, vertical: 600 }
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

  _printHtmlHidden(html, printOptions, job, winWidth = 820) {
    return new Promise((resolve) => {
      const tmpHtml = path.join(os.tmpdir(), `amps_doc_${Date.now()}_${Math.floor(Math.random() * 10000)}.html`);
      const cleanupHtml = () => {
        try { if (fs.existsSync(tmpHtml)) fs.unlinkSync(tmpHtml); } catch (_e) {}
      };
      try {
        fs.writeFileSync(tmpHtml, String(html || ""), "utf8");
      } catch (e) {
        job.status = "failed";
        job.error = e.message;
        this.onQueueChange(this.getStatus());
        resolve({ ok: false, error: e.message, job });
        return;
      }

      const hidden = new BrowserWindow({
        show: false,
        width: winWidth,
        height: 900,
        backgroundColor: "#ffffff",
        paintWhenInitiallyHidden: true,
        webPreferences: { offscreen: false, sandbox: true }
      });

      let finished = false;
      const done = (ok, errText) => {
        if (finished) return;
        finished = true;
        job.status = ok ? "printed" : "failed";
        job.error = ok ? "" : String(errText || "Print failed");
        this.onQueueChange(this.getStatus());
        setTimeout(() => {
          try { if (!hidden.isDestroyed()) hidden.close(); } catch (_e) {}
          cleanupHtml();
        }, 1400);
        resolve({ ok, error: job.error, job });
      };

      hidden.webContents.once("did-finish-load", () => {
        hidden.webContents.executeJavaScript("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))").catch(() => {}).finally(() => {
          setTimeout(() => {
            if (hidden.isDestroyed()) return done(false, "Print window closed");
            hidden.webContents.print(printOptions, (success, failureReason) => {
              done(success, failureReason);
            });
          }, 420);
        });
      });
      hidden.webContents.once("did-fail-load", (_e, _code, desc) => {
        done(false, desc || "Failed to load print content");
      });
      hidden.loadFile(tmpHtml).catch((e) => done(false, e.message));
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
          version: "1.0.3",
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
