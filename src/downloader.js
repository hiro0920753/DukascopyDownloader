const fs =
  require("node:fs/promises");

const path =
  require("node:path");

const { hourMs } = require("./inspector/marketCalendar");
const { HistoryStore, checkpointedSource } = require("./core/storage/history");
const { publishCandles, parseStandardCsv } = require("./core/storage/publish");
const { publishRaw, importLocalRaw } = require("./core/storage/raw");
const { instrumentMetaData } = require("dukascopy-node");

/**
 * 複数通貨ペアについて、
 * Dukascopy Tickを月単位で取得し、
 * 任意時間足へ集約してCSV保存する。
 *
 * 保存構造:
 *
 * outputDirectory/
 * └─ EURUSD/
 *    └─ M1/
 *       ├─ 2025_01.csv
 *       └─ 2025_02.csv
 *
 * CSV列:
 *
 * time,bid,ask,open,high,low,close,tick_volume,spread
 *
 * bid / ask:
 *   各バー開始後に到着した最初のTick。
 *
 * OHLC:
 *   各バー内のBid価格。
 */
async function downloadAndSave(options, onProgress = () => {}, dependencies = {}) {
  validateOptions(options);
  const store = new HistoryStore(options.outputDirectory);
  let job;
  try {
    const settings = { ...options, outputDirectory: store.root };
    job = store.startJob(settings);
    const result = await runDownload(settings, onProgress, dependencies, store);
    if (settings.outputFormats?.length && result.status !== "Canceled") {
      const { convertFiles } = require("./core/converter/convert");
      const files = result.instrumentResults.flatMap(item => item.outputFiles);
      if (files.length) {
        try {
          result.conversion = await convertFiles({ ...settings, ...settings.conversionOptions, files,
            formats: settings.outputFormats, outputDirectory: store.root }, onProgress, dependencies.signal, store);
          if (result.conversion.errors.length && result.status === "Completed") result.status = "Completed with Warnings";
        } catch (error) {
          result.conversion = { files: [], errors: [{ error: getErrorMessage(error) }] };
          if (dependencies.signal?.aborted) result.status = "Canceled";
          else if (result.status === "Completed") result.status = "Completed with Warnings";
        }
      }
    }
    store.jobState(job, result.status === "Canceled" ? "INTERRUPTED" :
      result.status === "Failed" ? "FAILED" : "COMPLETE", result.stopReason || null);
    result.historyWarning = store.recovery;
    return result;
  } catch (error) {
    if (job) store.jobState(job, "FAILED", getErrorMessage(error));
    throw error;
  } finally { store.close(); }
}

async function runDownload(options, onProgress, dependencies, store) {
  const instruments = normalizeInstruments(options.instruments);
  const from = parseUtcDate(options.from);
  const to = addUtcDays(parseUtcDate(options.to), 1);
  if (from >= to) throw new Error("開始日は終了日以前にしてください。");
  const periods = createMonthlyPeriods(from, to);
  const frames = options.generateCandles === false ? [] :
    [...new Set(options.timeframes?.length ? options.timeframes : [options.timeframeMinutes])];
  const auditFrames = frames.length ? frames : [1];
  const frameLabel = minutes => frames.length ? createTimeframeName(minutes) : "TICK";
  const { createCandleAccumulator } = require("./candle");
  const { SymbolAudit } = require("./inspector/audit");
  const { AuditReport } = require("./inspector/report");
  const retries = Number.isSafeInteger(options.retries) ? Math.min(4,Math.max(0,options.retries)) : 2;
  const source = dependencies.fetchTickBatches || ((instrument,from,to,signal,fetcher,onWait,pause) =>
    require("./inspector/source").fetchTickBatches(instrument,from,to,signal,fetcher,onWait,pause,retries));
  const signal = dependencies.signal, pause = dependencies.pause;
  const results = [], audits = [], failedInstruments = [];
  let report, reportError, auditError, stopReason, canceled = false;
  const totalHours = instruments.length * (+to - +from) / hourMs;
  const startedAt = Date.now();
  let completedHours = 0, periodHours = 0, lastProgressAt = 0;
  let totalTickCount = 0, totalCandleCount = 0, totalFileCount = 0, reusedHours = 0, fetchedHours = 0;
  const progress = (stage, message) => {
    const now = Date.now(), done = Math.min(totalHours, completedHours + periodHours);
    const remainingMs = done > 0 && done < totalHours ? (now - startedAt) / done * (totalHours - done) : null;
    lastProgressAt = now;
    onProgress({ stage, message, percent: Math.min(99, done / totalHours * 100),
      completedHours: Math.floor(done), totalHours, reusedHours, fetchedHours,
      elapsedSeconds: Math.floor((now - startedAt) / 1000), ticksPerSecond: Math.round(totalTickCount / Math.max(1, (now - startedAt) / 1000)),
      estimatedCompletionAt: remainingMs === null ? null : now + remainingMs });
  };
  if (options.qualityCheck !== false) {
    try { report = new (dependencies.Report || AuditReport)(options); }
    catch (error) { reportError = getErrorMessage(error); }
  }
  const writeIssue = issue => {
    if (report && !reportError) {
      try { report.writeIssue(issue); } catch (error) { reportError = getErrorMessage(error); }
    }
  };
  for (const instrument of instruments) {
    if (signal?.aborted) { canceled = true; break; }
    if (stopReason) break;
    const symbol = instrument.toUpperCase();
    const outputDirectory = path.join(options.outputDirectory, symbol, frameLabel(auditFrames[0]));
    const result = { instrument, symbol, outputDirectory, tickCount: 0, candleCount: 0, rawTickCount: 0,
      fileCount: 0, outputFiles: [], skippedPeriods: [], failedPeriods: [] };
    const auditMap = new Map();
    if (options.qualityCheck !== false) for (const minutes of auditFrames) {
      auditMap.set(minutes, new SymbolAudit({ symbol, timeframe: frameLabel(minutes), from, to, timeframeMinutes: minutes }, writeIssue));
    }
    function auditAll(method, ...args) {
      for (const [minutes, audit] of auditMap) {
        try { audit[method](...args); } catch (error) { auditError = getErrorMessage(error); auditMap.delete(minutes); }
      }
    }
    function addFile(published) {
      if (published && !result.outputFiles.includes(published.path)) {
        result.outputFiles.push(published.path); result.fileCount++; totalFileCount++;
      }
    }
    for (const period of periods) {
      if (stopReason) break;
      periodHours = 0;
      const durationHours = (+period.to - +period.from) / hourMs;
      const label = createPeriodLabel(period.from);
      const accumulators = new Map(auditFrames.map(minutes => [minutes, createCandleAccumulator(minutes)]));
      try {
        signal?.throwIfAborted();
        if (options.localOnly || (options.saveRawTicks && !options.force)) await importLocalRaw(store, symbol, period, signal);
        progress("Downloading", symbol + " " + label);
        let lastDay = "";
        try {
          for await (const batch of checkpointedSource(store, source, instrument, period.from, period.to, signal,
            message => progress("Downloading", message), pause, options.force === true, options.localOnly === true)) {
            if (batch.cached && !batch.missing) reusedHours++;
            else if (!batch.cached) fetchedHours++;
            signal?.throwIfAborted();
            const day = new Date(batch.from).toISOString().slice(0, 10);
            if (day !== lastDay) {
              progress("Downloading", symbol + " " + day);
              if (auditMap.size) progress("Validating Ticks", symbol + " " + day);
              lastDay = day;
            }
            auditAll("recordBatch", batch);
            if (["communication_error", "download_failed", "decode_failed", "local_missing"].includes(batch.category)) {
              result.failedPeriods.push({ period: new Date(batch.from).toISOString(), error: batch.category + ": " + (batch.detail || "") });
            }
            const ticks = batch.category === "decode_failed" ? [] :
              batch.ticks.filter(tick => tick.timestamp >= +period.from && tick.timestamp < +period.to);
            result.tickCount += ticks.length; totalTickCount += ticks.length;
            for (const accumulator of accumulators.values()) accumulator.add(ticks);
            periodHours = Math.max(periodHours, Math.min(durationHours, (+batch.to - +period.from) / hourMs));
            if (Date.now() - lastProgressAt >= 500) progress();
          }
        } catch (error) {
          if (error.code !== "SOURCE_BLOCKED") throw error;
          stopReason = getErrorMessage(error);
          result.failedPeriods.push({ period: label, error: stopReason });
        }
        signal?.throwIfAborted();
        progress("Aggregating", symbol + " " + label);
        let publishedAny = false;
        for (const [minutes, accumulator] of accumulators) {
          const candles = accumulator.finish();
          const label = frameLabel(minutes);
          const ordinary = 1440 % minutes === 0;
          if (frames.includes(minutes)) {
            const published = publishCandles(store, symbol, label, minutes, period, candles, options.force === true, dependencies.storage);
            if (published) { addFile(published); publishedAny = true; }
            if (ordinary) { result.candleCount += candles.length; totalCandleCount += candles.length; }
          }
          if (ordinary || !frames.includes(minutes)) {
            const output = path.join(options.outputDirectory, symbol, label, createMonthlyFileName(period.from));
            auditMap.get(minutes)?.recordCandles(candles, output);
          }
        }
        if (options.saveRawTicks) {
          const published = publishRaw(store, symbol, period, options.force === true);
          if (published) { addFile(published); result.rawTickCount += published.count; publishedAny = true; }
        }
        if (!publishedAny) result.skippedPeriods.push(label);
      } catch (error) {
        if (signal?.aborted) { canceled = true; break; }
        const message = getErrorMessage(error);
        if (error.code === "ENOSPC" || error.errcode === 13 || /空き容量が不足/.test(message)) stopReason = "保存先の空き容量が不足しています。";
        result.failedPeriods.push({ period: label, error: message });
        auditAll("issue", +period.from, "ERROR", "download_failed", message, outputDirectory);
        for (const audit of auditMap.values()) audit.downloadErrors++;
      } finally {
        completedHours += canceled || stopReason ? periodHours : durationHours;
        periodHours = 0;
        progress();
      }
    }
    // Non-divisors of a UTC day may start in a previous calendar month.
    // Rebuild those boundary bars only after all requested hours are available.
    if (!canceled) for (const minutes of frames.filter(value => 1440 % value !== 0)) {
      const step = minutes * 60000, gridStart = Math.floor(+from / step) * step;
      for (const period of createMonthlyPeriods(new Date(gridStart), to)) {
        try {
          const published = publishCandles(store, symbol, frameLabel(minutes), minutes, period, [], options.force === true, dependencies.storage);
          if (!published) continue;
          addFile(published);
          const candles = parseStandardCsv(await fs.readFile(published.path, "utf8"))
            .filter(row => row.time * 1000 >= gridStart && row.time * 1000 < +to);
          result.candleCount += candles.length; totalCandleCount += candles.length;
          auditMap.get(minutes)?.recordCandles(candles, published.path);
        } catch (error) { result.failedPeriods.push({ period: createPeriodLabel(period.from), error: getErrorMessage(error) }); }
      }
    }
    const intervals = store.intervals(symbol, +from, +to).completed;
    const completeHours = intervals.reduce((count, interval) => count + (interval[1] - interval[0]) / hourMs, 0);
    if (result.fileCount || (!result.failedPeriods.length && completeHours === (+to - +from) / hourMs)) results.push(result);
    else failedInstruments.push({ instrument, symbol, error: "保存できるデータがありませんでした。" });
    if (!canceled) for (const [minutes, audit] of auditMap) {
      try {
        progress("Validating Candles", symbol + " ・ " + frameLabel(minutes));
        const summary = await audit.finish(signal);
        audits.push(summary);
        for (const file of result.outputFiles) {
          const relative = path.relative(store.root, file).split(path.sep).join("/");
          const entry = store.file(relative);
          if (entry?.timeframe !== frameLabel(minutes)) continue;
          const entirelyAudited = entry.download_status === "COMPLETE" && entry.actual_start >= +from && entry.actual_end < +to;
          store.setQuality(relative, entirelyAudited ? summary.status : "UNKNOWN");
        }
      } catch (error) {
        if (signal?.aborted) canceled = true;
        else auditError = getErrorMessage(error);
      }
    }
    if (canceled || stopReason) break;
  }
  const failures = failedInstruments.length || results.some(result => result.failedPeriods.length);
  const downloadStatus = canceled ? "Canceled" : !results.length ? "Failed" : failures ? "Completed with Warnings" : "Completed";
  let reportResult;
  if (report) {
    try {
      if (!reportError) {
        progress("Generating Report", "Quality reports");
        reportResult = report.finish(audits, downloadStatus, canceled ? "canceled" : auditError || stopReason ? "failed" : "completed");
      } else report.close();
    } catch (error) { reportError = getErrorMessage(error); }
  }
  const status = downloadStatus === "Completed" && (reportError || auditError || audits.some(a => a.status !== "OK")) ?
    "Completed with Warnings" : downloadStatus;
  const qualityResults = instruments.flatMap(instrument => auditFrames.map(minutes => {
    const symbol = instrument.toUpperCase(), timeframe = frameLabel(minutes);
    const audit = audits.find(a => a.symbol === symbol && a.timeframe === timeframe);
    if (!audit) return { symbol, timeframe, start_date: options.from, end_date: options.to, status: "UNKNOWN" };
    const { days, issue_samples, ...summary } = audit;
    const sample = ["ERROR", "WARNING", "INFO"].flatMap(level => issue_samples.filter(issue => issue.severity === level).slice(0, 50));
    return { ...summary, issue_samples: sample };
  }));
  onProgress({ percent: canceled || stopReason ? completedHours / totalHours * 100 : 100, stage: status,
    message: stopReason || status, estimatedCompletionAt: null, completedHours: Math.floor(completedHours), totalHours,
    reusedHours, fetchedHours, elapsedSeconds: Math.floor((Date.now() - startedAt) / 1000) });
  return { outputDirectory: options.outputDirectory, requestedInstrumentCount: instruments.length,
    instrumentCount: results.length, totalTickCount, totalCandleCount, totalFileCount,
    totalRawTickCount: results.reduce((sum, result) => sum + result.rawTickCount, 0),
    instrumentResults: results, failedInstruments, status, downloadStatus, qualityResults, reusedHours, fetchedHours,
    reportPath: reportResult?.reportPath, reportDirectory: reportResult?.directory, reportError, auditError, stopReason };
}

/**
 * DukascopyからTickデータを取得する。
 */
async function downloadTicks({
  instrument,
  fromDate,
  toDate,
}) {
  try {
    const { fetchTickBatches } = require("./inspector/source");
    const result = [];
    for await (const batch of fetchTickBatches(instrument.toLowerCase(), fromDate, toDate)) {
      if (["communication_error", "download_failed", "decode_failed"].includes(batch.category)) {
        throw new Error(batch.detail || batch.category);
      }
      for (const tick of batch.ticks) {
        if (tick.timestamp >= +fromDate && tick.timestamp < +toDate) result.push(tick);
      }
    }

    return result;
  } catch (error) {
    throw new Error(
      `Dukascopyデータ取得に失敗しました: ` +
      getErrorMessage(error)
    );
  }
}

/**
 * 通貨ペア一覧を正規化する。
 *
 * ・前後空白を削除
 * ・小文字化
 * ・空文字除外
 * ・重複除外
 */
function normalizeInstruments(
  instruments
) {
  if (
    !Array.isArray(instruments)
  ) {
    return [];
  }

  return Array.from(
    new Set(
      instruments
        .filter(
          (instrument) =>
            typeof instrument ===
            "string"
        )
        .map(
          (instrument) =>
            instrument
              .trim()
              .toLowerCase()
        )
        .filter(Boolean)
    )
  );
}

/**
 * 開始日時～終了日時を月単位に分割する。
 *
 * 終了日時は排他的。
 *
 * 例:
 *
 * from = 2025-01-15
 * to   = 2025-03-11
 *
 * 出力:
 *
 * 2025-01-15 ～ 2025-02-01
 * 2025-02-01 ～ 2025-03-01
 * 2025-03-01 ～ 2025-03-11
 */
function createMonthlyPeriods(
  fromDate,
  toDateExclusive
) {
  const periods = [];

  let current =
    new Date(
      fromDate.getTime()
    );

  while (
    current <
    toDateExclusive
  ) {
    const nextMonth =
      getNextUtcMonthStart(
        current
      );

    const periodEnd =
      nextMonth <
      toDateExclusive
        ? nextMonth
        : new Date(
            toDateExclusive.getTime()
          );

    periods.push({
      from:
        new Date(
          current.getTime()
        ),

      to:
        new Date(
          periodEnd.getTime()
        ),
    });

    current =
      periodEnd;
  }

  return periods;
}

/**
 * 次月1日00:00 UTCを返す。
 */
function getNextUtcMonthStart(
  date
) {
  return new Date(
    Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      1,
      0,
      0,
      0,
      0
    )
  );
}

/**
 * YYYY-MM-DDをUTC Dateへ変換する。
 */
function parseUtcDate(
  dateString
) {
  if (
    typeof dateString !==
      "string" ||
    !/^\d{4}-\d{2}-\d{2}$/
      .test(dateString)
  ) {
    throw new Error(
      `日付形式が不正です: ${dateString}`
    );
  }

  const date =
    new Date(
      `${dateString}T00:00:00.000Z`
    );

  if (
    Number.isNaN(
      date.getTime()
    ) ||
    formatUtcDate(date) !==
      dateString
  ) {
    throw new Error(
      `存在しない日付です: ${dateString}`
    );
  }

  return date;
}

/**
 * UTC基準で日数を加算する。
 */
function addUtcDays(
  date,
  days
) {
  const result =
    new Date(
      date.getTime()
    );

  result.setUTCDate(
    result.getUTCDate() +
    days
  );

  return result;
}

/**
 * DateをYYYY-MM-DDへ変換する。
 */
function formatUtcDate(date) {
  const year =
    date.getUTCFullYear();

  const month =
    String(
      date.getUTCMonth() + 1
    ).padStart(2, "0");

  const day =
    String(
      date.getUTCDate()
    ).padStart(2, "0");

  return (
    `${year}-${month}-${day}`
  );
}

/**
 * ログ表示用のYYYY-MM。
 */
function createPeriodLabel(
  date
) {
  const year =
    date.getUTCFullYear();

  const month =
    String(
      date.getUTCMonth() + 1
    ).padStart(2, "0");

  return (
    `${year}-${month}`
  );
}

/**
 * CSVファイル名をYYYY_MM.csvで作る。
 */
function createMonthlyFileName(
  date
) {
  const year =
    date.getUTCFullYear();

  const month =
    String(
      date.getUTCMonth() + 1
    ).padStart(2, "0");

  return (
    `${year}_${month}.csv`
  );
}

/**
 * 時間足フォルダ名を作る。
 *
 * 例:
 * 1   → M1
 * 5   → M5
 * 60  → H1
 * 240 → H4
 *
 * 標準外の時間足:
 * 7 → M7
 */
function createTimeframeName(
  timeframeMinutes
) {
  const standardNames =
    new Map([
      [1, "M1"],
      [5, "M5"],
      [10, "M10"],
      [15, "M15"],
      [30, "M30"],
      [60, "H1"],
      [240, "H4"],
      [1440, "D1"],
    ]);

  return (
    standardNames.get(
      timeframeMinutes
    ) ??
    `M${timeframeMinutes}`
  );
}

/**
 * ローソク足をCSV文字列へ変換する。
 */
function createCsv(candles) {
  const columns = [
    "time",
    "bid",
    "ask",
    "open",
    "high",
    "low",
    "close",
    "tick_volume",
    "spread",
  ];

  const lines = [
    columns.join(","),
  ];

  for (
    const candle
    of candles
  ) {
    const row =
      columns.map(
        (column) =>
          escapeCsvValue(
            candle[column]
          )
      );

    lines.push(
      row.join(",")
    );
  }

  return (
    `${lines.join("\r\n")}\r\n`
  );
}

/**
 * CSV値をエスケープする。
 */
function escapeCsvValue(
  value
) {
  if (
    value === null ||
    value === undefined
  ) {
    return "";
  }

  const text =
    String(value);

  const needsQuotes =
    text.includes(",") ||
    text.includes('"') ||
    text.includes("\n") ||
    text.includes("\r");

  if (!needsQuotes) {
    return text;
  }

  const escaped =
    text.replaceAll(
      '"',
      '""'
    );

  return `"${escaped}"`;
}

/**
 * GUIから渡された設定を検証する。
 */
function validateOptions(
  options
) {
  if (!options) {
    throw new Error(
      "ダウンロード条件がありません。"
    );
  }

  if (
    !Array.isArray(
      options.instruments
    ) ||
    options.instruments.length === 0
  ) {
    throw new Error(
      "通貨ペアを1つ以上選択してください。"
    );
  }

  for (
    const instrument
    of options.instruments
  ) {
    if (
      typeof instrument !== "string" ||
      !/^[a-z0-9_-]+$/i.test(instrument.trim()) ||
      !Object.hasOwn(instrumentMetaData, instrument.trim().toLowerCase())
    ) {
      throw new Error(
        "不正な通貨ペアが含まれています。"
      );
    }
  }

  if (
    typeof options.from !==
      "string" ||
    options.from === ""
  ) {
    throw new Error(
      "開始日を入力してください。"
    );
  }

  if (
    typeof options.to !==
      "string" ||
    options.to === ""
  ) {
    throw new Error(
      "終了日を入力してください。"
    );
  }

  if (
    !Number.isInteger(
      options.timeframeMinutes
    ) ||
    options.timeframeMinutes <= 0
  ) {
    throw new Error(
      "時間足は1以上の整数で指定してください。"
    );
  }

  if (options.timeframes !== undefined && (!Array.isArray(options.timeframes) ||
      options.timeframes.some(value => !Number.isSafeInteger(value) || value <= 0 || value > 525600))) {
    throw new Error("追加時間足が不正です。");
  }
  if (options.generateCandles === false && options.saveRawTicks !== true) throw new Error("出力形式を選択してください。");

  if (
    typeof options.outputDirectory !==
      "string" ||
    !path.isAbsolute(options.outputDirectory) ||
    options.outputDirectory.includes("\0")
  ) {
    throw new Error(
      "保存先を選択してください。"
    );
  }
}

/**
 * Errorまたは任意の値を文字列化する。
 */
function getErrorMessage(
  error
) {
  if (
    error instanceof Error
  ) {
    return error.message;
  }

  return String(error);
}

module.exports = {
  downloadAndSave,

  /*
   * テスト用に公開する。
   */
  downloadTicks,
  normalizeInstruments,
  createMonthlyPeriods,
  parseUtcDate,
  createCsv,
  createTimeframeName,
};
