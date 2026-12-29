const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

class OfflineStore {
  constructor(userDataDir) {
    this.dir = userDataDir;
    this.sqlitePath = path.join(userDataDir, "amps_offline.sqlite");
    this.jsonFallbackPath = path.join(userDataDir, "amps_offline_fallback.json");
    this.db = null;
    this.engine = "none";
    this.fallback = {
      members: [],
      rates: [],
      slabs: [],
      meta: { rate_mode: "matrix_table", default_ts_factor: 3.40, society_name: "VRPD-19 Koovadu MPCS", last_catalog_sync: "" },
      queue: []
    };
  }

  async init() {
    fs.mkdirSync(this.dir, { recursive: true });
    try {
      const initSqlJs = require("sql.js");
      const wasmDir = path.dirname(require.resolve("sql.js/dist/sql-wasm.wasm"));
      const SQL = await initSqlJs({ locateFile: (f) => path.join(wasmDir, f) });
      if (fs.existsSync(this.sqlitePath)) {
        const buf = fs.readFileSync(this.sqlitePath);
        this.db = new SQL.Database(new Uint8Array(buf));
      } else {
        this.db = new SQL.Database();
      }
      this._ensureSchema();
      this.engine = "sqlite";
      this._persist();
      return { ok: true, engine: this.engine };
    } catch (err) {
      this.engine = "json";
      this._loadFallback();
      return { ok: true, engine: this.engine, note: err.message };
    }
  }

  _ensureSchema() {
    if (!this.db) return;
    this.db.run(`
      CREATE TABLE IF NOT EXISTS cached_members (
        mem_code TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        mobile_no TEXT NOT NULL DEFAULT '',
        animal_type TEXT NOT NULL DEFAULT 'Cow',
        incentive_per_ltr REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'Active',
        party_type TEXT NOT NULL DEFAULT 'Producer'
      );
      CREATE TABLE IF NOT EXISTS cached_rates (
        animal TEXT NOT NULL,
        fat REAL NOT NULL,
        snf REAL NOT NULL,
        rate REAL NOT NULL,
        PRIMARY KEY (animal, fat, snf)
      );
      CREATE TABLE IF NOT EXISTS cached_slabs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        animal TEXT NOT NULL,
        from_ts REAL NOT NULL,
        to_ts REAL NOT NULL,
        ts_rate REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS offline_queue (
        uuid TEXT PRIMARY KEY,
        proc_date TEXT NOT NULL,
        proc_time TEXT NOT NULL,
        shift TEXT NOT NULL,
        mem_code TEXT NOT NULL,
        member_name TEXT NOT NULL DEFAULT '',
        animal_type TEXT NOT NULL DEFAULT 'Cow',
        qty_ltr REAL NOT NULL,
        fat REAL NOT NULL,
        snf REAL NOT NULL,
        lr_val REAL NOT NULL DEFAULT 0,
        water_pct REAL NOT NULL DEFAULT 0,
        rate_per_ltr REAL NOT NULL DEFAULT 0,
        incentive_per_ltr REAL NOT NULL DEFAULT 0,
        milk_amount REAL NOT NULL DEFAULT 0,
        incentive_amount REAL NOT NULL DEFAULT 0,
        gross_amount REAL NOT NULL DEFAULT 0,
        w_status TEXT NOT NULL DEFAULT 'Offline',
        a_status TEXT NOT NULL DEFAULT 'Offline',
        synced INTEGER NOT NULL DEFAULT 0,
        sync_error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);
  }

  _persist() {
    if (this.engine === "sqlite" && this.db) {
      const data = this.db.export();
      const tmp = this.sqlitePath + ".tmp";
      fs.writeFileSync(tmp, Buffer.from(data));
      fs.renameSync(tmp, this.sqlitePath);
    } else {
      const tmp = this.jsonFallbackPath + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(this.fallback, null, 2), "utf8");
      fs.renameSync(tmp, this.jsonFallbackPath);
    }
  }

  _loadFallback() {
    try {
      if (fs.existsSync(this.jsonFallbackPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.jsonFallbackPath, "utf8"));
        this.fallback = Object.assign(this.fallback, parsed);
      }
    } catch (_e) {}
  }

  _all(sql, params = []) {
    if (!this.db) return [];
    const stmt = this.db.prepare(sql);
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
  }

  _setMeta(k, v) {
    if (this.engine === "sqlite" && this.db) {
      this.db.run("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", [String(k), String(v == null ? "" : v)]);
    } else {
      this.fallback.meta[k] = String(v == null ? "" : v);
    }
  }

  getMetaMap() {
    const out = { rate_mode: "matrix_table", default_ts_factor: "3.40", society_name: "VRPD-19 Koovadu MPCS", last_catalog_sync: "" };
    if (this.engine === "sqlite" && this.db) {
      for (const r of this._all("SELECT k, v FROM meta")) out[r.k] = r.v;
    } else {
      Object.assign(out, this.fallback.meta || {});
    }
    return out;
  }

  saveCatalog({ members, rates, slabs, rateMode, tsFactor, societyName }) {
    const nowStr = new Date().toISOString().replace("T", " ").slice(0, 19);
    if (this.engine === "sqlite" && this.db) {
      this.db.run("BEGIN TRANSACTION");
      try {
        if (Array.isArray(members)) {
          this.db.run("DELETE FROM cached_members");
          const insM = this.db.prepare("INSERT OR REPLACE INTO cached_members (mem_code, name, mobile_no, animal_type, incentive_per_ltr, status, party_type) VALUES (?,?,?,?,?,?,?)");
          for (const m of members) {
            insM.run([
              String(m.mem_code || "").trim(),
              String(m.name || "").trim(),
              String(m.mobile_no || m.mobile_91 || "").trim(),
              String(m.animal_type || "Cow"),
              Number(m.incentive_per_ltr || 0),
              String(m.status || "Active"),
              String(m.party_type || "Producer")
            ]);
          }
          insM.free();
        }
        if (Array.isArray(rates)) {
          this.db.run("DELETE FROM cached_rates");
          const insR = this.db.prepare("INSERT OR REPLACE INTO cached_rates (animal, fat, snf, rate) VALUES (?,?,?,?)");
          for (const r of rates) {
            insR.run([String(r.animal || "Cow"), Number(r.fat || 0), Number(r.snf || 0), Number(r.rate || 0)]);
          }
          insR.free();
        }
        if (Array.isArray(slabs)) {
          this.db.run("DELETE FROM cached_slabs");
          const insS = this.db.prepare("INSERT INTO cached_slabs (animal, from_ts, to_ts, ts_rate) VALUES (?,?,?,?)");
          for (const s of slabs) {
            insS.run([String(s.animal || "Cow"), Number(s.from_ts || 0), Number(s.to_ts || 0), Number(s.ts_rate || 0)]);
          }
          insS.free();
        }
        if (rateMode) this._setMeta("rate_mode", rateMode);
        if (tsFactor != null) this._setMeta("default_ts_factor", String(tsFactor));
        if (societyName) this._setMeta("society_name", societyName);
        this._setMeta("last_catalog_sync", nowStr);
        this.db.run("COMMIT");
      } catch (e) {
        try { this.db.run("ROLLBACK"); } catch (_r) {}
        throw e;
      }
      this._persist();
    } else {
      if (Array.isArray(members)) this.fallback.members = members;
      if (Array.isArray(rates)) this.fallback.rates = rates;
      if (Array.isArray(slabs)) this.fallback.slabs = slabs;
      if (rateMode) this.fallback.meta.rate_mode = rateMode;
      if (tsFactor != null) this.fallback.meta.default_ts_factor = String(tsFactor);
      if (societyName) this.fallback.meta.society_name = societyName;
      this.fallback.meta.last_catalog_sync = nowStr;
      this._persist();
    }
    return this.getSummary();
  }

  getMembers() {
    if (this.engine === "sqlite" && this.db) {
      return this._all("SELECT * FROM cached_members WHERE status='Active' ORDER BY CAST(mem_code AS INTEGER), mem_code");
    }
    return (this.fallback.members || []).filter((m) => (m.status || "Active") === "Active");
  }

  lookupRate(animalType, fatVal, snfVal) {
    const ani = String(animalType || "Cow");
    const f = Math.round(Number(fatVal || 0) * 10) / 10;
    const s = Math.round(Number(snfVal || 0) * 10) / 10;
    const ts = Math.round((f + s) * 100) / 100;
    const meta = this.getMetaMap();
    const mode = String(meta.rate_mode || "matrix_table").toLowerCase();
    const tsFactor = Number(meta.default_ts_factor || 3.40);
    if (f <= 0 || s <= 0) return { rate: 0, source: "none" };

    const findMatrix = () => {
      if (this.engine === "sqlite" && this.db) {
        let r = this._all("SELECT rate FROM cached_rates WHERE LOWER(animal)=LOWER(?) AND ABS(fat-?)<0.05 AND ABS(snf-?)<0.05 LIMIT 1", [ani, f, s]);
        if (!r.length) r = this._all("SELECT rate FROM cached_rates WHERE ABS(fat-?)<0.05 AND ABS(snf-?)<0.05 LIMIT 1", [f, s]);
        return r.length ? Number(r[0].rate || 0) : 0;
      }
      const m = (this.fallback.rates || []).find((x) => x.animal.toLowerCase() === ani.toLowerCase() && Math.abs(x.fat - f) < 0.05 && Math.abs(x.snf - s) < 0.05)
        || (this.fallback.rates || []).find((x) => Math.abs(x.fat - f) < 0.05 && Math.abs(x.snf - s) < 0.05);
      return m ? Number(m.rate || 0) : 0;
    };

    const findSlab = () => {
      const list = this.engine === "sqlite" && this.db
        ? this._all("SELECT * FROM cached_slabs")
        : (this.fallback.slabs || []);
      const hit = list.find((x) => String(x.animal || "Cow").toLowerCase() === ani.toLowerCase() && ts >= Number(x.from_ts) && ts <= Number(x.to_ts))
        || list.find((x) => ts >= Number(x.from_ts) && ts <= Number(x.to_ts));
      if (!hit) return 0;
      const tr = Number(hit.ts_rate || 0);
      return Math.round((tr > 50 ? (ts * tr / 100.0) : (ts * tr)) * 100) / 100;
    };

    const formulaRate = () => Math.round((ts * (tsFactor > 50 ? tsFactor / 100.0 : tsFactor)) * 100) / 100;

    if (mode === "matrix_table") {
      const mr = findMatrix();
      return mr > 0 ? { rate: mr, source: "Matrix" } : { rate: formulaRate(), source: "TS Fallback" };
    }
    if (mode === "ts_slab") {
      const sr = findSlab();
      return sr > 0 ? { rate: sr, source: "TS Slab" } : { rate: formulaRate(), source: "TS Formula" };
    }
    if (mode === "ts_formula") return { rate: formulaRate(), source: "TS Formula" };
    const mr = findMatrix();
    if (mr > 0) return { rate: mr, source: "Matrix" };
    const sr = findSlab();
    if (sr > 0) return { rate: sr, source: "TS Slab" };
    return { rate: formulaRate(), source: "TS Formula" };
  }

  addOfflineEntry(entry) {
    const uuid = "off_" + Date.now() + "_" + crypto.randomBytes(3).toString("hex");
    const now = new Date();
    const dStr = entry.proc_date || now.toISOString().slice(0, 10);
    const tStr = entry.proc_time || now.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: true });
    const qty = Math.round(Number(entry.qty_ltr || 0) * 1000) / 1000;
    const fat = Math.round(Number(entry.fat || 0) * 100) / 100;
    const snf = Math.round(Number(entry.snf || 0) * 100) / 100;
    const rate = Math.round(Number(entry.rate_per_ltr || 0) * 100) / 100;
    const incRate = Math.round(Number(entry.incentive_per_ltr || 0) * 100) / 100;
    const milkAmt = Math.round(qty * rate * 100) / 100;
    const incAmt = Math.round(qty * incRate * 100) / 100;
    const gross = Math.round((milkAmt + incAmt) * 100) / 100;

    const row = {
      uuid,
      proc_date: dStr,
      proc_time: tStr,
      shift: String(entry.shift || (now.getHours() < 12 ? "AM" : "PM")).toUpperCase(),
      mem_code: String(entry.mem_code || "").trim(),
      member_name: String(entry.member_name || "").trim(),
      animal_type: String(entry.animal_type || "Cow"),
      qty_ltr: qty,
      fat,
      snf,
      lr_val: Number(entry.lr_val || 0),
      water_pct: Number(entry.water_pct || 0),
      rate_per_ltr: rate,
      incentive_per_ltr: incRate,
      milk_amount: milkAmt,
      incentive_amount: incAmt,
      gross_amount: gross,
      w_status: String(entry.w_status || "Offline"),
      a_status: String(entry.a_status || "Offline"),
      synced: 0,
      sync_error: "",
      created_at: now.toISOString().replace("T", " ").slice(0, 19)
    };

    if (this.engine === "sqlite" && this.db) {
      this.db.run(
        `INSERT INTO offline_queue (uuid, proc_date, proc_time, shift, mem_code, member_name, animal_type,
         qty_ltr, fat, snf, lr_val, water_pct, rate_per_ltr, incentive_per_ltr, milk_amount, incentive_amount,
         gross_amount, w_status, a_status, synced, sync_error, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,'',?)`,
        [
          row.uuid, row.proc_date, row.proc_time, row.shift, row.mem_code, row.member_name, row.animal_type,
          row.qty_ltr, row.fat, row.snf, row.lr_val, row.water_pct, row.rate_per_ltr, row.incentive_per_ltr,
          row.milk_amount, row.incentive_amount, row.gross_amount, row.w_status, row.a_status, row.created_at
        ]
      );
      this._persist();
    } else {
      this.fallback.queue.unshift(row);
      this._persist();
    }
    return row;
  }

  getQueue(includeSynced = true) {
    if (this.engine === "sqlite" && this.db) {
      const sql = includeSynced
        ? "SELECT * FROM offline_queue ORDER BY synced ASC, created_at DESC LIMIT 200"
        : "SELECT * FROM offline_queue WHERE synced=0 ORDER BY created_at ASC LIMIT 200";
      return this._all(sql);
    }
    const q = this.fallback.queue || [];
    return includeSynced ? q.slice(0, 200) : q.filter((x) => !x.synced);
  }

  markSynced(uuids) {
    if (!Array.isArray(uuids) || !uuids.length) return;
    if (this.engine === "sqlite" && this.db) {
      for (const id of uuids) {
        this.db.run("UPDATE offline_queue SET synced=1, sync_error='' WHERE uuid=?", [String(id)]);
      }
      this._persist();
    } else {
      const set = new Set(uuids);
      for (const r of this.fallback.queue) {
        if (set.has(r.uuid)) { r.synced = 1; r.sync_error = ""; }
      }
      this._persist();
    }
  }

  deleteQueueEntry(uuid) {
    if (this.engine === "sqlite" && this.db) {
      this.db.run("DELETE FROM offline_queue WHERE uuid=?", [String(uuid)]);
      this._persist();
    } else {
      this.fallback.queue = (this.fallback.queue || []).filter((x) => x.uuid !== uuid);
      this._persist();
    }
  }

  clearSynced() {
    if (this.engine === "sqlite" && this.db) {
      this.db.run("DELETE FROM offline_queue WHERE synced=1");
      this._persist();
    } else {
      this.fallback.queue = (this.fallback.queue || []).filter((x) => !x.synced);
      this._persist();
    }
  }

  getSummary() {
    const meta = this.getMetaMap();
    let membersCount = 0, ratesCount = 0, pendingCount = 0, syncedCount = 0;
    if (this.engine === "sqlite" && this.db) {
      membersCount = Number((this._all("SELECT COUNT(*) AS c FROM cached_members WHERE status='Active'")[0] || {}).c || 0);
      ratesCount = Number((this._all("SELECT COUNT(*) AS c FROM cached_rates")[0] || {}).c || 0);
      pendingCount = Number((this._all("SELECT COUNT(*) AS c FROM offline_queue WHERE synced=0")[0] || {}).c || 0);
      syncedCount = Number((this._all("SELECT COUNT(*) AS c FROM offline_queue WHERE synced=1")[0] || {}).c || 0);
    } else {
      membersCount = (this.fallback.members || []).length;
      ratesCount = (this.fallback.rates || []).length;
      pendingCount = (this.fallback.queue || []).filter((x) => !x.synced).length;
      syncedCount = (this.fallback.queue || []).filter((x) => !!x.synced).length;
    }
    return {
      engine: this.engine,
      dbPath: this.engine === "sqlite" ? this.sqlitePath : this.jsonFallbackPath,
      membersCount,
      ratesCount,
      pendingCount,
      syncedCount,
      societyName: meta.society_name || "VRPD-19 Koovadu MPCS",
      rateMode: meta.rate_mode || "matrix_table",
      tsFactor: Number(meta.default_ts_factor || 3.40),
      lastCatalogSync: meta.last_catalog_sync || ""
    };
  }
}

module.exports = { OfflineStore };
