const settingsEl=name=>document.getElementById("settings-"+name);
function populateSettings(config){
  settingsEl("root").value=config.outputDirectory||"";
  settingsEl("favorites").value=config.favorites.join(",").toUpperCase();
  settingsEl("frames").value=config.timeframes.join(",");
  settingsEl("zone").value=config.timezone;
  settingsEl("pip").value=config.pipSize??"";
  settingsEl("retries").value=config.retries;
  for(const [name,key] of Object.entries({raw:"saveRawTicks",quality:"qualityCheck",report:"generateReport",auto:"autoOpenReport"}))settingsEl(name).checked=config[key];
  document.querySelectorAll('[name="settings-format"]').forEach(input=>input.checked=config.outputFormats.includes(input.value));
}
function applySettings(config){
  if(config.outputDirectory)outputDirectoryInput.value=config.outputDirectory;
  for(const box of getInstrumentCheckboxes())box.checked=config.favorites.includes(box.value);
  const first=String(config.timeframes[0]);
  if(!Array.from(timeframeSelect.options).some(option=>option.value===first))timeframeSelect.add(new Option(first+"分",first));
  timeframeSelect.value=first;
  const group=document.querySelector('input[name="extra-timeframe"]').closest(".extra-frames");
  for(const frame of config.timeframes.slice(1)){
    if(!Array.from(group.querySelectorAll('input[name="extra-timeframe"]')).some(box=>Number(box.value)===frame)){
      const label=document.createElement("label"), box=document.createElement("input");box.type="checkbox";box.name="extra-timeframe";box.value=frame;label.append(box,document.createTextNode(" "+frame+"分"));group.append(label);
    }
  }
  document.querySelectorAll('[name="extra-timeframe"]').forEach(box=>box.checked=config.timeframes.slice(1).includes(Number(box.value)));
  const raw=document.getElementById("save-raw-ticks");raw.checked=config.saveRawTicks||config.outputFormats.some(format=>["raw_tick_csv","mt5_tick_csv"].includes(format));
  document.querySelectorAll('[name="download-format"]').forEach(box=>box.checked=config.outputFormats.includes(box.value));
  qualityCheck.checked=config.qualityCheck;generateReport.checked=config.generateReport;autoReport.checked=config.autoOpenReport;
  if(Array.from(zoneInput.options).some(option=>option.value===config.timezone)){zoneInput.value=config.timezone;customZoneInput.hidden=true;}
  else{zoneInput.value="custom";customZoneInput.hidden=false;customZoneInput.value=config.timezone;}
  analysisEl("zone").value=config.timezone;analysisEl("unit-size").value=config.pipSize??"";
  document.getElementById("convert-point").value=config.pipSize?config.pipSize/10:"";
  updateSelectedCount();updateQualitySettings();
}
settingsEl("select-root").onclick=async()=>{
  const root=await window.electronAPI.selectOutputDirectory();if(root){settingsEl("root").value=root;outputDirectoryInput.value=root;}
};
settingsEl("save").onclick=async()=>{
  try{
    const input={schema_version:1,outputDirectory:settingsEl("root").value,favorites:settingsEl("favorites").value.toLowerCase().split(",").map(x=>x.trim()),timeframes:settingsEl("frames").value.split(",").map(Number),
    timezone:settingsEl("zone").value,pipSize:Number(settingsEl("pip").value)||null,retries:Number(settingsEl("retries").value),connections:1,saveRawTicks:settingsEl("raw").checked,
    qualityCheck:settingsEl("quality").checked,generateReport:settingsEl("report").checked,autoOpenReport:settingsEl("auto").checked,outputFormats:selectedFormats("settings-format")};
    const config=await window.electronAPI.saveSettings(input);populateSettings(config);applySettings(config);settingsEl("message").textContent="設定を保存しました。";
  }catch(error){settingsEl("message").textContent=error.message;}
};
window.electronAPI.getSettings().then(config=>{populateSettings(config);applySettings(config);}).catch(error=>settingsEl("message").textContent=error.message);
