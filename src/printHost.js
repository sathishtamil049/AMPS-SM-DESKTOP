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

function normalizeThermalLines(rawText) {
  const rawLines = String(rawText || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const out = [];
  let prevBlank = false;
  for (let ln of rawLines) {
    const trimmedRight = ln.replace(/[ \t]+$/, "");
    if (!trimmedRight.trim()) {
      if (!prevBlank && out.length > 0) {
        out.push("");
        prevBlank = true;
      }
      continue;
    }
    prevBlank = false;
    out.push(trimmedRight);
  }
  while (out.length > 0 && !out[out.length - 1].trim()) out.pop();
  return out;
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
    const widthMm = is2 ? 48 : (is3 ? 72 : 94);
    const fontSizePx = is2 ? (Number(cfg.fontScale2Inch) || 9.5) : (Number(cfg.fontScale4Inch) || 11.5);
    const deviceName = (cfg.thermalPrinter || "").trim();
    const silent = cfg.silentPrint !== false;
    const engine = (cfg.thermalPrintEngine || "win_gdi").toLowerCase();

    const cleanText = normalizeThermalLines(text).join("\n");
    const job = this._recordJob(title, "thermal", effWidth, deviceName);

    // Primary Windows Engine: Auto-Fit Native .NET GDI PrintDocument (Compact, Zero-Wrap, Single-Page)
    if (process.platform === "win32" && silent && engine === "win_gdi") {
      const winRes = await this._printWindowsGdiThermal(deviceName, title, cleanText, effWidth, fontSizePx, job);
      if (winRes.ok) return winRes;
      job.status = "retrying";
      this.onQueueChange(this.getStatus());
    }

    const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  @page { margin: 0.5mm; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 1px 2px; width: ${widthMm}mm;
    background: #ffffff; color: #000000;
    font-family: 'Consolas', 'Nirmala UI', 'Courier New', monospace;
    font-size: ${fontSizePx}px; line-height: 1.2; font-weight: 700;
  }
  pre {
    margin: 0; white-space: pre-wrap; word-break: break-word;
    font-family: 'Consolas', 'Nirmala UI', 'Courier New', monospace;
    font-size: ${fontSizePx}px; line-height: 1.2; font-weight: 700; color: #000000;
  }
</style>
</head>
<body><pre>${escapeHtml(cleanText)}</pre></body>
</html>`;

    return this._printHtmlHidden(html, {
      silent,
      printBackground: true,
      deviceName: deviceName || undefined,
      margins: { marginType: "printableArea" },
      dpi: { horizontal: 600, vertical: 600 }
    }, job, is2 ? 230 : 360);
  }

  _printWindowsGdiThermal(printerName, title, text, widthMode, fontSizePx, job) {
    return new Promise((resolve) => {
      const stamp = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
      const tmpDir = os.tmpdir();
      const txtFile = path.join(tmpDir, `amps_slip_${stamp}.txt`);
      const psFile = path.join(tmpDir, `amps_print_${stamp}.ps1`);

      const is2 = String(widthMode || "2inch").includes("2");
      const is3 = String(widthMode || "").includes("3") || String(widthMode || "").includes("576");
      const hasTamil = /[\u0B80-\u0BFF]/.test(String(text || ""));
      const fontName = hasTamil ? "Nirmala UI" : "Consolas";

      // 2-inch (58mm paper) has ~48mm (188 hundredths of inch) printable width; 3-inch ~72mm (283); 4-inch ~96mm (378)
      const paperW = is2 ? 220 : (is3 ? 310 : 395);
      const safeUsableW = is2 ? 182 : (is3 ? 282 : 368);
      const maxStartPt = Math.max(5.5, Math.min(12.0, Number(fontSizePx || (is2 ? 9.5 : 11.5)) * 0.76)).toFixed(2);
      const minFitPt = is2 ? "5.2" : "6.2";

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
        // Determine exact printable width from Windows driver (capped to safe roll printable area)
        "$drvW = [Math]::Floor($doc.DefaultPageSettings.PrintableArea.Width)",
        "if ($drvW -lt 140 -or $drvW -gt " + (safeUsableW + 25) + ") { $drvW = " + safeUsableW + " }",
        "$usableW = [Math]::Min($drvW - 6, " + safeUsableW + ")",
        // Create offscreen 96-DPI Graphics to auto-fit font size so 32-col / 48-col lines NEVER wrap!
        "$bmp = New-Object System.Drawing.Bitmap(10, 10)",
        "$mg = [System.Drawing.Graphics]::FromImage($bmp)",
        "$mg.PageUnit = [System.Drawing.GraphicsUnit]::Display",
        "$fmtNoWrap = New-Object System.Drawing.StringFormat([System.Drawing.StringFormat]::GenericTypographic)",
        "$fmtNoWrap.FormatFlags = [System.Drawing.StringFormatFlags]::MeasureTrailingSpaces -bor [System.Drawing.StringFormatFlags]::NoWrap",
        "$fmtWrap = New-Object System.Drawing.StringFormat([System.Drawing.StringFormat]::GenericTypographic)",
        "$longest = ''",
        "foreach ($l in $lines) {",
        "  $t = $l.Trim()",
        "  if ($t.Length -ge 4 -and $t -match '^[-=_\\u2500\\u2501]+$') { continue }",
        "  if ($l.Length -gt $longest.Length -and $l.Length -le " + (is2 ? "34" : "50") + ") { $longest = $l }",
        "}",
        "if ([string]::IsNullOrEmpty($longest)) { $longest = 'M' * " + (is2 ? "32" : "46") + " }",
        "$pt = [double]" + maxStartPt,
        "$minPt = [double]" + minFitPt,
        "$font = New-Object System.Drawing.Font('" + fontName + "', [float]$pt, [System.Drawing.FontStyle]::Bold)",
        "while ($pt -gt $minPt) {",
        "  $mw = $mg.MeasureString($longest, $font, [System.Drawing.PointF]::Empty, $fmtNoWrap).Width",
        "  if ($mw -le $usableW) { break }",
        "  $font.Dispose()",
        "  $pt = [Math]::Round($pt - 0.25, 2)",
        "  $font = New-Object System.Drawing.Font('" + fontName + "', [float]$pt, [System.Drawing.FontStyle]::Bold)",
        "}",
        "$lineH = [Math]::Ceiling($font.GetHeight($mg)) + 1",
        "$divH = 6",
        // Exact pre-measure pass so the entire slip fits on ONE compact continuous page with ZERO wasted feed!
        "$totalH = 8",
        "foreach ($l in $lines) {",
        "  $t = $l.Trim()",
        "  if ($t.Length -ge 4 -and $t -match '^[-=_\\u2500\\u2501]+$') { $totalH += $divH; continue }",
        "  if ([string]::IsNullOrEmpty($t)) { $totalH += [Math]::Ceiling($lineH * 0.5); continue }",
        "  $sz = $mg.MeasureString($l, $font, [int]$usableW, $fmtWrap)",
        "  $totalH += [Math]::Max($lineH, [Math]::Ceiling($sz.Height) + 1)",
        "}",
        "$mg.Dispose(); $bmp.Dispose()",
        "$paperH = [Math]::Max(140, [Math]::Min(3200, [int]$totalH + 22))",
        "$doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(2, 2, 2, 4)",
        "try {",
        "  $doc.DefaultPageSettings.PaperSize = New-Object System.Drawing.Printing.PaperSize('AMPS_Slip', " + paperW + ", $paperH)",
        "} catch {}",
        "$brush = [System.Drawing.Brushes]::Black",
        "$pen = New-Object System.Drawing.Pen([System.Drawing.Color]::Black, 1)",
        "$pen.DashStyle = [System.Drawing.Drawing2D.DashStyle]::Dash",
        "$doc.add_PrintPage({",
        "  param($sender, $e)",
        "  $g = $e.Graphics",
        "  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::SingleBitPerPixelGridFit",
        "  $x = 2",
        "  $y = 3",
        "  $w = $usableW",
        "  foreach ($l in $lines) {",
        "    $t = $l.Trim()",
        "    if ($t.Length -ge 4 -and $t -match '^[-=_\\u2500\\u2501]+$') {",
        "      $ly = $y + 3",
        "      $g.DrawLine($pen, $x, $ly, ($x + $w), $ly)",
        "      $y += $divH",
        "      continue",
        "    }",
        "    if ([string]::IsNullOrEmpty($t)) { $y += [Math]::Ceiling($lineH * 0.5); continue }",
        "    $sz = $g.MeasureString($l, $font, [int]$w, $fmtWrap)",
        "    $h = [Math]::Max($lineH, [Math]::Ceiling($sz.Height) + 1)",
        "    $rect = New-Object System.Drawing.RectangleF($x, $y, ($w + 4), ($h + 2))",
        "    $g.DrawString($l, $font, $brush, $rect, $fmtWrap)",
        "    $y += $h",
        "  }",
        "  $e.HasMorePages = $false",
        "})",
        "$doc.Print()",
        "$pen.Dispose()",
        "$font.Dispose()",
        "$doc.Dispose()",
        "Write-Output ('PRINT_OK|' + $pt + 'pt|' + $paperH)"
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
          const outS = String(stdout || "");
          const ok = !err && outS.includes("PRINT_OK");
          job.status = ok ? "printed" : "failed";
          job.error = ok ? "" : String((stderr || (err && err.message) || "GDI print failed")).trim().slice(0, 220);
          this.onQueueChange(this.getStatus());
          resolve({ ok, error: job.error, job, detail: outS.trim() });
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
    }, job, targetKind === "a4" ? 820 : 280);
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
          version: "1.1.0",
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
