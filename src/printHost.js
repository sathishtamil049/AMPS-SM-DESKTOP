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
  for (const ln of rawLines) {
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

function buildEscPosBuffer(text, widthMode) {
  const is2 = String(widthMode || "2inch").includes("2");
  const cols = is2 ? 32 : 48;
  const lines = normalizeThermalLines(text);
  const chunks = [];

  // Initialize printer & clear internal buffer (ESC @)
  chunks.push(Buffer.from([0x1B, 0x40]));
  // Compact line spacing (ESC 3 24 -> 24 dots)
  chunks.push(Buffer.from([0x1B, 0x33, 0x18]));
  // Font A (0x00) for standard 32/48 cols
  chunks.push(Buffer.from([0x1B, 0x4D, 0x00]));

  lines.forEach((rawLine, idx) => {
    const clean = String(rawLine || "")
      .replace(/₹/g, "Rs.")
      .replace(/[\u2500\u2501]/g, "-")
      .replace(/[^\x20-\x7E]/g, " ");
    const trimmed = clean.trim();
    const isDivider = trimmed.length >= 4 && /^[-=_]+$/.test(trimmed);
    const outLine = isDivider ? "-".repeat(cols) : clean.slice(0, cols);
    const isEmphasis = idx <= 1 || /NET TOTAL|GRAND TOTAL|TOTAL LTR/i.test(outLine);

    if (isEmphasis) chunks.push(Buffer.from([0x1B, 0x45, 0x01])); // Bold ON
    chunks.push(Buffer.from(outLine + "\r\n", "ascii"));
    if (isEmphasis) chunks.push(Buffer.from([0x1B, 0x45, 0x00])); // Bold OFF
  });

  // Compact feed 3 lines + partial cut (ignored safely on tear-bar printers)
  chunks.push(Buffer.from([0x1B, 0x64, 0x03]));
  chunks.push(Buffer.from([0x1D, 0x56, 0x42, 0x00]));
  return Buffer.concat(chunks);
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
    // Strict FIFO print lock so overlapping jobs never stall Everycom USB buffer!
    this._printChain = Promise.resolve();
  }

  _enqueueSerialized(taskFn) {
    const run = this._printChain.then(async () => {
      try {
        return await taskFn();
      } finally {
        await new Promise((r) => setTimeout(r, 320));
      }
    });
    this._printChain = run.catch(() => {});
    return run;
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
      status: "queued",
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
      thermalPrintEngine: cfg.thermalPrintEngine || "auto_smart",
      a4Printer: cfg.a4Printer || "",
      silentPrint: cfg.silentPrint !== false,
      queue: this.queue.slice(0, 25)
    };
  }

  printThermalText(widthMode, title, text) {
    const cfg = this.getConfig();
    const effWidth = String(widthMode || cfg.thermalWidth || "2inch").toLowerCase();
    const deviceName = (cfg.thermalPrinter || "").trim();
    const job = this._recordJob(title, "thermal", effWidth, deviceName);

    return this._enqueueSerialized(() => this._executeThermalPrint(effWidth, title, text, job));
  }

  async _executeThermalPrint(effWidth, title, text, job) {
    const cfg = this.getConfig();
    const is2 = effWidth.includes("2");
    const is3 = effWidth.includes("3") || effWidth.includes("576");
    const widthMm = is2 ? 48 : (is3 ? 72 : 94);
    const fontSizePx = is2 ? (Number(cfg.fontScale2Inch) || 9.5) : (Number(cfg.fontScale4Inch) || 11.5);
    const deviceName = (cfg.thermalPrinter || "").trim();
    const silent = cfg.silentPrint !== false;
    const engine = (cfg.thermalPrintEngine || "auto_smart").toLowerCase();
    const cleanText = normalizeThermalLines(text).join("\n");
    const hasTamil = /[\u0B80-\u0BFF]/.test(cleanText);

    job.status = "printing";
    this.onQueueChange(this.getStatus());

    // 1) Raw ESC/POS via Windows Winspool (fastest, zero row-clipping for 7–150 row Shift Reports!)
    if (process.platform === "win32" && silent && ((engine === "auto_smart" && !hasTamil) || engine === "raw_escpos")) {
      const rawRes = await this._printWindowsRawEscPos(deviceName, title, cleanText, effWidth, job);
      if (rawRes.ok) return rawRes;
      job.status = "retrying (GDI)";
      this.onQueueChange(this.getStatus());
    }

    // 2) Auto-Paginating Windows Native GDI (handles Tamil Unicode + multi-page Shift Reports without clipping!)
    if (process.platform === "win32" && silent && (engine === "auto_smart" || engine === "win_gdi" || engine === "raw_escpos")) {
      const gdiRes = await this._printWindowsGdiThermal(deviceName, title, cleanText, effWidth, fontSizePx, job);
      if (gdiRes.ok) return gdiRes;
      job.status = "retrying (Web)";
      this.onQueueChange(this.getStatus());
    }

    // 3) Hardened Chromium Spooler fallback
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

  _printWindowsRawEscPos(printerName, title, text, widthMode, job) {
    return new Promise((resolve) => {
      const stamp = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
      const tmpDir = os.tmpdir();
      const binFile = path.join(tmpDir, `amps_raw_${stamp}.bin`);
      const psFile = path.join(tmpDir, `amps_raw_${stamp}.ps1`);

      const cleanup = () => {
        try { if (fs.existsSync(binFile)) fs.unlinkSync(binFile); } catch (_e) {}
        try { if (fs.existsSync(psFile)) fs.unlinkSync(psFile); } catch (_e) {}
      };

      try {
        const rawBuf = buildEscPosBuffer(text, widthMode);
        fs.writeFileSync(binFile, rawBuf);
      } catch (e) {
        cleanup();
        resolve({ ok: false, error: e.message, job });
        return;
      }

      const safePrinter = String(printerName || "").replace(/'/g, "''");
      const safeTitle = String(title || "AMPS-SM Receipt").replace(/'/g, "''");
      const safeBinPath = binFile.replace(/'/g, "''");

      const psLines = [
        "Add-Type -AssemblyName System.Drawing",
        "$code = @'",
        "using System;",
        "using System.Runtime.InteropServices;",
        "public class AmpsRawPrinter {",
        "  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Ansi)]",
        "  public class DOCINFOA {",
        "    [MarshalAs(UnmanagedType.LPStr)] public string pDocName;",
        "    [MarshalAs(UnmanagedType.LPStr)] public string pOutputFile;",
        "    [MarshalAs(UnmanagedType.LPStr)] public string pDataType;",
        "  }",
        "  [DllImport(\"winspool.Drv\", EntryPoint=\"OpenPrinterA\", SetLastError=true, CharSet=CharSet.Ansi)]",
        "  public static extern bool OpenPrinter(string szPrinter, out IntPtr hPrinter, IntPtr pd);",
        "  [DllImport(\"winspool.Drv\", EntryPoint=\"ClosePrinter\", SetLastError=true)]",
        "  public static extern bool ClosePrinter(IntPtr hPrinter);",
        "  [DllImport(\"winspool.Drv\", EntryPoint=\"StartDocPrinterA\", SetLastError=true, CharSet=CharSet.Ansi)]",
        "  public static extern bool StartDocPrinter(IntPtr hPrinter, int level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFOA di);",
        "  [DllImport(\"winspool.Drv\", EntryPoint=\"EndDocPrinter\", SetLastError=true)]",
        "  public static extern bool EndDocPrinter(IntPtr hPrinter);",
        "  [DllImport(\"winspool.Drv\", EntryPoint=\"StartPagePrinter\", SetLastError=true)]",
        "  public static extern bool StartPagePrinter(IntPtr hPrinter);",
        "  [DllImport(\"winspool.Drv\", EntryPoint=\"EndPagePrinter\", SetLastError=true)]",
        "  public static extern bool EndPagePrinter(IntPtr hPrinter);",
        "  [DllImport(\"winspool.Drv\", EntryPoint=\"WritePrinter\", SetLastError=true)]",
        "  public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, int dwCount, out int dwWritten);",
        "  public static bool SendBytes(string printerName, string docName, byte[] bytes) {",
        "    IntPtr hPrinter = IntPtr.Zero;",
        "    if (!OpenPrinter(printerName, out hPrinter, IntPtr.Zero)) return false;",
        "    bool ok = false;",
        "    try {",
        "      DOCINFOA di = new DOCINFOA();",
        "      di.pDocName = docName;",
        "      di.pDataType = \"RAW\";",
        "      if (StartDocPrinter(hPrinter, 1, di)) {",
        "        if (StartPagePrinter(hPrinter)) {",
        "          IntPtr ptr = Marshal.AllocCoTaskMem(bytes.Length);",
        "          try {",
        "            Marshal.Copy(bytes, 0, ptr, bytes.Length);",
        "            int written = 0;",
        "            ok = WritePrinter(hPrinter, ptr, bytes.Length, out written) && written == bytes.Length;",
        "          } finally { Marshal.FreeCoTaskMem(ptr); }",
        "          EndPagePrinter(hPrinter);",
        "        }",
        "        EndDocPrinter(hPrinter);",
        "      }",
        "    } finally { ClosePrinter(hPrinter); }",
        "    return ok;",
        "  }",
        "}",
        "'@",
        "Add-Type -TypeDefinition $code -Language CSharp",
        "$pName = '" + safePrinter + "'",
        "if ([string]::IsNullOrWhiteSpace($pName)) {",
        "  $ps = New-Object System.Drawing.Printing.PrinterSettings",
        "  $pName = $ps.PrinterName",
        "}",
        "$bytes = [System.IO.File]::ReadAllBytes('" + safeBinPath + "')",
        "$res = [AmpsRawPrinter]::SendBytes($pName, '" + safeTitle + "', $bytes)",
        "if (-not $res) { throw ('RAW write failed on ' + $pName) }",
        "Write-Output ('RAW_OK|' + $bytes.Length)"
      ];

      try {
        fs.writeFileSync(psFile, "\uFEFF" + psLines.join("\r\n"), "utf8");
      } catch (e) {
        cleanup();
        resolve({ ok: false, error: e.message, job });
        return;
      }

      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile],
        { timeout: 20000, windowsHide: true },
        (err, stdout, stderr) => {
          cleanup();
          const outS = String(stdout || "");
          const ok = !err && outS.includes("RAW_OK");
          job.status = ok ? "printed (RAW)" : "failed";
          job.error = ok ? "" : String((stderr || (err && err.message) || "RAW ESC/POS failed")).trim().slice(0, 200);
          this.onQueueChange(this.getStatus());
          resolve({ ok, error: job.error, job, detail: outS.trim() });
        }
      );
    });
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
        "$drvW = [Math]::Floor($doc.DefaultPageSettings.PrintableArea.Width)",
        "if ($drvW -lt 140 -or $drvW -gt " + (safeUsableW + 25) + ") { $drvW = " + safeUsableW + " }",
        "$usableW = [Math]::Min($drvW - 6, " + safeUsableW + ")",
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
        "$totalH = 10",
        "foreach ($l in $lines) {",
        "  $t = $l.Trim()",
        "  if ($t.Length -ge 4 -and $t -match '^[-=_\\u2500\\u2501]+$') { $totalH += $divH; continue }",
        "  if ([string]::IsNullOrEmpty($t)) { $totalH += [Math]::Ceiling($lineH * 0.5); continue }",
        "  $sz = $mg.MeasureString($l, $font, [int]$usableW, $fmtWrap)",
        "  $totalH += [Math]::Max($lineH, [Math]::Ceiling($sz.Height) + 1)",
        "}",
        "$mg.Dispose(); $bmp.Dispose()",
        "$paperH = [Math]::Max(160, [Math]::Min(3200, [int]$totalH + 28))",
        "$doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(2, 2, 2, 4)",
        "try {",
        "  $doc.DefaultPageSettings.PaperSize = New-Object System.Drawing.Printing.PaperSize('AMPS_Slip', " + paperW + ", $paperH)",
        "} catch {}",
        "$brush = [System.Drawing.Brushes]::Black",
        "$pen = New-Object System.Drawing.Pen([System.Drawing.Color]::Black, 1)",
        "$pen.DashStyle = [System.Drawing.Drawing2D.DashStyle]::Dash",
        // Auto-paginating PrintPage handler: NEVER clips rows 4..N even if driver clamps PageBounds.Height!
        "$script:lineIdx = 0",
        "$doc.add_PrintPage({",
        "  param($sender, $e)",
        "  $g = $e.Graphics",
        "  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::SingleBitPerPixelGridFit",
        "  $x = 2",
        "  $y = 3",
        "  $w = $usableW",
        "  $pageMaxY = [Math]::Max(120, $e.PageBounds.Height - 10)",
        "  while ($script:lineIdx -lt $lines.Count) {",
        "    $l = $lines[$script:lineIdx]",
        "    $t = $l.Trim()",
        "    if ($t.Length -ge 4 -and $t -match '^[-=_\\u2500\\u2501]+$') {",
        "      if (($y + $divH) -gt $pageMaxY -and $y -gt 10) { $e.HasMorePages = $true; return }",
        "      $ly = $y + 3",
        "      $g.DrawLine($pen, $x, $ly, ($x + $w), $ly)",
        "      $y += $divH",
        "      $script:lineIdx++",
        "      continue",
        "    }",
        "    if ([string]::IsNullOrEmpty($t)) {",
        "      $y += [Math]::Ceiling($lineH * 0.5)",
        "      $script:lineIdx++",
        "      continue",
        "    }",
        "    $sz = $g.MeasureString($l, $font, [int]$w, $fmtWrap)",
        "    $h = [Math]::Max($lineH, [Math]::Ceiling($sz.Height) + 1)",
        "    if (($y + $h) -gt $pageMaxY -and $y -gt 10) { $e.HasMorePages = $true; return }",
        "    $rect = New-Object System.Drawing.RectangleF($x, $y, ($w + 4), ($h + 2))",
        "    $g.DrawString($l, $font, $brush, $rect, $fmtWrap)",
        "    $y += $h",
        "    $script:lineIdx++",
        "  }",
        "  $e.HasMorePages = $false",
        "})",
        "$doc.Print()",
        "$pen.Dispose()",
        "$font.Dispose()",
        "$doc.Dispose()",
        "Write-Output ('PRINT_OK|' + $pt + 'pt|' + $paperH)"
      );

      const cleanup = () => {
        try { if (fs.existsSync(txtFile)) fs.unlinkSync(txtFile); } catch (_e) {}
        try { if (fs.existsSync(psFile)) fs.unlinkSync(psFile); } catch (_e) {}
      };

      try {
        fs.writeFileSync(txtFile, "\uFEFF" + String(text || ""), "utf8");
        fs.writeFileSync(psFile, "\uFEFF" + psLines.join("\r\n"), "utf8");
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
          job.status = ok ? "printed (GDI)" : "failed";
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

    return this._enqueueSerialized(() => this._printHtmlHidden(htmlContent, {
      silent,
      printBackground: true,
      deviceName: deviceName || undefined,
      dpi: { horizontal: 600, vertical: 600 },
      pageSize: targetKind === "a4" ? "A4" : undefined
    }, job, targetKind === "a4" ? 820 : 280));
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

    return this._enqueueSerialized(() => new Promise((resolve) => {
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
    }));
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
    const resolveConfiguredOrigin = () => {
      try {
        const u = new URL(String((this.getConfig() || {}).serverUrl || "https://aavin.smitpark.co.in"));
        return u.origin;
      } catch (_e) {
        return "https://aavin.smitpark.co.in";
      }
    };

    this.server = http.createServer((req, res) => {
      const cfgOrigin = resolveConfiguredOrigin();
      const origin = String(req.headers.origin || "");
      const isTrusted = origin === cfgOrigin || origin.startsWith("http://127.0.0.1") || origin.startsWith("http://localhost") || origin.startsWith("https://");
      const allowOrigin = isTrusted ? origin : cfgOrigin;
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
          version: "1.2.0",
          printHost: this.getStatus(),
          hardware: hwManager ? hwManager.getState() : null
        }));
        return;
      }

      if (req.method === "POST" && (req.url === "/print/thermal" || req.url === "/print/html" || req.url === "/hw/tare" || req.url === "/hw/next-sample")) {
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
              if (hwManager) hwManager.armNextSample("http_tare");
              res.writeHead(200);
              res.end(JSON.stringify({ ok }));
              return;
            }
            if (req.url === "/hw/next-sample") {
              const st = hwManager ? hwManager.armNextSample("http_next") : null;
              res.writeHead(200);
              res.end(JSON.stringify({ ok: true, state: st }));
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
