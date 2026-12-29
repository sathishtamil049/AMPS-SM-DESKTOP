const EventEmitter = require("events");
const net = require("net");

let SerialPort = null;
let ReadlineParser = null;
let serialLoadError = "";
try {
  const sp = require("serialport");
  SerialPort = sp.SerialPort || sp;
  ReadlineParser = sp.ReadlineParser || require("@serialport/parser-readline").ReadlineParser;
} catch (err) {
  serialLoadError = err && err.message ? err.message : String(err);
}

const ANALYSER_PRESETS = [
  { key: "universal_auto", label: "Universal Auto-Detect", baud: 9600, protocol: "auto", desc: "Auto-decode any analyzer frame" },
  { key: "reil_dpmcu", label: "REIL (EMA-SL / EMAT / DPMCU)", baud: 2400, protocol: "auto", desc: "Rajasthan Electronics Analyzers" },
  { key: "lacto_scan", label: "Lactoscan (Milkotronic)", baud: 9600, protocol: "ascii", desc: "Lactoscan SA, MCC, Combo, Mini" },
  { key: "eko_continuous", label: "Ekomilk (Bulteh 2000)", baud: 2400, protocol: "ascii_cont", desc: "Ekomilk Total, Ultra, Horizon, Bond" },
  { key: "everest_julie", label: "Everest / REIL / Julie", baud: 9600, protocol: "auto", desc: "Everest, REIL, Julie Z7" },
  { key: "merry_dairy", label: "Merry Dairy / DudhVyapar", baud: 9600, protocol: "auto", desc: "Merry Dairy, Merry G, Prompt" },
  { key: "essec", label: "Essae (Solar / MA Series)", baud: 9600, protocol: "brackets", desc: "Essae Solar, MA, Milk Star ((...))" },
  { key: "master_eco", label: "Master Eco / Master Pro", baud: 2400, protocol: "auto", desc: "Master Eco, Pro, Classic, LM2" },
  { key: "eko_pro", label: "Eko / Eko Pro (8-byte BCD)", baud: 1200, protocol: "bcd_8", desc: "8-byte BCD hex frames" },
  { key: "eko_double_emt", label: "Eko Double (EMT BCD Stream)", baud: 1200, protocol: "bcd_stream", desc: "Continuous BCD hex stream" }
];

const BAUD_RATES = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200];

function decodeBcd16(seg) {
  if (!seg || seg.length < 16 || !/^\d{16}/.test(seg)) return null;
  const s16 = seg.slice(0, 16);
  if ((s16.startsWith("0000") || s16.startsWith("9999")) && (s16.slice(4, 8) === "0000" || s16.slice(4, 8) === "9999")) {
    return { fat: 0, snf: 0, clr: 0, water: 0, waiting: true };
  }
  const fat = parseInt(s16.slice(0, 4), 10) / 100.0;
  const snf = parseInt(s16.slice(4, 8), 10) / 100.0;
  const clr = parseInt(s16.slice(8, 12), 10) / 100.0;
  const water = parseInt(s16.slice(12, 16), 10) / 100.0;
  if (fat >= 0.1 && fat <= 15.0 && snf >= 0.1 && snf <= 15.0) {
    return { fat, snf, clr, water, waiting: false };
  }
  return null;
}

function parseAnalyserLine(raw, protocol = "auto") {
  const s = String(raw || "").trim();
  if (!s) return null;
  const proto = String(protocol || "auto").toLowerCase();

  // 0) Explicit analyzer busy / cleaning / waiting / zeroed status frames
  if (/\b(WAIT|TEST|CLEAN|BUSY|ZERO|READY|START)\b/i.test(s) && !/[1-9]\.[0-9]/.test(s)) {
    return { fat: 0, snf: 0, clr: 0, water: 0, waiting: true };
  }

  // 1) Bracketed ((...)) or (...) — ALWAYS scan ALL matches and pick the LAST (newest) frame!
  if (proto === "brackets" || proto === "auto" || proto === "ascii_cont" || proto === "ascii") {
    const allBrackets = [];
    const reDouble = /\(\(([^)]+)\)\)/g;
    let m;
    while ((m = reDouble.exec(s)) !== null) allBrackets.push(m[1]);
    if (!allBrackets.length) {
      const reSingle = /\(([^()]+)\)/g;
      while ((m = reSingle.exec(s)) !== null) allBrackets.push(m[1]);
    }
    for (let i = allBrackets.length - 1; i >= 0; i--) {
      const inner = allBrackets[i].trim();
      const dig = inner.replace(/\D+/g, "");
      if (dig.length >= 12 && !inner.includes(".") && !inner.includes(",")) {
        const b = decodeBcd16(dig.padEnd(16, "0"));
        if (b) return b;
      }
      const nums = (inner.match(/[0-9]+(?:\.[0-9]+)?/g) || []).map(Number).filter((x) => !Number.isNaN(x));
      if (nums.length >= 2) {
        if (nums[0] === 0 && nums[1] === 0) return { fat: 0, snf: 0, clr: 0, water: 0, waiting: true };
        if (nums[0] > 0 && nums[0] <= 15 && nums[1] > 0 && nums[1] <= 15) {
          return { fat: nums[0], snf: nums[1], clr: nums[2] || 0, water: nums[3] || 0, waiting: false };
        }
      }
    }
  }

  // 2) 8-byte BCD hex / packed 16-digit string — scan from RIGHT to LEFT for the newest reading!
  if (proto === "bcd_8" || proto === "bcd_stream" || proto === "auto") {
    const hx = s.replace(/[^0-9a-fA-F]/g, "");
    const looksHex = proto !== "auto" || (!s.includes(".") && !s.includes(",") && hx.length >= 16);
    if (hx.length >= 16 && looksHex) {
      for (let idx = hx.length - 16; idx >= 0; idx -= 1) {
        const b = decodeBcd16(hx.slice(idx, idx + 16));
        if (b) return b;
      }
    }
  }

  // 3) Labeled ASCII — take the LAST occurrence of each label in the buffer
  const lastNum = (re) => {
    let hit = null;
    let m;
    while ((m = re.exec(s)) !== null) hit = parseFloat(m[1]);
    return hit;
  };
  const fv = lastNum(/(?:FAT|F)\s*[:=]?\s*([0-9]+(?:\.[0-9]+)?)/gi);
  const sv = lastNum(/(?:SNF|S)\s*[:=]?\s*([0-9]+(?:\.[0-9]+)?)/gi);
  const cv = lastNum(/(?:CLR|LR|C)\s*[:=]?\s*([0-9]+(?:\.[0-9]+)?)/gi);
  const wv = lastNum(/(?:WATER|WTR|WAT|W)\s*[:=]?\s*([0-9]+(?:\.[0-9]+)?)/gi);
  if (fv !== null && sv !== null) {
    if (fv === 0 && sv === 0) return { fat: 0, snf: 0, clr: 0, water: 0, waiting: true };
    if (fv > 0 && fv <= 15 && sv > 0 && sv <= 15) {
      return { fat: fv, snf: sv, clr: cv !== null ? cv : 0, water: wv !== null ? wv : 0, waiting: false };
    }
  }

  // 4) Positional numeric fallback
  const nums = (s.match(/[0-9]+(?:\.[0-9]+)?/g) || []).map(Number).filter((x) => !Number.isNaN(x));
  if (nums.length >= 2) {
    if (nums[0] === 0 && nums[1] === 0) return { fat: 0, snf: 0, clr: 0, water: 0, waiting: true };
    if (nums[0] > 0 && nums[0] <= 15 && nums[1] > 0 && nums[1] <= 15) {
      return { fat: nums[0], snf: nums[1], clr: nums[2] || 0, water: nums[3] || 0, waiting: false };
    }
  }
  return null;
}

class HardwareManager extends EventEmitter {
  constructor(getConfig, saveConfig) {
    super();
    this.getConfig = getConfig;
    this.saveConfig = saveConfig;
    this.connections = {
      scale: { type: "none", handle: null, status: "disconnected", target: "", baud: 9600, reconnectTimer: null, manualDisconnect: false },
      analyser: { type: "none", handle: null, status: "disconnected", target: "", baud: 2400, reconnectTimer: null, manualDisconnect: false }
    };
    this.consoleLogs = [];
    this.lastReadings = { weight: "", fat: "", snf: "", clr: "", water: "", updatedAt: "", awaitingNewTest: false };
    this.demoMode = false;

    // Smart continuous-analyzer tracking (prevents stale test echo on REIL/Ekomilk)
    this._lastAnalyserSig = "";
    this._lastAnalyserRxAt = 0;
    this._awaitingNewTest = false;
    this._pendingMultiLine = { fat: null, snf: null, clr: null, water: null, updatedAt: 0 };
  }

  getPresets() {
    return { presets: ANALYSER_PRESETS, baudRates: BAUD_RATES, serialAvailable: !!SerialPort, serialLoadError };
  }

  appendLog(tag, line) {
    const ts = new Date().toTimeString().slice(0, 8);
    const entry = `[${ts}] ${tag}: ${String(line || "").trim()}`;
    this.consoleLogs.unshift(entry);
    if (this.consoleLogs.length > 180) this.consoleLogs.length = 180;
    this.emit("console", entry);
  }

  getState() {
    return {
      scale: {
        status: this.connections.scale.status,
        target: this.connections.scale.target,
        baud: this.connections.scale.baud,
        connected: this.connections.scale.status.startsWith("connected")
      },
      analyser: {
        status: this.connections.analyser.status,
        target: this.connections.analyser.target,
        baud: this.connections.analyser.baud,
        connected: this.connections.analyser.status.startsWith("connected")
      },
      demoMode: this.demoMode,
      awaitingNewTest: this._awaitingNewTest,
      lastReadings: Object.assign({}, this.lastReadings, { awaitingNewTest: this._awaitingNewTest }),
      serialAvailable: !!SerialPort,
      serialLoadError,
      logs: this.consoleLogs.slice(0, 80)
    };
  }

  async listPorts() {
    if (!SerialPort) return [];
    try {
      const list = await SerialPort.list();
      return list.map((p) => ({
        path: p.path,
        manufacturer: p.manufacturer || "",
        friendlyName: p.friendlyName || p.pnpId || p.path,
        vendorId: p.vendorId || "",
        productId: p.productId || "",
        serialNumber: p.serialNumber || ""
      }));
    } catch (err) {
      this.appendLog("ERR", `Port scan failed: ${err.message}`);
      return [];
    }
  }

  _setStatus(kind, statusStr) {
    const slot = this.connections[kind];
    if (!slot) return;
    slot.status = statusStr;
    this.emit("status", { kind, status: statusStr });
    this.appendLog(`ST-${kind.toUpperCase()}`, statusStr);
  }

  _clearReconnect(kind) {
    const slot = this.connections[kind];
    if (slot && slot.reconnectTimer) {
      clearTimeout(slot.reconnectTimer);
      slot.reconnectTimer = null;
    }
  }

  flushPort(kind) {
    const slot = this.connections[kind];
    if (slot && slot.type === "serial" && slot.handle && slot.handle.isOpen) {
      try { slot.handle.flush(() => {}); } catch (_e) {}
    }
  }

  /**
   * Arm analyzer for the next milk test (called automatically after Save/Print/Tare or manually via Next Sample).
   * Flushes OS serial buffer and suppresses rapid echoes of the previous completed test until a new test arrives.
   */
  armNextSample(reason = "next") {
    const cfg = this.getConfig();
    this.flushPort("analyser");
    this._pendingMultiLine = { fat: null, snf: null, clr: null, water: null, updatedAt: 0 };
    if (cfg.analyserIgnoreRepeats !== false) {
      this._awaitingNewTest = true;
      this.lastReadings.awaitingNewTest = true;
      this.appendLog("ANALYSER", `Armed for next test (${reason}) — ignoring repeated echo of [${this._lastAnalyserSig || "none"}]`);
      this.emit("state", this.getState());
    }
    return this.getState();
  }

  /** Force-accept the next frame even if identical to the previous farmer's reading */
  forceAcceptNext() {
    this._awaitingNewTest = false;
    this._lastAnalyserSig = "";
    this.lastReadings.awaitingNewTest = false;
    this.flushPort("analyser");
    this.appendLog("ANALYSER", "Accepting next incoming reading (repeat filter cleared).");
    this.emit("state", this.getState());
    return this.getState();
  }

  async connectSerial(kind, comPath, baudRate) {
    if (!["scale", "analyser"].includes(kind)) throw new Error("Invalid hardware kind");
    if (!SerialPort) throw new Error(`SerialPort driver unavailable: ${serialLoadError || "install serialport"}`);
    if (!comPath) throw new Error("Select a COM port first");

    await this.disconnect(kind, true);
    const slot = this.connections[kind];
    const baud = parseInt(baudRate, 10) || (kind === "scale" ? 9600 : 2400);
    slot.manualDisconnect = false;
    slot.target = comPath;
    slot.baud = baud;
    slot.type = "serial";

    if (kind === "analyser") {
      this._awaitingNewTest = false;
      this._lastAnalyserSig = "";
      this._lastAnalyserRxAt = 0;
      this._pendingMultiLine = { fat: null, snf: null, clr: null, water: null, updatedAt: 0 };
    }

    return new Promise((resolve, reject) => {
      try {
        const port = new SerialPort({ path: comPath, baudRate: baud, dataBits: 8, stopBits: 1, parity: "none", autoOpen: false });
        slot.handle = port;

        const cfg = this.getConfig();
        const presetKey = cfg.analyserPreset || "universal_auto";
        const presetObj = ANALYSER_PRESETS.find((x) => x.key === presetKey) || ANALYSER_PRESETS[0];

        if (kind === "analyser" && (presetObj.protocol === "bcd_8" || presetObj.protocol === "bcd_stream")) {
          let hexBuf = "";
          let hexTimer = null;
          port.on("data", (buf) => {
            hexBuf += Buffer.from(buf).toString("hex").toUpperCase();
            if (hexBuf.length > 64) hexBuf = hexBuf.slice(-32);
            if (hexBuf.length >= 16) {
              const out = hexBuf;
              hexBuf = "";
              if (hexTimer) { clearTimeout(hexTimer); hexTimer = null; }
              this._handleIncomingLine(kind, out);
            } else {
              if (hexTimer) clearTimeout(hexTimer);
              hexTimer = setTimeout(() => {
                if (hexBuf.length > 0) {
                  const out = hexBuf;
                  hexBuf = "";
                  this._handleIncomingLine(kind, out);
                }
              }, 220);
            }
          });
        } else {
          // Real-time frame extractor: extracts complete `((...))`, `(...)`, CR, or LF frames IMMEDIATELY
          // so continuous REIL / Ekomilk streams without newlines NEVER clog rxBuf with stale tests!
          let rxBuf = "";
          let idleTimer = null;
          const flushChunk = (txt) => {
            const clean = String(txt || "").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "").trim();
            if (clean) this._handleIncomingLine(kind, clean);
          };

          port.on("data", (buf) => {
            rxBuf += Buffer.from(buf).toString("utf8");
            if (rxBuf.length > 512) rxBuf = rxBuf.slice(-256);

            // 1) Immediate bracketed frame extraction for analyzers (e.g. REIL / Ekomilk / Essae continuous)
            if (kind === "analyser" && rxBuf.includes(")")) {
              const endIdx = rxBuf.lastIndexOf(")");
              const startDouble = rxBuf.lastIndexOf("((", endIdx);
              const startSingle = rxBuf.lastIndexOf("(", endIdx);
              const startIdx = startDouble >= 0 ? startDouble : startSingle;
              if (startIdx >= 0) {
                const frame = rxBuf.slice(startIdx, endIdx + 1);
                rxBuf = rxBuf.slice(endIdx + 1);
                if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
                flushChunk(frame);
              } else {
                rxBuf = rxBuf.slice(endIdx + 1);
              }
            }

            // 2) Line-delimited CR / LF extraction (keep only the newest complete line if burst arrives)
            if (/[\r\n]/.test(rxBuf)) {
              const parts = rxBuf.split(/[\r\n]+/);
              rxBuf = parts.pop() || "";
              for (const part of parts) {
                flushChunk(part);
              }
            }

            // 3) Idle-flush fallback for non-delimited packets
            if (idleTimer) clearTimeout(idleTimer);
            if (rxBuf.trim().length > 0) {
              idleTimer = setTimeout(() => {
                const rem = rxBuf;
                rxBuf = "";
                flushChunk(rem);
              }, 240);
            }
          });
        }

        port.on("error", (err) => {
          this._setStatus(kind, `error:${err.message}`);
        });

        port.on("close", () => {
          slot.handle = null;
          if (!slot.manualDisconnect) {
            this._setStatus(kind, `reconnecting:${comPath}`);
            this._clearReconnect(kind);
            slot.reconnectTimer = setTimeout(() => {
              this.connectSerial(kind, comPath, baud).catch(() => {});
            }, 3500);
          } else {
            this._setStatus(kind, "disconnected");
          }
        });

        port.open((err) => {
          if (err) {
            slot.handle = null;
            this._setStatus(kind, `error:${err.message}`);
            reject(err);
            return;
          }
          // Assert DTR/RTS and flush stale OS serial buffer immediately on open
          try { port.set({ dtr: true, rts: true }, () => {}); } catch (_e) {}
          try { port.flush(() => {}); } catch (_e) {}

          this._setStatus(kind, `connected:${comPath} (${baud})`);
          const latest = this.getConfig();
          if (kind === "scale") {
            latest.scalePort = comPath;
            latest.scaleBaud = baud;
            latest.scaleMode = "serial";
          } else {
            latest.analyserPort = comPath;
            latest.analyserBaud = baud;
            latest.analyserMode = "serial";
          }
          this.saveConfig(latest);
          resolve({ ok: true, status: slot.status });
        });
      } catch (e) {
        this._setStatus(kind, `error:${e.message}`);
        reject(e);
      }
    });
  }

  async connectTcp(kind, host, portNum) {
    if (!["scale", "analyser"].includes(kind)) throw new Error("Invalid hardware kind");
    await this.disconnect(kind, true);
    const slot = this.connections[kind];
    const h = String(host || "192.168.1.50").trim();
    const p = parseInt(portNum, 10) || (kind === "scale" ? 5001 : 5002);
    slot.manualDisconnect = false;
    slot.target = `${h}:${p}`;
    slot.baud = p;
    slot.type = "tcp";

    return new Promise((resolve, reject) => {
      const sock = new net.Socket();
      slot.handle = sock;
      let buf = "";

      sock.setTimeout(15000);
      sock.connect(p, h, () => {
        sock.setTimeout(0);
        this._setStatus(kind, `connected:TCP ${h}:${p}`);
        resolve({ ok: true, status: slot.status });
      });

      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.length > 512) buf = buf.slice(-256);
        const parts = buf.split(/[\r\n]+/);
        buf = parts.pop() || "";
        for (const ln of parts) {
          if (ln.trim()) this._handleIncomingLine(kind, ln.trim());
        }
      });

      sock.on("error", (err) => {
        this._setStatus(kind, `error:${err.message}`);
        reject(err);
      });

      sock.on("close", () => {
        slot.handle = null;
        if (!slot.manualDisconnect) {
          this._setStatus(kind, `reconnecting:${h}:${p}`);
          this._clearReconnect(kind);
          slot.reconnectTimer = setTimeout(() => {
            this.connectTcp(kind, h, p).catch(() => {});
          }, 4000);
        } else {
          this._setStatus(kind, "disconnected");
        }
      });
    });
  }

  async disconnect(kind, silent = false) {
    const slot = this.connections[kind];
    if (!slot) return;
    slot.manualDisconnect = true;
    this._clearReconnect(kind);
    const h = slot.handle;
    slot.handle = null;
    if (h) {
      try {
        if (slot.type === "serial" && h.isOpen) {
          await new Promise((res) => h.close(() => res()));
        } else if (slot.type === "tcp") {
          h.destroy();
        }
      } catch (_e) {}
    }
    if (!silent) this._setStatus(kind, "disconnected");
  }

  sendCommand(kind, rawCmd) {
    const slot = this.connections[kind];
    if (!slot || !slot.handle) {
      this.appendLog(`TX-${kind.toUpperCase()}`, `FAILED (not connected): ${rawCmd}`);
      return false;
    }
    try {
      const data = String(rawCmd || "");
      slot.handle.write(data);
      this.appendLog(`TX-${kind.toUpperCase()}`, data.replace(/\r/g, "\\r").replace(/\n/g, "\\n"));
      return true;
    } catch (err) {
      this.appendLog(`TX-${kind.toUpperCase()}`, `ERR: ${err.message}`);
      return false;
    }
  }

  _tryAccumulateMultiLine(cleanLine) {
    const nowMs = Date.now();
    if (nowMs - this._pendingMultiLine.updatedAt > 2000) {
      this._pendingMultiLine = { fat: null, snf: null, clr: null, water: null, updatedAt: nowMs };
    }
    let touched = false;
    const fm = /(?:^|[\s,;])(?:FAT|F)\s*[:=]?\s*([0-9]+(?:\.[0-9]+)?)/i.exec(cleanLine);
    const sm = /(?:^|[\s,;])(?:SNF|S)\s*[:=]?\s*([0-9]+(?:\.[0-9]+)?)/i.exec(cleanLine);
    const cm = /(?:^|[\s,;])(?:CLR|LR|C)\s*[:=]?\s*([0-9]+(?:\.[0-9]+)?)/i.exec(cleanLine);
    const wm = /(?:^|[\s,;])(?:WATER|WTR|WAT|W)\s*[:=]?\s*([0-9]+(?:\.[0-9]+)?)/i.exec(cleanLine);
    if (fm) { this._pendingMultiLine.fat = parseFloat(fm[1]); touched = true; }
    if (sm) { this._pendingMultiLine.snf = parseFloat(sm[1]); touched = true; }
    if (cm) { this._pendingMultiLine.clr = parseFloat(cm[1]); touched = true; }
    if (wm) { this._pendingMultiLine.water = parseFloat(wm[1]); touched = true; }
    if (touched) this._pendingMultiLine.updatedAt = nowMs;

    if (this._pendingMultiLine.fat > 0 && this._pendingMultiLine.snf > 0) {
      const res = {
        fat: this._pendingMultiLine.fat,
        snf: this._pendingMultiLine.snf,
        clr: this._pendingMultiLine.clr || 0,
        water: this._pendingMultiLine.water || 0,
        waiting: false
      };
      this._pendingMultiLine = { fat: null, snf: null, clr: null, water: null, updatedAt: 0 };
      return res;
    }
    return null;
  }

  _handleIncomingLine(kind, cleanLine) {
    if (!cleanLine) return;
    const nowMs = Date.now();
    const nowS = new Date().toTimeString().slice(0, 8);

    if (kind === "scale") {
      this.appendLog("RX-SCALE", cleanLine);
      const m = /[0-9]+(?:\.[0-9]+)?/.exec(cleanLine);
      if (m) {
        this.lastReadings.weight = parseFloat(m[0]).toFixed(3);
        this.lastReadings.updatedAt = nowS;
      }
      this.emit("data", { kind: "scale", line: cleanLine, parsed: { weight: this.lastReadings.weight } });
      return;
    }

    if (kind === "analyser") {
      const gapMs = this._lastAnalyserRxAt > 0 ? (nowMs - this._lastAnalyserRxAt) : 999999;
      this._lastAnalyserRxAt = nowMs;

      const cfg = this.getConfig();
      const preset = ANALYSER_PRESETS.find((x) => x.key === (cfg.analyserPreset || "universal_auto")) || ANALYSER_PRESETS[0];
      let parsed = parseAnalyserLine(cleanLine, preset.protocol);
      if (!parsed) parsed = this._tryAccumulateMultiLine(cleanLine);

      // Zero / waiting / testing frame resets anti-repeat latch so next real result is guaranteed to populate!
      if (parsed && parsed.waiting) {
        this.appendLog("RX-ANALYSER", `${cleanLine} [WAITING / NEW TEST]`);
        this._awaitingNewTest = false;
        this._lastAnalyserSig = "";
        this.lastReadings.awaitingNewTest = false;
        return;
      }

      if (parsed && !parsed.waiting) {
        const sig = `${parsed.fat.toFixed(2)}|${parsed.snf.toFixed(2)}|${parsed.clr.toFixed(1)}`;
        const ignoreRepeats = cfg.analyserIgnoreRepeats !== false;

        // If armed for next test AND the machine is rapidly echoing the EXACT previous test (gap < 5s), ignore echo!
        if (ignoreRepeats && this._awaitingNewTest && sig === this._lastAnalyserSig && gapMs < 5000) {
          return;
        }

        // New test value arrived (or >= 5s test-cycle gap elapsed): unlock & forward fresh reading!
        this._awaitingNewTest = false;
        this._lastAnalyserSig = sig;
        this.lastReadings.fat = parsed.fat.toFixed(2);
        this.lastReadings.snf = parsed.snf.toFixed(2);
        this.lastReadings.clr = parsed.clr.toFixed(1);
        this.lastReadings.water = parsed.water.toFixed(1);
        this.lastReadings.updatedAt = nowS;
        this.lastReadings.awaitingNewTest = false;

        const forwardLine = `FAT:${parsed.fat.toFixed(2)} SNF:${parsed.snf.toFixed(2)} CLR:${parsed.clr.toFixed(1)} WATER:${parsed.water.toFixed(1)}`;
        this.appendLog("RX-ANALYSER", `${cleanLine} -> ${forwardLine}`);
        this.emit("data", { kind: "analyser", line: forwardLine, raw: cleanLine, parsed });
      } else {
        this.appendLog("RX-ANALYSER", cleanLine);
      }
    }
  }

  triggerDemoReading() {
    this.demoMode = true;
    this._awaitingNewTest = false;
    const nowS = new Date().toTimeString().slice(0, 8);
    const f = (3.8 + Math.random() * 1.6).toFixed(2);
    const s = (8.1 + Math.random() * 0.7).toFixed(2);
    const c = (27.5 + Math.random() * 1.8).toFixed(1);
    const w = (4.5 + Math.random() * 9.5).toFixed(3);
    this.lastReadings = { weight: w, fat: f, snf: s, clr: c, water: "0.0", updatedAt: nowS, awaitingNewTest: false };
    this._lastAnalyserSig = `${f}|${s}|${c}`;
    this.appendLog("DEMO", `Sample -> Weight ${w} L | FAT ${f} | SNF ${s} | CLR ${c}`);
    this.emit("data", { kind: "scale", line: `+0${w} Lt`, parsed: { weight: w } });
    this.emit("data", { kind: "analyser", line: `FAT:${f} SNF:${s} CLR:${c} WATER:0.0`, parsed: { fat: Number(f), snf: Number(s), clr: Number(c), water: 0 } });
    return this.lastReadings;
  }

  async autoConnectSaved() {
    const cfg = this.getConfig();
    if (!cfg.autoConnectHardware) return;
    if (cfg.scaleMode === "serial" && cfg.scalePort) {
      this.connectSerial("scale", cfg.scalePort, cfg.scaleBaud || 9600).catch(() => {});
    } else if (cfg.scaleMode === "tcp" && cfg.scaleTcpHost) {
      this.connectTcp("scale", cfg.scaleTcpHost, cfg.scaleTcpPort || 5001).catch(() => {});
    }
    if (cfg.analyserMode === "serial" && cfg.analyserPort) {
      this.connectSerial("analyser", cfg.analyserPort, cfg.analyserBaud || 2400).catch(() => {});
    } else if (cfg.analyserMode === "tcp" && cfg.analyserTcpHost) {
      this.connectTcp("analyser", cfg.analyserTcpHost, cfg.analyserTcpPort || 5002).catch(() => {});
    }
  }

  async shutdown() {
    await this.disconnect("scale", true);
    await this.disconnect("analyser", true);
  }
}

module.exports = { HardwareManager, ANALYSER_PRESETS, BAUD_RATES, parseAnalyserLine };
