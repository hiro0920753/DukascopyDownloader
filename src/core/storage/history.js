const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { gzipSync, gunzipSync } = require("node:zlib");
const { DatabaseSync } = require("node:sqlite");
const { version } = require("../../../package.json");
const { hourMs } = require("../../inspector/marketCalendar");

const schemaVersion = 1;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const now = () => new Date().toISOString();
const completed = new Set(["COMPLETE", "EMPTY"]);

function acquireLock(root) {
  const lock = path.join(root, "writer.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lock, "wx");
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, created_at: now() }));
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      return () => fs.rmSync(lock, { force: true });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let pid;
      try { pid = JSON.parse(fs.readFileSync(lock, "utf8")).pid; } catch {}
      let stale = false;
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 0); } catch (probe) { stale = probe.code === "ESRCH"; }
      } else {
        stale = Date.now() - fs.statSync(lock).mtimeMs > 60000;
      }
      if (!stale) throw new Error("この保存先は別の処理で使用中です。");
      fs.renameSync(lock, lock + ".interrupted-" + randomUUID());
    }
  }
  throw new Error("保存先のロックを取得できません。");
}

function encodeTicks(ticks) {
  return gzipSync(JSON.stringify(ticks, (_key, value) =>
    typeof value === "number" && !Number.isFinite(value) ? { "$number": String(value) } : value));
}

function decodeTicks(payload) {
  return JSON.parse(gunzipSync(payload).toString("utf8"), (_key, value) =>
    value && typeof value === "object" && Object.hasOwn(value, "$number") ? Number(value.$number) : value);
}

function mergeIntervals(rows) {
  const intervals = [];
  for (const row of rows) {
    const last = intervals.at(-1);
    if (last && last[2] === row.status && last[1] === row.start) last[1] = row.end;
    else intervals.push([row.start, row.end, row.status]);
  }
  return intervals;
}

class HistoryStore {
  constructor(root, { readOnly = false } = {}) {
    if (!readOnly) fs.mkdirSync(root, { recursive: true });
    this.root = fs.realpathSync(root);
    this.privateDir = path.join(this.root, ".dukascopy");
    this.release = null;
    this.db = null;
    this.recovery = null;
    if (!readOnly) {
      fs.mkdirSync(this.privateDir, { recursive: true });
      if (path.relative(this.privateDir, fs.realpathSync(this.privateDir)) !== "") throw new Error("管理フォルダのリンクは使用できません。");
      this.release = acquireLock(this.privateDir);
    }
    if (fs.existsSync(this.privateDir) && path.relative(this.privateDir, fs.realpathSync(this.privateDir)) !== "") throw new Error("管理フォルダのリンクは使用できません。");
    const file = path.join(this.privateDir, "history.sqlite");
    try {
      if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw new Error("管理ファイルのリンクは使用できません。");
      this.db = new DatabaseSync(file, { readOnly });
      if (!readOnly) this.initialise();
    } catch (error) {
      this.db?.close();
      if (!readOnly && [11, 26].includes(error.errcode)) {
        const suffix = ".corrupt-" + randomUUID();
        try {
          for (const extension of ["", "-wal", "-shm"]) {
            if (fs.existsSync(file + extension)) fs.renameSync(file + extension, file + extension + suffix);
          }
          this.recovery = "破損した履歴を保存して再構築しました。";
          this.db = new DatabaseSync(file);
          this.initialise();
          return;
        } catch (recoveryError) { error = recoveryError; }
      }
      this.release?.();
      throw error;
    }
  }

  initialise() {
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS hours(
        symbol TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, status TEXT NOT NULL,
        source TEXT, detail TEXT, payload BLOB, checksum TEXT, record_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT, last_updated TEXT NOT NULL, PRIMARY KEY(symbol,start)
      );
      CREATE TABLE IF NOT EXISTS files(
        file_path TEXT PRIMARY KEY, symbol TEXT NOT NULL, timeframe TEXT NOT NULL, data_type TEXT NOT NULL,
        output_format TEXT NOT NULL, request_start INTEGER, request_end INTEGER, actual_start INTEGER,
        actual_end INTEGER, completed_intervals TEXT, failed_intervals TEXT, file_size INTEGER,
        record_count INTEGER, checksum TEXT, download_status TEXT NOT NULL, quality_status TEXT NOT NULL,
        last_updated TEXT NOT NULL, application_version TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs(
        id TEXT PRIMARY KEY, options TEXT NOT NULL, download_status TEXT NOT NULL,
        started_at TEXT NOT NULL, last_updated TEXT NOT NULL, error TEXT, application_version TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS hours_state ON hours(symbol,status,start);
      CREATE INDEX IF NOT EXISTS files_dataset ON files(symbol,timeframe,data_type,output_format);
    `);
    const value = this.db.prepare("SELECT value FROM metadata WHERE key='schema_version'").get();
    if (value && Number(value.value) !== schemaVersion) throw new Error("対応していない取得履歴のバージョンです。");
    this.db.prepare("INSERT OR IGNORE INTO metadata VALUES('schema_version',?)").run(String(schemaVersion));
    this.db.prepare("UPDATE jobs SET download_status='INTERRUPTED', last_updated=? WHERE download_status='IN_PROGRESS'").run(now());
    this.db.prepare("UPDATE files SET download_status='INCONSISTENT' WHERE download_status='PUBLISHING'").run();
  }

  startJob(options) {
    const id = randomUUID();
    this.db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?,?,?)")
      .run(id, JSON.stringify(options), "IN_PROGRESS", now(), now(), null, version);
    return id;
  }

  jobState(id, status, error = null) {
    this.db.prepare("UPDATE jobs SET download_status=?,last_updated=?,error=? WHERE id=?").run(status, now(), error, id);
  }

  hour(symbol, start) {
    return this.db.prepare("SELECT * FROM hours WHERE symbol=? AND start=?").get(symbol, start);
  }

  readHour(symbol, start, allowPartial = false) {
    const row = this.hour(symbol, start);
    if (!row || !(completed.has(row.status) || allowPartial && ["PARTIAL", "LOCAL"].includes(row.status))) return null;
    try {
      if (row.end <= row.start || row.end > row.start + hourMs ||
          completed.has(row.status) && row.end !== row.start + hourMs) throw new Error("取得区間が不正です。");
      const payload = Buffer.from(row.payload);
      if (digest(payload) !== row.checksum) throw new Error("チェックポイントのハッシュが不一致です。");
      const ticks = decodeTicks(payload);
      if (!Array.isArray(ticks) || ticks.length !== row.record_count) throw new Error("チェックポイントの件数が不一致です。");
      return { from: row.start, to: row.end, ticks, category: row.status === "EMPTY" ? "provider_empty" : null,
        source: row.source, detail: row.detail, cached: true };
    } catch (error) {
      this.db.prepare("UPDATE hours SET status='INCONSISTENT',last_error=?,last_updated=? WHERE symbol=? AND start=?")
        .run(error.message, now(), symbol, start);
      return null;
    }
  }

  saveHour(symbol, batch) {
    const start = Math.floor(batch.from / hourMs) * hourMs;
    if (batch.from !== start || batch.to > start + hourMs || batch.to <= start) return;
    const success = !batch.category || batch.category === "provider_empty";
    let status = success ? (batch.to < start + hourMs || batch.to > Date.now() ? "PARTIAL" :
      batch.category ? "EMPTY" : "COMPLETE") : "FAILED";
    const previous = this.hour(symbol, start);
    if (!success && previous && completed.has(previous.status)) {
      this.db.prepare("UPDATE hours SET last_error=?,last_updated=? WHERE symbol=? AND start=?")
        .run(batch.detail || batch.category, now(), symbol, start);
      return;
    }
    const payload = success ? encodeTicks(batch.ticks) : null;
    this.db.prepare(`INSERT INTO hours(symbol,start,end,status,source,detail,payload,checksum,record_count,last_error,last_updated)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(symbol,start) DO UPDATE SET
      end=excluded.end,status=excluded.status,source=excluded.source,detail=excluded.detail,payload=excluded.payload,
      checksum=excluded.checksum,record_count=excluded.record_count,last_error=excluded.last_error,last_updated=excluded.last_updated`)
      .run(symbol, start, batch.to, status, batch.source || null, batch.detail || null, payload,
        payload ? digest(payload) : null, success ? batch.ticks.length : 0, success ? null : batch.detail || batch.category, now());
  }

  saveLocalHour(symbol, start, ticks, source) {
    const previous = this.hour(symbol, start);
    if (previous && ["COMPLETE", "EMPTY", "PARTIAL"].includes(previous.status)) return;
    const payload = encodeTicks(ticks);
    this.db.prepare(`INSERT OR REPLACE INTO hours VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(symbol, start, start + hourMs, "LOCAL", source, "未検証のローカルTick", payload, digest(payload),
        ticks.length, null, now());
  }

  *range(symbol, from, to) {
    const rows = this.db.prepare("SELECT start FROM hours WHERE symbol=? AND start>=? AND start<? ORDER BY start")
      .all(symbol, Math.floor(from / hourMs) * hourMs, to);
    for (const row of rows) {
      const batch = this.readHour(symbol, row.start, true);
      if (batch) yield batch;
    }
  }

  intervals(symbol, from, to) {
    const rows = this.db.prepare("SELECT start,end,status FROM hours WHERE symbol=? AND start>=? AND start<? ORDER BY start")
      .all(symbol, from, to);
    return {
      completed: mergeIntervals(rows.filter(row => completed.has(row.status))),
      failed: mergeIntervals(rows.filter(row => !completed.has(row.status)))
    };
  }

  file(relative) {
    return this.db.prepare("SELECT * FROM files WHERE file_path=?").get(relative);
  }

  recordFile(data) {
    this.db.prepare(`INSERT OR REPLACE INTO files VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      data.file_path, data.symbol, data.timeframe, data.data_type || "candles", data.output_format || "standard_csv",
      data.request_start ?? null, data.request_end ?? null, data.actual_start ?? null, data.actual_end ?? null,
      JSON.stringify(data.completed_intervals || []), JSON.stringify(data.failed_intervals || []),
      data.file_size ?? null, data.record_count ?? null, data.checksum ?? null,
      data.download_status, data.quality_status || "UNKNOWN", now(), version);
  }

  setQuality(relative, quality) {
    this.db.prepare("UPDATE files SET quality_status=?, last_updated=? WHERE file_path=?").run(quality, now(), relative);
  }

  listFiles() {
    return this.db.prepare("SELECT * FROM files ORDER BY symbol,timeframe,file_path").all()
      .map(row => ({ ...row, schema_version: schemaVersion,
        completed_intervals: JSON.parse(row.completed_intervals || "[]"),
        failed_intervals: JSON.parse(row.failed_intervals || "[]") }));
  }

  close() {
    try { this.db?.close(); } finally { this.release?.(); this.release = null; }
  }
}

// Read verified hours, download only the contiguous gaps, then checkpoint before
// handing data back to the aggregation pipeline.
async function* checkpointedSource(store, source, instrument, from, to, signal, onWait, pause, force, localOnly) {
  const symbol = instrument.toUpperCase();
  let cursor = +from;
  while (cursor < +to) {
    signal?.throwIfAborted();
    await pause?.wait(signal);
    const hit = !force && store.readHour(symbol, cursor, localOnly);
    if (hit && hit.to <= +to) {
      yield { ...hit, filterFrom: +from, filterTo: +to };
      cursor = localOnly ? Math.min(+to, cursor + hourMs) : hit.to;
      continue;
    }
    if (localOnly) {
      const finish = Math.min(+to, cursor + hourMs);
      yield { from: cursor, to: finish, ticks: [], category: "local_missing", source: "ローカルTick",
        detail: "保存済みTickがありません。", filterFrom: +from, filterTo: +to, cached: true, missing: true };
      cursor = finish;
      continue;
    }
    let finish = Math.min(+to, cursor + hourMs);
    while (finish < +to && (force || !completed.has(store.hour(symbol, finish)?.status))) {
      finish = Math.min(+to, finish + hourMs);
    }
    const iterator = source(instrument, new Date(cursor), new Date(finish), signal, undefined, onWait, pause)[Symbol.asyncIterator]();
    try {
      while (true) {
        await pause?.wait(signal);
        const next = await iterator.next();
        if (next.done) break;
        store.saveHour(symbol, next.value);
        yield { ...next.value, filterFrom: +from, filterTo: +to };
      }
    } finally { await iterator.return?.(); }
    cursor = finish;
  }
}

module.exports = { HistoryStore, checkpointedSource, schemaVersion, digest, mergeIntervals };
