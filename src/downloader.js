const fs =
  require("node:fs/promises");

const path =
  require("node:path");

const {
  getHistoricalRates,
} = require("dukascopy-node");

const {
  aggregateTicks,
} = require("./candle");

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
async function downloadAndSave(
  options,
  onProgress = () => {}
) {
  validateOptions(options);

  const instruments =
    normalizeInstruments(
      options.instruments
    );

  if (instruments.length === 0) {
    throw new Error(
      "有効な通貨ペアがありません。"
    );
  }

  const fromDate =
    parseUtcDate(
      options.from
    );

  const toDateInclusive =
    parseUtcDate(
      options.to
    );

  if (
    fromDate >
    toDateInclusive
  ) {
    throw new Error(
      "開始日は終了日以前にしてください。"
    );
  }

  /*
   * GUIの終了日を含めるため、
   * 内部では翌日00:00 UTCを終了点とする。
   */
  const toDateExclusive =
    addUtcDays(
      toDateInclusive,
      1
    );

  const periods =
    createMonthlyPeriods(
      fromDate,
      toDateExclusive
    );

  const timeframeDirectoryName =
    createTimeframeName(
      options.timeframeMinutes
    );

  const totalJobs =
    instruments.length *
    periods.length;

  let completedJobs = 0;

  let totalTickCount = 0;
  let totalCandleCount = 0;
  let totalFileCount = 0;

  const instrumentResults = [];
  const failedInstruments = [];

  await fs.mkdir(
    options.outputDirectory,
    {
      recursive: true,
    }
  );

  /*
   * 通貨ペアごとに順次処理する。
   *
   * 並列処理にしない理由:
   * ・Dukascopyサーバーへの過剰アクセスを避ける
   * ・メモリ使用量を抑える
   * ・失敗箇所を追跡しやすくする
   */
  for (
    const instrument
    of instruments
  ) {
    const symbol =
      instrument.toUpperCase();

    const symbolDirectory =
      path.join(
        options.outputDirectory,
        symbol,
        timeframeDirectoryName
      );

    await fs.mkdir(
      symbolDirectory,
      {
        recursive: true,
      }
    );

    const instrumentResult = {
      instrument,
      symbol,

      outputDirectory:
        symbolDirectory,

      tickCount: 0,
      candleCount: 0,
      fileCount: 0,

      outputFiles: [],
      skippedPeriods: [],
      failedPeriods: [],
    };

    /*
     * 月ごとに順次取得する。
     */
    for (
      const period
      of periods
    ) {
      const periodLabel =
        createPeriodLabel(
          period.from
        );

      onProgress({
        percent:
          calculateProgress(
            completedJobs,
            totalJobs
          ),

        message:
          `[${symbol}] ` +
          `${periodLabel}を取得中 ` +
          `(${completedJobs + 1}/${totalJobs})`,
      });

      try {
        let ticks =
          await downloadTicks({
            instrument,

            fromDate:
              period.from,

            toDate:
              period.to,
          });

        if (
          !Array.isArray(ticks) ||
          ticks.length === 0
        ) {
          instrumentResult
            .skippedPeriods
            .push(periodLabel);

          completedJobs += 1;

          onProgress({
            percent:
              calculateProgress(
                completedJobs,
                totalJobs
              ),

            message:
              `[${symbol}] ` +
              `${periodLabel}: データなし`,
          });

          continue;
        }

        const tickCount =
          ticks.length;

        /*
         * TickからOHLCと、
         * 各バー開始後最初のBid/Askを生成する。
         */
        const candles =
          aggregateTicks(
            ticks,
            options.timeframeMinutes
          );

        /*
         * Tick配列への参照を外す。
         * 実際のメモリ解放はGCが行う。
         */
        ticks = null;

        if (
          candles.length === 0
        ) {
          instrumentResult
            .skippedPeriods
            .push(periodLabel);

          completedJobs += 1;

          onProgress({
            percent:
              calculateProgress(
                completedJobs,
                totalJobs
              ),

            message:
              `[${symbol}] ` +
              `${periodLabel}: ` +
              "ローソク足を生成できませんでした",
          });

          continue;
        }

        /*
         * CSV名はTradingSimとMT5 Downloaderへ
         * 合わせてYYYY_MM.csvとする。
         */
        const fileName =
          createMonthlyFileName(
            period.from
          );

        const outputPath =
          path.join(
            symbolDirectory,
            fileName
          );

        const csv =
          createCsv(candles);

        await fs.writeFile(
          outputPath,
          csv,
          "utf8"
        );

        instrumentResult.tickCount +=
          tickCount;

        instrumentResult.candleCount +=
          candles.length;

        instrumentResult.fileCount += 1;

        instrumentResult
          .outputFiles
          .push(outputPath);

        totalTickCount +=
          tickCount;

        totalCandleCount +=
          candles.length;

        totalFileCount += 1;

        completedJobs += 1;

        onProgress({
          percent:
            calculateProgress(
              completedJobs,
              totalJobs
            ),

          message:
            `[${symbol}] ` +
            `${periodLabel}: ` +
            `${tickCount.toLocaleString()} Tick → ` +
            `${candles.length.toLocaleString()} 足保存`,
        });
      } catch (error) {
        const message =
          getErrorMessage(error);

        instrumentResult
          .failedPeriods
          .push({
            period:
              periodLabel,

            error:
              message,
          });

        completedJobs += 1;

        onProgress({
          percent:
            calculateProgress(
              completedJobs,
              totalJobs
            ),

          message:
            `[${symbol}] ` +
            `${periodLabel}の取得失敗: ` +
            message,
        });
      }
    }

    /*
     * 1ファイルも保存できなかった通貨ペアは
     * failedInstrumentsへ入れる。
     */
    if (
      instrumentResult.fileCount === 0
    ) {
      failedInstruments.push({
        instrument,
        symbol,

        error:
          "保存できるデータがありませんでした。",
      });
    } else {
      instrumentResults.push(
        instrumentResult
      );
    }
  }

  if (
    totalFileCount === 0
  ) {
    throw new Error(
      "すべての通貨ペアで保存できるデータがありませんでした。"
    );
  }

  onProgress({
    percent: 100,

    message:
      `${instruments.length}通貨ペアの処理が完了しました。`,
  });

  return {
    outputDirectory:
      options.outputDirectory,

    requestedInstrumentCount:
      instruments.length,

    instrumentCount:
      instrumentResults.length,

    totalTickCount,
    totalCandleCount,
    totalFileCount,

    instrumentResults,
    failedInstruments,
  };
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
    const result =
      await getHistoricalRates({
        instrument,

        dates: {
          from:
            fromDate,

          to:
            toDate,
        },

        timeframe:
          "tick",

        format:
          "json",
      });

    if (
      !Array.isArray(result)
    ) {
      throw new Error(
        "Dukascopyから想定外の形式が返されました。"
      );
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
 * 進捗率を計算する。
 */
function calculateProgress(
  completed,
  total
) {
  if (total <= 0) {
    return 0;
  }

  return Math.floor(
    (completed / total) *
    100
  );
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
      typeof instrument !==
        "string" ||
      instrument.trim() === ""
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

  if (
    typeof options.outputDirectory !==
      "string" ||
    options.outputDirectory
      .trim() === ""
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