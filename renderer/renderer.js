const form =
  document.getElementById("download-form");
const periodPreset = document.getElementById("period-preset");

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
periodPreset.addEventListener("change", () => {
  if (periodPreset.value !== "custom") {
    const range = recentRange(periodPreset.value);
    fromDateInput.value = range.from;
    toDateInput.value = range.to;
  }
  updateDateInputs(false);
});
updateSelectedCount();
form.addEventListener("change", event => {
  if (event.target.name === "instrument") updateSelectedCount();
});

function updateSelectedCount() {
  document.getElementById("selected-count").textContent =
    getSelectedInstruments().length + " / " + getInstrumentCheckboxes().length + " ペア選択中";
  updateCapacityEstimate();
}
async function updateCapacityEstimate() {
  const days = (Date.parse(toDateInput.value) - Date.parse(fromDateInput.value)) / 86400000 + 1;
  if (!(days > 0)) return;
  const raw = document.getElementById("save-raw-ticks").checked;
  const factor = raw ? 15 : 8;
  const estimate = days * getSelectedInstruments().length * factor / 1024;
  let free = "";
  if (outputDirectoryInput.value && window.electronAPI.storageInfo) {
    try {
      const info = await window.electronAPI.storageInfo();
      if (info) free = " ｜ 空き容量：" + (info.freeBytes / 1073741824).toFixed(2) + " GiB";
    } catch {}
  }
  document.getElementById("capacity-estimate").textContent = "保存容量の概算：" + estimate.toFixed(2) +
    " GiB（取得済み区間・Tick密度で変動）" + free;
}
form.addEventListener("change", updateCapacityEstimate);

function updateProgress(percent) {
  progressBar.value = Math.max(0, Math.min(100, percent));
  document.getElementById("progress-percent").textContent =
    (Number.isInteger(progressBar.value) ? progressBar.value : progressBar.value.toFixed(2)) + "%";
}

function updateDateInputs(busy) {
  periodPreset.disabled = busy;
  fromDateInput.disabled = busy || periodPreset.value !== "custom";
  toDateInput.disabled = busy || periodPreset.value !== "custom";
}

function updateEstimate(progress) {
  const eta = document.getElementById("eta-text");
  const count = document.getElementById("processed-hours");
  if (Number.isFinite(progress.totalHours)) {
    count.textContent = "処理済み時間区間 " + progress.completedHours.toLocaleString("ja-JP") +
      " / " + progress.totalHours.toLocaleString("ja-JP");
    if (Number.isFinite(progress.elapsedSeconds)) count.textContent += " ｜ 経過 " +
      Math.floor(progress.elapsedSeconds / 60) + "分" + progress.elapsedSeconds % 60 + "秒";
    if (Number.isFinite(progress.ticksPerSecond)) count.textContent += " ｜ 約 " +
      progress.ticksPerSecond.toLocaleString("ja-JP") + " Tick/秒";
    if (Number.isFinite(progress.reusedHours)) count.textContent += " ｜ 再利用 " +
      progress.reusedHours.toLocaleString("ja-JP") + " ｜ 新規 " + progress.fetchedHours.toLocaleString("ja-JP");
  }
  if (["Completed", "Completed with Warnings", "Failed", "Canceled"].includes(progress.stage)) {
    eta.textContent = progress.stage === "Canceled" || progress.stage === "Failed" ? "—" : "処理終了";
  } else if (Number.isFinite(progress.estimatedCompletionAt)) {
    const remaining = Math.max(0, Math.ceil((progress.estimatedCompletionAt - Date.now()) / 60000));
    const days = Math.floor(remaining / 1440);
    const hours = Math.floor(remaining % 1440 / 60);
    const minutes = remaining % 60;
    const duration = (days ? days + "日 " : "") + (hours ? hours + "時間 " : "") + minutes + "分";
    const finish = new Date(progress.estimatedCompletionAt).toLocaleString("ja-JP",
      { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
    eta.textContent = finish + "（残り約 " + duration + "）";
  } else {
    eta.textContent = progress.percent >= 99 || progress.completedHours === progress.totalHours ?
      "最終処理中" : "計算中…";
  }
}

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
      updateCapacityEstimate();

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
    updateSelectedCount();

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
    updateSelectedCount();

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
    updateSelectedCount();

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
    if (periodPreset.value !== "custom") {
      const range = recentRange(periodPreset.value);
      fromDateInput.value = range.from;
      toDateInput.value = range.to;
    }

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
      timeframes: [...new Set([Number(timeframeSelect.value),
        ...Array.from(document.querySelectorAll('input[name="extra-timeframe"]:checked'), input => Number(input.value)),
        ...(document.getElementById("custom-minutes").value ? [Number(document.getElementById("custom-minutes").value)] : [])])],
      generateCandles: document.getElementById("generate-candles").checked,
      saveRawTicks: document.getElementById("save-raw-ticks").checked,
      localOnly: document.getElementById("download-mode").value === "local",
      outputFormats: selectedFormats("download-format"),
      conversionOptions: conversionOptions(),

      outputDirectory:
        outputDirectoryInput.value,
      qualityCheck: qualityCheck.checked,
      generateReport: qualityCheck.checked && generateReport.checked,
      autoOpenReport: qualityCheck.checked && generateReport.checked && autoReport.checked,
      reportTheme: themeSelect.value,
      force: document.getElementById("download-mode").value === "force",
    };

    const validationError =
      validateForm(options);

    if (validationError) {
      setStatus(validationError);
      addLog(validationError);
      return;
    }

    setDownloadingState(true);

    updateProgress(0);
    document.getElementById("eta-text").textContent = "計算中…";
    document.getElementById("processed-hours").textContent = "";
    logOutput.textContent = "";
    document.getElementById("quality-results").hidden = true;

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

      if (result.status !== "Canceled" && !result.stopReason) updateProgress(100);
      setStatus([labelJa(result.status), result.stopReason].filter(Boolean).join(" ・ "));
      showQualityResults(result);

      addLog(
        [labelJa(result.status), result.stopReason].filter(Boolean).join(" ・ ")
      );

      addLog(
        `処理通貨ペア数: ${result.instrumentCount}`
      );

      addLog(
        `合計ティック数：${result.totalTickCount.toLocaleString()}`
      );

      addLog(
        `合計ローソク足数: ${result.totalCandleCount.toLocaleString()}`
      );
      if (result.totalRawTickCount) addLog("生Tick保存数：" + result.totalRawTickCount.toLocaleString("ja-JP"));
      if (result.conversion) {
        addLog("追加出力：" + result.conversion.files.length + " ファイル");
        for (const item of result.conversion.errors) addLog("変換：" + item.error);
      }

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
            `${instrumentResult.tickCount.toLocaleString()} ティック、` +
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
      document.getElementById("eta-text").textContent = "—";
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
        updateProgress(progress.percent);
        updateEstimate(progress);
      }

      if (progress.message) {
        const message = [...new Set([labelJa(progress.stage), labelJa(progress.message)].filter(Boolean))].join(" ・ ");
        setStatus(message);
        addLog(message);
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
  const range = recentRange("1d");
  fromDateInput.value = range.from;
  toDateInput.value = range.to;
}

/**
 * GUI入力値を検証
 */
function validateForm(options) {
  if (!options.generateCandles && !options.saveRawTicks) return "保存するデータを1つ以上選択してください。";
  if (options.outputFormats.includes("mt5_tick_csv") && !options.saveRawTicks) return "MT5 Tickを出力する場合は生Tick保存を選択してください。";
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
  updateQualitySettings(isDownloading);
  document.getElementById("download-mode").disabled = isDownloading;
  for (const element of document.querySelectorAll('#generate-candles,#save-raw-ticks,#custom-minutes,input[name="extra-timeframe"]')) element.disabled = isDownloading;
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

  updateDateInputs(isDownloading);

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
  // Keep long multi-year jobs responsive; full audit findings are on disk.
  if (logOutput.textContent.length > 50000) {
    logOutput.textContent = logOutput.textContent.slice(-40000);
  }

  logOutput.scrollTop =
    logOutput.scrollHeight;
}

function getErrorMessage(error) {
  if (
    error instanceof Error
  ) {
    return error.message;
  }

  return String(error);
}
