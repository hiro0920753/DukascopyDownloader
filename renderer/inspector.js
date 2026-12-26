const qualityCheck = document.getElementById("quality-check");
const generateReport = document.getElementById("generate-report");
const autoReport = document.getElementById("auto-report");
const cancelButton = document.getElementById("cancel-button");
const pauseButton = document.getElementById("pause-button");
let paused = false;
let qualityBusy = false;
let currentQualityResult;

function updateQualitySettings(busy = qualityBusy) {
  qualityBusy = busy;
  qualityCheck.disabled = busy;
  generateReport.disabled = busy || !qualityCheck.checked;
  autoReport.disabled = busy || !qualityCheck.checked || !generateReport.checked;
  cancelButton.disabled = !busy;
  pauseButton.disabled = !busy;
  if (!busy) { paused = false; pauseButton.textContent = "一時停止"; }
}
qualityCheck.addEventListener("change", () => updateQualitySettings());
generateReport.addEventListener("change", () => updateQualitySettings());
cancelButton.addEventListener("click", () => {
  cancelButton.disabled = true;
  pauseButton.disabled = true;
  window.electronAPI.cancelDownload();
});
pauseButton.addEventListener("click", async () => {
  paused = !paused;
  pauseButton.textContent = paused ? "再開" : "一時停止";
  if (paused) await window.electronAPI.pauseDownload();
  else await window.electronAPI.resumeDownload();
});
document.getElementById("refresh-history").addEventListener("click", async () => {
  const message = document.getElementById("history-message");
  const body = document.getElementById("history-rows");
  body.replaceChildren();
  try {
    const files = await window.electronAPI.listHistory();
    message.textContent = files.length + " ファイル";
    for (const item of files) {
      const row = document.createElement("tr");
      for (const key of ["symbol", "timeframe", "download_status", "quality_status", "record_count", "file_size", "last_updated", "file_path"]) {
        const td = document.createElement("td");
        td.textContent = labelJa(item[key]) ?? "—";
        row.append(td);
      }
      body.append(row);
    }
  } catch (error) { message.textContent = error.message; }
});
updateQualitySettings();

function showQualityResults(result) {
  currentQualityResult = result;
  if(typeof openTab==="function"&&document.getElementById("inspector-view"))openTab("inspector");
  const section = document.getElementById("quality-results");
  section.hidden = false;
  const rows = document.getElementById("result-rows");
  rows.replaceChildren();
  const message = document.getElementById("audit-message");
  message.textContent = [labelJa(result.status), result.stopReason, result.auditError && "検証エラー：" + result.auditError,
    result.reportError && "レポートエラー：" + result.reportError].filter(Boolean).join(" ・ ");
  const fields = ["symbol", "timeframe", "status", "data_coverage", "total_ticks", "total_candles",
    "missing_candles", "duplicate_records", "invalid_records", "download_errors", "start_date", "end_date"];
  for (const item of result.qualityResults || []) {
    const row = document.createElement("tr");
    for (const field of fields) {
      const cell = document.createElement("td");
      const value = item[field];
      if (field === "status") {
        const badge = document.createElement("span");
        badge.className = "quality-status " + value;
        badge.textContent = labelJa(value);
        cell.append(badge);
      } else if (field === "timeframe") {
        cell.textContent = timeframeJa(value);
      } else {
        cell.textContent = value == null ? "—" : field === "data_coverage" ? value.toFixed(2) + "%（推定）" : value.toLocaleString("ja-JP");
      }
      row.append(cell);
    }
    rows.append(row);
  }
  document.getElementById("open-report").disabled = !result.reportPath;
  document.getElementById("open-folder").disabled = !result.outputDirectory;
  document.getElementById("show-issues").disabled = !result.qualityResults?.some(row => row.issue_samples?.length);
  document.getElementById("show-issues").setAttribute("aria-expanded", "false");
  document.getElementById("show-issues").textContent = "異常の詳細";
  document.getElementById("issue-list").hidden = true;
  section.scrollIntoView({ block: "start", behavior: "smooth" });
}

for (const [id, field] of [["open-report", "reportPath"], ["open-folder", "outputDirectory"]]) {
  document.getElementById(id).addEventListener("click", async () => {
    try { await window.electronAPI.openOutput(currentQualityResult[field]); }
    catch (error) { addLog(error.message); }
  });
}
document.getElementById("show-issues").addEventListener("click", event => {
  const list = document.getElementById("issue-list");
  list.hidden = !list.hidden;
  event.currentTarget.setAttribute("aria-expanded", String(!list.hidden));
  event.currentTarget.textContent = list.hidden ? "異常の詳細" : "詳細を閉じる";
  if (list.hidden) return;
  list.replaceChildren();
  for (const row of currentQualityResult.qualityResults) {
    for (const issue of row.issue_samples || []) {
      const item = document.createElement("div");
      item.className = "issue-row";
      const meta = document.createElement("div");
      meta.className = "issue-meta";
      const badge = document.createElement("span");
      badge.className = "quality-status " + (issue.severity === "INFO" ? "UNKNOWN" : issue.severity);
      badge.textContent = labelJa(issue.severity);
      const timestamp = document.createElement("span");
      timestamp.textContent = [issue.datetime, issue.symbol, labelJa(issue.category)].join(" ・ ");
      meta.append(badge, timestamp);
      const description = document.createElement("p");
      description.textContent = issue.description;
      const chart = document.createElement("button");
      chart.className = "small-button";
      chart.textContent = "チャート表示";
      chart.addEventListener("click", () => openIssueAnalysis(issue, row, currentQualityResult));
      item.append(meta, description, chart);
      list.append(item);
    }
  }
  const note = document.createElement("p");
  note.textContent = "表示は一部です。全件は reports フォルダの issues.csv を参照してください。";
  list.append(note);
});
