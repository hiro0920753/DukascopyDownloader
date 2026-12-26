const form =
  document.getElementById("download-form");

const fromDateInput =
  document.getElementById("from-date");

const toDateInput =
  document.getElementById("to-date");

const timeframeSelect =
  document.getElementById("timeframe");

const outputDirectoryInput =
  document.getElementById("output-directory");

const selectDirectoryButton =
  document.getElementById(
    "select-directory-button"
  );

const downloadButton =
  document.getElementById(
    "download-button"
  );

const selectMajorButton =
  document.getElementById(
    "select-major-button"
  );

const selectAllButton =
  document.getElementById(
    "select-all-button"
  );

const clearAllButton =
  document.getElementById(
    "clear-all-button"
  );

const progressBar =
  document.getElementById(
    "progress-bar"
  );

const statusText =
  document.getElementById(
    "status-text"
  );

const logOutput =
  document.getElementById(
    "log-output"
  );

initializeDates();

/**
 * 保存先フォルダ選択
 */
selectDirectoryButton.addEventListener(
  "click",
  async () => {
    try {
      const directory =
        await window.electronAPI
          .selectOutputDirectory();

      if (!directory) {
        return;
      }

      outputDirectoryInput.value =
        directory;

      addLog(
        `保存先を選択しました: ${directory}`
      );
    } catch (error) {
      addLog(
        `保存先選択エラー: ${getErrorMessage(error)}`
      );
    }
  }
);

/**
 * 主要通貨だけを選択
 */
selectMajorButton.addEventListener(
  "click",
  () => {
    const checkboxes =
      getInstrumentCheckboxes();

    for (const checkbox of checkboxes) {
      checkbox.checked =
        checkbox.dataset.major === "true";
    }

    addLog(
      "主要通貨ペアを選択しました。"
    );
  }
);

/**
 * 全通貨ペアを選択
 */
selectAllButton.addEventListener(
  "click",
  () => {
    const checkboxes =
      getInstrumentCheckboxes();

    for (const checkbox of checkboxes) {
      checkbox.checked = true;
    }

    addLog(
      "すべての通貨ペアを選択しました。"
    );
  }
);

/**
 * 全選択を解除
 */
clearAllButton.addEventListener(
  "click",
  () => {
    const checkboxes =
      getInstrumentCheckboxes();

    for (const checkbox of checkboxes) {
      checkbox.checked = false;
    }

    addLog(
      "通貨ペアの選択を解除しました。"
    );
  }
);

/**
 * ダウンロード開始
 */
form.addEventListener(
  "submit",
  async (event) => {
    event.preventDefault();

    const options = {
      instruments:
        getSelectedInstruments(),

      from:
        fromDateInput.value,

      to:
        toDateInput.value,

      timeframeMinutes:
        Number(
          timeframeSelect.value
        ),

      outputDirectory:
        outputDirectoryInput.value,
    };

    const validationError =
      validateForm(options);

    if (validationError) {
      setStatus(validationError);
      addLog(validationError);
      return;
    }

    setDownloadingState(true);

    progressBar.value = 0;
    logOutput.textContent = "";

    addLog(
      "ダウンロードを開始します。"
    );

    addLog(
      `通貨ペア数: ${options.instruments.length}`
    );

    addLog(
      `通貨ペア: ${options.instruments
        .map((value) => value.toUpperCase())
        .join(", ")}`
    );

    addLog(
      `期間: ${options.from} ～ ${options.to}`
    );

    addLog(
      `時間足: ${options.timeframeMinutes}分`
    );

    try {
      const response =
        await window.electronAPI
          .downloadData(options);

      if (!response.success) {
        throw new Error(
          response.error
        );
      }

      const result =
        response.result;

      progressBar.value = 100;
      setStatus("完了");

      addLog(
        "全ダウンロードが完了しました。"
      );

      addLog(
        `処理通貨ペア数: ${result.instrumentCount}`
      );

      addLog(
        `合計Tick数: ${result.totalTickCount.toLocaleString()}`
      );

      addLog(
        `合計ローソク足数: ${result.totalCandleCount.toLocaleString()}`
      );

      addLog(
        `保存ファイル数: ${result.totalFileCount}`
      );

      addLog(
        `保存先: ${result.outputDirectory}`
      );

      if (
        Array.isArray(result.instrumentResults)
      ) {
        addLog("");
        addLog("通貨ペア別結果:");

        for (
          const instrumentResult
          of result.instrumentResults
        ) {
          addLog(
            `${instrumentResult.symbol}: ` +
            `${instrumentResult.fileCount}ファイル, ` +
            `${instrumentResult.tickCount.toLocaleString()} Tick, ` +
            `${instrumentResult.candleCount.toLocaleString()} 足`
          );

          if (
            instrumentResult
              .skippedPeriods
              .length > 0
          ) {
            addLog(
              `${instrumentResult.symbol} スキップ: ` +
              instrumentResult
                .skippedPeriods
                .join(", ")
            );
          }
        }
      }

      if (
        Array.isArray(
          result.failedInstruments
        ) &&
        result.failedInstruments.length > 0
      ) {
        addLog("");
        addLog("取得失敗:");

        for (
          const failed
          of result.failedInstruments
        ) {
          addLog(
            `${failed.symbol}: ${failed.error}`
          );
        }
      }
    } catch (error) {
      const message =
        getErrorMessage(error);

      setStatus("エラー");

      addLog(
        `エラー: ${message}`
      );
    } finally {
      setDownloadingState(false);
    }
  }
);

/**
 * main.jsから送られる進捗通知
 */
window.electronAPI
  .onDownloadProgress(
    (progress) => {
      if (
        typeof progress.percent ===
        "number"
      ) {
        progressBar.value =
          Math.max(
            0,
            Math.min(
              100,
              progress.percent
            )
          );
      }

      if (progress.message) {
        setStatus(
          progress.message
        );

        addLog(
          progress.message
        );
      }
    }
  );

/**
 * 選択された通貨ペアを取得
 */
function getSelectedInstruments() {
  return getInstrumentCheckboxes()
    .filter(
      (checkbox) =>
        checkbox.checked
    )
    .map(
      (checkbox) =>
        checkbox.value
    );
}

/**
 * 通貨ペアcheckbox一覧
 */
function getInstrumentCheckboxes() {
  return Array.from(
    document.querySelectorAll(
      'input[name="instrument"]'
    )
  );
}

/**
 * 初期日付を昨日にする
 */
function initializeDates() {
  const today = new Date();

  const yesterday =
    new Date(today);

  yesterday.setDate(
    yesterday.getDate() - 1
  );

  const formatted =
    formatLocalDate(yesterday);

  fromDateInput.value =
    formatted;

  toDateInput.value =
    formatted;
}

/**
 * GUI入力値を検証
 */
function validateForm(options) {
  if (
    !Array.isArray(
      options.instruments
    ) ||
    options.instruments.length === 0
  ) {
    return (
      "通貨ペアを1つ以上選択してください。"
    );
  }

  if (!options.from) {
    return (
      "開始日を入力してください。"
    );
  }

  if (!options.to) {
    return (
      "終了日を入力してください。"
    );
  }

  if (
    options.from >
    options.to
  ) {
    return (
      "開始日は終了日以前にしてください。"
    );
  }

  if (
    !Number.isInteger(
      options.timeframeMinutes
    ) ||
    options.timeframeMinutes <= 0
  ) {
    return (
      "時間足が不正です。"
    );
  }

  if (
    !options.outputDirectory
  ) {
    return (
      "保存先を選択してください。"
    );
  }

  return null;
}

/**
 * ダウンロード中のUI状態
 */
function setDownloadingState(
  isDownloading
) {
  downloadButton.disabled =
    isDownloading;

  selectDirectoryButton.disabled =
    isDownloading;

  selectMajorButton.disabled =
    isDownloading;

  selectAllButton.disabled =
    isDownloading;

  clearAllButton.disabled =
    isDownloading;

  fromDateInput.disabled =
    isDownloading;

  toDateInput.disabled =
    isDownloading;

  timeframeSelect.disabled =
    isDownloading;

  for (
    const checkbox
    of getInstrumentCheckboxes()
  ) {
    checkbox.disabled =
      isDownloading;
  }

  downloadButton.textContent =
    isDownloading
      ? "処理中..."
      : "ダウンロード開始";
}

function setStatus(message) {
  statusText.textContent =
    message;
}

function addLog(message) {
  const time =
    new Date()
      .toLocaleTimeString();

  logOutput.textContent +=
    `[${time}] ${message}\n`;

  logOutput.scrollTop =
    logOutput.scrollHeight;
}

function formatLocalDate(date) {
  const year =
    date.getFullYear();

  const month =
    String(
      date.getMonth() + 1
    ).padStart(2, "0");

  const day =
    String(
      date.getDate()
    ).padStart(2, "0");

  return (
    `${year}-${month}-${day}`
  );
}

function getErrorMessage(error) {
  if (
    error instanceof Error
  ) {
    return error.message;
  }

  return String(error);
}