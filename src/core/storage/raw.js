const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { createHash, randomUUID } = require("node:crypto");
const { safeOutputPath, backupFile } = require("./publish");
const { hourMs } = require("../../inspector/marketCalendar");
const rawHeader = "timestamp,bid,ask,bid_volume,ask_volume,spread";

function rawLine(tick) {
  const spread = typeof tick.bidPrice === "number" && typeof tick.askPrice === "number" ?
    tick.askPrice - tick.bidPrice : "";
  return [tick.timestamp, tick.bidPrice, tick.askPrice, tick.bidVolume, tick.askVolume, spread]
    .map(value => value == null ? "" : String(value)).join(",") + "\r\n";
}

function parseRawLine(line) {
  const values = line.split(",");
  if (values.length !== 6) throw new Error("生Tick CSVの列数が不正です。");
  const n = text => text.trim() === "" ? undefined : Number(text);
  return { timestamp: n(values[0]), bidPrice: n(values[1]), askPrice: n(values[2]),
    bidVolume: n(values[3]), askVolume: n(values[4]) };
}

async function* readRaw(file) {
  const reader = readline.createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  let header = true;
  try {
    for await (const line of reader) {
      if (header) {
        header = false;
        if (line.replace(/^\uFEFF/, "").trim() !== rawHeader) throw new Error("生Tick CSVのヘッダーが不正です。");
        continue;
      }
      if (line.trim()) yield parseRawLine(line);
    }
  } finally { reader.close(); }
}

function hashFile(file) {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return hash.digest("hex");
}

async function importLocalRaw(store, symbol, period, signal) {
  const existingIntervals = store.intervals(symbol, +period.from, +period.to).completed;
  if (existingIntervals.reduce((n, x) => n + x[1] - x[0], 0) === +period.to - +period.from) return;
  const month = new Date(period.from).toISOString().slice(0, 7).replace("-", "_");
  const relative = [symbol, "TICK", month + ".csv"].join("/");
  const file = safeOutputPath(store, relative);
  if (!fs.existsSync(file)) return;
  const manifest = store.file(relative);
  const verified = manifest && manifest.checksum === hashFile(file) ?
    JSON.parse(manifest.completed_intervals || "[]") : [];
  const verifiedHours = new Map();
  for (const [from, to, status] of verified) for (let time = from; time < to; time += hourMs) verifiedHours.set(time, status);
  function save(start, ticks) {
    if (verifiedHours.has(start)) {
      if (!store.readHour(symbol, start)) store.saveHour(symbol, {
        from: start, to: start + hourMs, ticks, source: file, category: ticks.length ? null : "provider_empty"
      });
      verifiedHours.delete(start);
    } else store.saveLocalHour(symbol, start, ticks, file);
  }
  let hour = null, ticks = [], previous = -Infinity;
  for await (const row of readRaw(file)) {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(row.timestamp) || row.timestamp < previous) {
      throw new Error("生Tick CSVの日時または順序が不正です：" + file);
    }
    previous = row.timestamp;
    const start = Math.floor(row.timestamp / hourMs) * hourMs;
    if (start !== hour) {
      if (hour !== null) save(hour, ticks);
      hour = start;
      ticks = [];
    }
    ticks.push(row);
  }
  if (hour !== null) save(hour, ticks);
  for (const [start, status] of verifiedHours) {
    if (status === "EMPTY" && !store.readHour(symbol, start)) store.saveHour(symbol, {
      from: start, to: start + hourMs, ticks: [], source: file, category: "provider_empty"
    });
  }
}

function publishRaw(store, symbol, period, force = false) {
  const begin = Date.UTC(period.from.getUTCFullYear(), period.from.getUTCMonth(), 1);
  const end = Date.UTC(period.from.getUTCFullYear(), period.from.getUTCMonth() + 1, 1);
  const relative = [symbol, "TICK", new Date(begin).toISOString().slice(0, 7).replace("-", "_") + ".csv"].join("/");
  const file = safeOutputPath(store, relative);
  const old = store.file(relative);
  const exists = fs.existsSync(file);
  const owned = Boolean(exists && old?.checksum && hashFile(file) === old.checksum);
  if (exists && !owned && !force) {
    throw new Error("既存の生Tickファイルは未検証または変更されています。元ファイルを保持しました：" + relative);
  }
  if (owned && !force) {
    for (const [from, to] of JSON.parse(old.completed_intervals || "[]")) {
      const intervals = store.intervals(symbol, from, to).completed;
      if (intervals.reduce((n, item) => n + item[1] - item[0], 0) !== to - from) {
        throw new Error("生Tickファイルの既存区間を復元できないため、元ファイルを保持しました：" + relative);
      }
    }
  }
  const temp = file + ".partial-" + randomUUID();
  const fd = fs.openSync(temp, "wx");
  let count = 0, first = Infinity, last = -Infinity;
  try {
    try {
      fs.writeFileSync(fd, rawHeader + "\r\n", "utf8");
      for (const batch of store.range(symbol, begin, end)) {
        let buffer = "";
        for (const tick of batch.ticks) {
          buffer += rawLine(tick);
          if (Number.isFinite(tick.timestamp)) { first = Math.min(first, tick.timestamp); last = Math.max(last, tick.timestamp); }
          count++;
          if (buffer.length > 65536) { fs.writeFileSync(fd, buffer, "utf8"); buffer = ""; }
        }
        if (buffer) fs.writeFileSync(fd, buffer, "utf8");
      }
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (!count && !exists) return null;
    const intervals = store.intervals(symbol, begin, end);
    const checksum = hashFile(temp);
    const info = { file_path: relative, symbol, timeframe: "TICK", data_type: "tick",
      output_format: "raw_tick_csv", request_start: Math.min(old?.request_start ?? Infinity, +period.from),
      request_end: Math.max(old?.request_end ?? -Infinity, +period.to),
      actual_start: Number.isFinite(first) ? first : null, actual_end: Number.isFinite(last) ? last : null,
      completed_intervals: intervals.completed, failed_intervals: intervals.failed,
      file_size: fs.statSync(temp).size, record_count: count, checksum,
      download_status: intervals.completed.reduce((n, item) => n + Math.max(0, Math.min(item[1], +period.to) - Math.max(item[0], +period.from)), 0)
        === +period.to - +period.from ? "COMPLETE" : "PARTIAL", quality_status: "UNKNOWN" };
    if (!owned || old.checksum !== checksum) {
      if (exists && (!owned || force)) backupFile(store, file, relative);
      store.recordFile({ ...info, download_status: "PUBLISHING" });
      try { fs.renameSync(temp, file); }
      catch (error) { store.recordFile({ ...info, download_status: "INCONSISTENT" }); throw error; }
    }
    store.recordFile(info);
    return { path: file, relative, count };
  } finally { if (fs.existsSync(temp)) fs.rmSync(temp, { force: true }); }
}

module.exports = { rawHeader, rawLine, parseRawLine, readRaw, importLocalRaw, publishRaw, hashFile };
