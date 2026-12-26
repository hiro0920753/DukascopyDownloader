const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { digest } = require("./history");
const { createCandleAccumulator } = require("../../candle");
const { hourMs } = require("../../inspector/marketCalendar");

const standardColumns = ["time", "bid", "ask", "open", "high", "low", "close", "tick_volume", "spread"];

function standardCsv(rows) {
  return standardColumns.join(",") + "\r\n" + rows.map(row => standardColumns.map(key => row[key]).join(",")).join("\r\n") +
    (rows.length ? "\r\n" : "");
}

function parseStandardCsv(text) {
  const lines = text.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  if (lines.shift() !== standardColumns.join(",")) throw new Error("既存CSVのヘッダーが一致しません。");
  let previous = -Infinity;
  return lines.filter(Boolean).map(line => {
    const values = line.split(",").map(value => value.trim() === "" ? NaN : Number(value));
    if (values.length !== standardColumns.length || values.some(value => !Number.isFinite(value)) ||
        !Number.isSafeInteger(values[0]) || values[0] <= previous) {
      throw new Error("既存CSVに不正な値・順序・重複があります。");
    }
    previous = values[0];
    return Object.fromEntries(standardColumns.map((key, i) => [key, values[i]]));
  });
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function safeOutputPath(store, relative) {
  if (path.isAbsolute(relative) || relative.split(/[\\/]/).some(part => !part || part === ".." || part === ".")) {
    throw new Error("不正な出力ファイル名です。");
  }
  let current = store.root;
  const parts = relative.split(/[\\/]/);
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    if (!fs.existsSync(current)) fs.mkdirSync(current);
    if (!inside(store.root, fs.realpathSync(current))) throw new Error("保存先の外部を参照するフォルダです。");
  }
  const target = path.join(current, parts.at(-1));
  if (!inside(store.root, target)) throw new Error("保存先の外部を参照するファイルです。");
  if (fs.existsSync(target) && !inside(store.root, fs.realpathSync(target))) throw new Error("保存先の外部を参照するファイルです。");
  return target;
}

function backupFile(store, target, relative) {
  const backup = safeOutputPath(store, path.join(".dukascopy", "backups", randomUUID(), relative));
  fs.copyFileSync(target, backup, fs.constants.COPYFILE_EXCL);
  return backup;
}

function atomicFile(store, target, bytes, expectedHash, dependencies = {}) {
  const temporary = target + ".partial-" + randomUUID();
  let fd;
  try {
    if (typeof fs.statfsSync === "function") {
      const stat = fs.statfsSync(path.dirname(target));
      if (stat.bavail * stat.bsize < bytes.length) throw new Error("保存先の空き容量が不足しています。");
    }
    fd = fs.openSync(temporary, "wx");
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (fs.statSync(temporary).size !== bytes.length || digest(fs.readFileSync(temporary)) !== expectedHash) {
      throw new Error("書き込み後のファイル整合性検証に失敗しました。");
    }
    (dependencies.rename || fs.renameSync)(temporary, target);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
  }
}

function covered(hours, start, end) {
  for (let time = Math.floor(start / hourMs) * hourMs; time < end; time += hourMs) {
    if (!hours.has(time)) return false;
  }
  return true;
}

function publishCandles(store, symbol, timeframe, minutes, period, candles, force = false, dependencies = {}) {
  const monthStart = Date.UTC(period.from.getUTCFullYear(), period.from.getUTCMonth(), 1);
  const monthEnd = Date.UTC(period.from.getUTCFullYear(), period.from.getUTCMonth() + 1, 1);
  const step = minutes * 60000;
  const name = new Date(monthStart).toISOString().slice(0, 7).replace("-", "_") + ".csv";
  const relative = [symbol, timeframe, name].join("/");
  const target = safeOutputPath(store, relative);
  const old = store.file(relative);
  const existing = fs.existsSync(target) ? fs.readFileSync(target) : null;
  const owned = Boolean(existing && old?.checksum && digest(existing) === old.checksum);
  const accumulator = createCandleAccumulator(minutes);
  const full = new Set();
  let cached = false;
  for (const batch of store.range(symbol, monthStart - step, monthEnd + step)) {
    accumulator.add(batch.ticks);
    cached = true;
    if (batch.to === batch.from + hourMs) full.add(batch.from);
  }
  const rebuilt = new Map((cached ? accumulator.finish() : candles)
    .filter(row => row.time * 1000 >= monthStart && row.time * 1000 < monthEnd).map(row => [row.time, row]));
  for (const candle of candles) {
    if (!rebuilt.has(candle.time) && candle.time * 1000 >= monthStart && candle.time * 1000 < monthEnd) {
      rebuilt.set(candle.time, candle);
    }
  }
  const knownCoverageRetained = old && JSON.parse(old.completed_intervals || "[]").length > 0 &&
    JSON.parse(old.completed_intervals || "[]").every(interval => covered(full, interval[0], interval[1]));
  let previous = [];
  if (existing) {
    try { previous = parseStandardCsv(existing.toString("utf8")); }
    catch (error) {
      if (!force && !knownCoverageRetained && !covered(full, monthStart, monthEnd)) {
        throw new Error("既存ファイルが不整合です。元ファイルを保持しました。 " + relative + " " + error.message);
      }
    }
  }
  const rows = new Map(previous.map(row => [row.time, row]));
  const oldCoverageRetained = owned && knownCoverageRetained;
  for (const row of previous) {
    if (covered(full, row.time * 1000, row.time * 1000 + step)) rows.delete(row.time);
  }
  for (const row of rebuilt.values()) {
    const time = row.time * 1000;
    if (!rows.has(row.time) || covered(full, time, time + step) || oldCoverageRetained ||
        (!cached && time >= +period.from && time + step <= +period.to)) {
      rows.set(row.time, row);
    }
  }
  const records = [...rows.values()].sort((a, b) => a.time - b.time);
  if (!records.length && !existing) return null;
  const bytes = Buffer.from(standardCsv(records));
  const checksum = digest(bytes);
  const intervals = store.intervals(symbol, monthStart, monthEnd);
  const entry = {
    file_path: relative, symbol, timeframe, data_type: "candles", output_format: "standard_csv",
    request_start: Math.min(old?.request_start ?? Infinity, +period.from),
    request_end: Math.max(old?.request_end ?? -Infinity, +period.to),
    actual_start: records.length ? records[0].time * 1000 : null,
    actual_end: records.length ? records.at(-1).time * 1000 : null,
    completed_intervals: intervals.completed, failed_intervals: intervals.failed,
    file_size: bytes.length, record_count: records.length, checksum,
    download_status: covered(full, +period.from, +period.to) ? "COMPLETE" : "PARTIAL",
    quality_status: "UNKNOWN"
  };
  if (!existing || digest(existing) !== checksum) {
    if (existing && (!owned || force)) backupFile(store, target, relative);
    store.recordFile({ ...entry, download_status: "PUBLISHING" });
    try { atomicFile(store, target, bytes, checksum, dependencies); }
    catch (error) {
      store.recordFile({ ...entry, download_status: "INCONSISTENT" });
      throw error;
    }
  }
  store.recordFile(entry);
  return { path: target, relative, count: records.length, entry };
}

module.exports = { standardColumns, standardCsv, parseStandardCsv, safeOutputPath, atomicFile, backupFile, publishCandles };
