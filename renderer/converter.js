let conversionFiles = [];
function setConversionFiles(files) {
  conversionFiles=files;
  document.getElementById("convert-file-list").textContent=files.length?files.map(file=>file.split(/[\\/]/).slice(-3).join("/")).join(" ・ "):"ファイル未選択";
}
const zoneInput = document.getElementById("convert-zone");
const customZoneInput = document.getElementById("convert-custom-zone");
zoneInput.addEventListener("change", () => { customZoneInput.hidden = zoneInput.value !== "custom"; });

function selectedFormats(name) {
  return [...document.querySelectorAll('input[name="' + name + '"]:checked')].map(input => input.value);
}

function conversionOptions() {
  return {
    timezone: zoneInput.value === "custom" ? customZoneInput.value.trim() || "UTC" : zoneInput.value,
    barBasis: document.getElementById("convert-basis").value,
    timeframeMinutes: Number(document.getElementById("convert-minutes").value) || 15,
    pointSize: document.getElementById("convert-point").value || undefined,
    symbol: document.getElementById("convert-symbol").value.trim() || undefined
  };
}

document.getElementById("select-convert-files").addEventListener("click", async () => {
  try {
    conversionFiles = await window.electronAPI.selectConversionFiles();
    document.getElementById("convert-file-list").textContent = conversionFiles.length ?
      conversionFiles.map(file => file.split(/[\\/]/).slice(-3).join("/")).join(" ・ ") : "ファイル未選択";
  } catch (error) { document.getElementById("convert-message").textContent = error.message; }
});

const convertStart = document.getElementById("convert-start"), convertCancel = document.getElementById("convert-cancel");
convertCancel.addEventListener("click", () => window.electronAPI.cancelDownload());
convertStart.addEventListener("click", async () => {
  const message = document.getElementById("convert-message"), results = document.getElementById("convert-results");
  results.replaceChildren();
  convertStart.disabled = true;
  convertCancel.disabled = false;
  message.textContent = "変換中…";
  try {
    const result = await window.electronAPI.convertFiles({files:conversionFiles, formats:selectedFormats("convert-format"), ...conversionOptions()});
    message.textContent = result.files.length + " ファイル生成、" + result.errors.length + " 件の要確認項目";
    for (const item of result.files) {
      const button = document.createElement("button");
      button.className = "small-button";
      button.textContent = item.symbol + " " + item.timeframe + " " + item.format + " " + item.record_count.toLocaleString("ja-JP") + "件　開く";
      button.addEventListener("click",()=>window.electronAPI.openOutput(item.path));
      results.append(button);
    }
    for(const error of result.errors) {const p=document.createElement("p");p.textContent=(error.format||"")+" "+error.error;results.append(p)}
  } catch(error) { message.textContent = error.message; }
  finally {convertStart.disabled=false;convertCancel.disabled=true}
});
