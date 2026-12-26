const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { randomUUID } = require("node:crypto");
const { HistoryStore } = require("../storage/history");
const { rawHeader, rawLine, readRaw, hashFile } = require("../storage/raw");
const { standardColumns, parseStandardCsv, safeOutputPath, backupFile } = require("../storage/publish");
const { timezone } = require("./timezone");
const { createCandleAccumulator } = require("../../candle");

const formats = new Set(["standard_csv", "raw_tick_csv", "ohlcv_csv", "mt4_csv", "mt5_bar_csv", "mt5_tick_csv", "parquet"]);
const tickFormats = new Set(["raw_tick_csv", "mt5_tick_csv"]);
const numberKeys = standardColumns.slice(1);
const safeName = name => String(name).replace(/[^A-Za-z0-9_-]/g, "_") || "UNKNOWN";
const frame = minutes => ({ 60:"H1", 240:"H4", 1440:"D1" }[minutes] || "M" + minutes);

function frameMinutes(value) {
  const match = /^(M|H|D)(\d+)$/i.exec(value || "");
  return match ? Number(match[2]) * ({ M:1, H:60, D:1440 })[match[1].toUpperCase()] : null;
}

async function sourceInfo(file, settings = {}) {
  const parquet = path.extname(file).toLowerCase() === ".parquet";
  let raw, header;
  if (parquet) {
    const { ParquetReader } = require("@dsnp/parquetjs");
    const reader = await ParquetReader.openFile(file);
    try { raw = Object.hasOwn(reader.getSchema().schema, "timestamp"); header = raw ? rawHeader : standardColumns.join(","); }
    finally { await reader.close(); }
  } else {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(4096);
    try { header = buf.subarray(0, fs.readSync(fd, buf)).toString("utf8").replace(/^\uFEFF/, "").split(/\r?\n/)[0].trim(); }
    finally { fs.closeSync(fd); }
    raw = header === rawHeader;
    if (!raw && header !== standardColumns.join(",")) throw new Error("対応していないCSVヘッダーです：" + path.basename(file));
  }
  const parts = path.resolve(file).split(path.sep);
  const converted = parts.lastIndexOf("converted");
  const parent = converted >= 0 ? parts[converted + 3] : path.basename(path.dirname(file));
  const symbol = safeName(settings.symbol || (converted >= 0 ? parts[converted + 2] : path.basename(path.dirname(path.dirname(file))))).toUpperCase();
  const minutes = raw ? null : frameMinutes(parent) || Number(settings.timeframeMinutes) || 1;
  return { file, raw, parquet, minutes, symbol };
}

async function* readRows(info) {
  if (info.parquet) {
    const { ParquetReader } = require("@dsnp/parquetjs");
    const reader = await ParquetReader.openFile(info.file);
    try {
      const cursor = reader.getCursor();
      for (let row; (row = await cursor.next());) {
        if (info.raw) yield {timestamp:Number(row.timestamp),bidPrice:row.bid,askPrice:row.ask,
          bidVolume:row.bid_volume,askVolume:row.ask_volume};
        else yield Object.fromEntries(standardColumns.map(key => [key, Number(row[key])]));
      }
    } finally { await reader.close(); }
    return;
  }
  if (info.raw) { yield* readRaw(info.file); return; }
  const reader = readline.createInterface({ input: fs.createReadStream(info.file, { encoding: "utf8" }), crlfDelay: Infinity });
  try {
    let first = true, previous = -Infinity;
    for await (const line of reader) {
      if (first) { first = false; continue; }
      if (!line.trim()) continue;
      const row = parseStandardCsv(standardColumns.join(",") + "\n" + line)[0];
      if (row.time <= previous) throw new Error("ローソク足の順序または時刻が不正です。");
      previous = row.time;
      yield row;
    }
  } finally { reader.close(); }
}

async function* outputRows(infos, rawOutput, minutes, zone, localBasis, signal) {
  const inputRaw = infos[0].raw;
  if (!inputRaw && rawOutput) throw new Error("ローソク足から生Tickは復元できません。");
  if (!inputRaw && localBasis) throw new Error("集約基準の変更は生Tickが必要です。");
  if (!inputRaw || rawOutput) {
    let previous = -Infinity;
    for (const info of infos) for await (const row of readRows(info)) {
      signal?.throwIfAborted();
      const time = rawOutput ? row.timestamp : row.time * 1000;
      if (!Number.isSafeInteger(time)) throw new Error("日時が不正です。");
      if (!rawOutput && time <= previous) throw new Error("ローソク足の時刻が重複または逆転しています。");
      previous = time;
      yield row;
    }
    return;
  }
  let month = "", accumulator;
  const bucket = time => localBasis ? zone.bucketStart(time, minutes) : Math.floor(time / (minutes * 60000)) * minutes * 60000;
  for (const info of infos) for await (const row of readRows(info)) {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(row.timestamp)) throw new Error("日時が不正です。");
    const key = new Date(bucket(row.timestamp)).toISOString().slice(0, 7);
    if (key !== month) {
      if (key < month) throw new Error("月をまたぐTickの逆順があるため変換できません。");
      if (accumulator) yield* accumulator.finish();
      accumulator = createCandleAccumulator(minutes, bucket);
      month = key;
    }
    accumulator.add([row]);
  }
  if (accumulator) yield* accumulator.finish();
}

function pointSize(symbol, settings) {
  if (Number.isFinite(Number(settings.pointSize)) && Number(settings.pointSize) > 0) return Number(settings.pointSize);
  if (/^[A-Z]{6}$/.test(symbol) && require("../../inspector/marketCalendar").isFx(symbol)) return symbol.endsWith("JPY") ? 0.001 : 0.00001;
  throw new Error("銘柄のポイント値を指定してください：" + symbol);
}

function outputHeader(format, raw) {
  if (format === "standard_csv") return standardColumns.join(",");
  if (format === "raw_tick_csv") return rawHeader;
  if (format === "ohlcv_csv") return "datetime,open,high,low,close,tick_volume";
  if (format === "mt5_bar_csv") return "<DATE>,<TIME>,<OPEN>,<HIGH>,<LOW>,<CLOSE>,<TICKVOL>,<VOL>,<SPREAD>";
  if (format === "mt5_tick_csv") return "<DATE>,<TIME>,<BID>,<ASK>,<LAST>,<VOLUME>";
  return "";
}

function rowText(row, format, zone, settings, symbol) {
  if (format === "raw_tick_csv") return rawLine(row);
  if (format === "standard_csv") return standardColumns.map(key => row[key]).join(",") + "\r\n";
  const time = format === "mt5_tick_csv" ? row.timestamp : row.time * 1000;
  const part = zone.parts(time);
  let columns;
  if (format === "ohlcv_csv") columns = [part.iso, row.open, row.high, row.low, row.close, row.tick_volume];
  if (format === "mt4_csv") columns = [part.date, part.time.slice(0, 5), row.open, row.high, row.low, row.close, row.tick_volume];
  if (format === "mt5_bar_csv") {
    columns = [part.date, part.time.slice(0, 8), row.open, row.high, row.low, row.close,
      row.tick_volume, 0, Math.round((row.ask - row.bid) / pointSize(symbol, settings))];
  }
  if (format === "mt5_tick_csv") {
    if (!(row.bidPrice > 0 && row.askPrice >= row.bidPrice)) throw new Error("MT5用Tickに不正な価格があります。元データを保持しました。");
    columns = [part.date, part.time, row.bidPrice, row.askPrice, 0, 0];
  }
  return columns.join(",") + "\r\n";
}

function parquetRecord(row, raw) {
  if (raw) return { timestamp: row.timestamp, timestamp_utc: new Date(row.timestamp), bid: row.bidPrice, ask: row.askPrice,
    bid_volume: row.bidVolume, ask_volume: row.askVolume,
    spread: Number.isFinite(row.bidPrice) && Number.isFinite(row.askPrice) ? row.askPrice - row.bidPrice : undefined };
  return { ...row, timestamp_utc: new Date(row.time * 1000) };
}

function parquetSchema(raw) {
  const { ParquetSchema } = require("@dsnp/parquetjs");
  const double = { type: "DOUBLE", compression: "GZIP", optional: true };
  const int = { type: "INT64", compression: "GZIP" };
  const fields = raw ? {timestamp:int,bid:double,ask:double,bid_volume:double,ask_volume:double,spread:double} :
    { time:int, ...Object.fromEntries(numberKeys.map(key => [key, key === "tick_volume" ? int : double])) };
  return new ParquetSchema({ ...fields, timestamp_utc: {type:"TIMESTAMP_MILLIS",compression:"GZIP"} });
}

async function openOutput(store, relative, format, raw, zone, settings, symbol) {
  const target = safeOutputPath(store, relative), temporary = target + ".partial-" + randomUUID();
  let fd, writer, previous = -Infinity, count = 0, first = Infinity, last = -Infinity;
  if (format === "parquet") {
    const { ParquetWriter } = require("@dsnp/parquetjs");
    writer = await ParquetWriter.openFile(parquetSchema(raw), temporary, {useDataPageV2:false});
    writer.setRowGroupSize(4096);
  } else {
    fd = fs.openSync(temporary, "wx");
    const header = outputHeader(format, raw);
    if (header) fs.writeFileSync(fd, header + "\r\n", "utf8");
  }
  let closed = false;
  function removeTemp() { if (fs.existsSync(temporary)) fs.rmSync(temporary, {force:true}); }
  async function close() {
    if (closed) return;
    closed = true;
    if (writer) await writer.close();
    else { fs.fsyncSync(fd); fs.closeSync(fd); }
  }
  return {
    async append(row) {
      const time = raw ? row.timestamp : row.time * 1000;
      if (format === "mt5_tick_csv" && time < previous) throw new Error("MT5 Tick CSVでは日時の昇順が必要です。");
      previous = time;
      if (writer) await writer.appendRow(parquetRecord(row, raw));
      else fs.writeFileSync(fd, rowText(row, format, zone, settings, symbol), "utf8");
      count++; first = Math.min(first, time); last = Math.max(last, time);
    },
    async finish(timeframe) {
      try {
        await close();
        const checksum = hashFile(temporary), size = fs.statSync(temporary).size;
        if (fs.existsSync(target) && hashFile(target) !== checksum) backupFile(store, target, relative);
        fs.renameSync(temporary, target);
        store.recordFile({file_path:relative,symbol,timeframe,data_type:raw?"tick":"candles",output_format:format,
          actual_start:first,actual_end:last,request_start:first,request_end:last+1,file_size:size,record_count:count,
          checksum,download_status:"LOCAL",quality_status:"UNKNOWN"});
        return {path:target,format,record_count:count,file_size:size,symbol,timeframe,timezone:zone.name,
          aggregation_basis:settings.barBasis==="local"?zone.name:"UTC"};
      } finally { removeTemp(); }
    },
    async abort() { try { await close(); } finally { removeTemp(); } }
  };
}

async function convertFiles(options, progress = () => {}, signal, existingStore) {
  if (!Array.isArray(options.files) || !options.files.length) throw new Error("変換するファイルを選択してください。");
  const targets = [...new Set(options.formats || [])];
  if (!targets.length || targets.some(format => !formats.has(format))) throw new Error("出力形式を選択してください。");
  const zone = timezone(options.timezone || "UTC");
  const store = existingStore || new HistoryStore(options.outputDirectory);
  const converted = [], errors = [];
  const groups = new Map();
  try {
    for (const file of options.files) {
      signal?.throwIfAborted();
      try {
        const info = await sourceInfo(file, options);
        const key = [info.symbol, info.raw, info.minutes].join("|");
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(info);
      } catch (error) { errors.push({file,error:error.message}); }
    }
    for (const inputs of groups.values()) for (const format of targets) {
      signal?.throwIfAborted();
      const info = inputs[0];
      const raw = tickFormats.has(format) || format === "parquet" && info.raw;
      const minutes = info.raw ? (format === "mt5_bar_csv" ? 1 : Math.max(1, Number(options.timeframeMinutes) || 15)) : info.minutes;
      const hasRaw = groups.has([info.symbol,true,null].join("|"));
      if (raw && !info.raw && hasRaw) continue;
      if (!raw && !info.raw && options.barBasis === "local" && hasRaw && format !== "parquet") continue;
      if (!raw && format === "mt5_bar_csv" && minutes !== 1) {
        if (hasRaw || groups.has([info.symbol,false,1].join("|"))) continue;
        errors.push({file:info.file,format,error:"MT5バーにはM1または生Tickを使用してください。"}); continue;
      }
      if (info.raw && !raw && options.barBasis !== "local" &&
          groups.has([info.symbol,false,minutes].join("|"))) continue;
      let output, month = "";
      try {
        progress({stage:"Converting",message:info.symbol+" "+format});
        const label = raw ? "TICK" : frame(minutes);
        for await (const row of outputRows(inputs.sort((a,b)=>a.file.localeCompare(b.file)),raw,minutes,zone,options.barBasis==="local",signal)) {
          const time = raw ? row.timestamp : row.time*1000;
          const key = new Date(time).toISOString().slice(0,7).replace("-","_");
          if (key !== month) {
            if (key < month) throw new Error("月の順序が逆転しています。");
            if (output) converted.push(await output.finish(label));
            month = key;
            const relative = ["converted",safeName(format),info.symbol,label,
              safeName(zone.name)+(options.barBasis==="local"?"_basis":"_display"),key+(format==="parquet"?".parquet":".csv")].join("/");
            output = await openOutput(store,relative,format,raw,zone,options,info.symbol);
          }
          await output.append(row);
        }
        if (output) converted.push(await output.finish(label));
      } catch (error) {
        await output?.abort().catch(()=>{});
        if (signal?.aborted) throw error;
        errors.push({file:info.file,format,error:error.message});
      }
    }
    return {files:converted,errors,timezone:zone.name,aggregation_basis:options.barBasis==="local"?zone.name:"UTC"};
  } finally { if (!existingStore) store.close(); }
}

module.exports = { formats, sourceInfo, readRows, outputRows, rowText, convertFiles, frameMinutes };
