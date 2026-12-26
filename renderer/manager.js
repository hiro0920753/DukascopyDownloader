const mgr = name => document.getElementById("manager-"+name);
const updateLabels={CURRENT:"最新",AVAILABLE:"更新可能",UPDATING:"更新中",INTERRUPTED:"中断",FAILED:"更新失敗",WARNING:"要確認",UNVERIFIED:"未検証",INCONSISTENT:"ファイル不整合"};
const qualityLabels={OK:"正常",WARNING:"要確認",ERROR:"異常",UNKNOWN:"未検証"};
let managerData, managerSelection=new Set(), managerBusy=false;
const bytesText=bytes=>bytes>=1073741824?(bytes/1073741824).toFixed(2)+" GiB":bytes>=1048576?(bytes/1048576).toFixed(1)+" MiB":(bytes/1024).toFixed(1)+" KiB";
const dateText=time=>time==null?"—":new Date(time).toISOString().slice(0,10);
function managerKeys(){return [...managerSelection];}
function pickedDatasets(){return (managerData?.datasets||[]).filter(item=>managerSelection.has(item.key));}
function managerFilters(){
  const rows=(managerData?.datasets||[]).filter(item=>item.symbol.includes(mgr("search").value.toUpperCase().trim())&&
    (!mgr("frame").value||item.timeframe===mgr("frame").value)&&(!mgr("type").value||item.type===mgr("type").value)&&(!mgr("quality").value||item.quality===mgr("quality").value));
  const sort=mgr("sort").value;
  return rows.sort((a,b)=>typeof a[sort]==="number"?(b[sort]??0)-(a[sort]??0):String(a[sort]??"").localeCompare(String(b[sort]??"")));
}
function managerActions(){
  mgr("selected").textContent=managerSelection.size+" データセット選択中（フォルダ・分析・レポートは1件）";
  for(const name of ["plan","validate","delete","convert"])mgr(name).disabled=managerBusy||!managerSelection.size;
  for(const name of ["chart","report","open"])mgr(name).disabled=managerBusy||managerSelection.size!==1;
  mgr("refresh").disabled=mgr("rebuild").disabled=mgr("select-root").disabled=managerBusy;
  mgr("cancel").disabled=!managerBusy;
}
function renderManager(){
  const body=mgr("rows");body.replaceChildren();
  const rows=managerFilters();
  for(const item of rows){
    const tr=document.createElement("tr"), check=document.createElement("input"), checkCell=document.createElement("td");
    check.type="checkbox";check.checked=managerSelection.has(item.key);check.setAttribute("aria-label",item.symbol+" "+item.timeframe+" "+item.format);
    check.onchange=()=>{check.checked?managerSelection.add(item.key):managerSelection.delete(item.key);mgr("preview").hidden=true;managerActions();};
    checkCell.append(check);tr.append(checkCell);
    const values=[item.symbol,item.timeframe,labelJa(item.format),dateText(item.start),dateText(item.end),item.records.toLocaleString(),bytesText(item.bytes),item.missing??"—",qualityLabels[item.quality]||item.quality,updateLabels[item.status]||item.status,item.lastUpdated?new Date(item.lastUpdated).toLocaleString("ja-JP"):"—"];
    for(const [i,value] of values.entries()){
      const td=document.createElement("td");
      if(i===8||i===9){const span=document.createElement("span");span.className="quality-status "+(i===8?item.quality:item.status==="CURRENT"?"OK":item.status==="INCONSISTENT"||item.status==="FAILED"?"ERROR":item.status==="AVAILABLE"||item.status==="WARNING"?"WARNING":"UNKNOWN");span.textContent=value;td.append(span);}
      else td.textContent=value;
      if(i===2)td.title=item.key;
      tr.append(td);
    }
    body.append(tr);
  }
  mgr("all").checked=rows.length>0&&rows.every(item=>managerSelection.has(item.key));
  managerActions();
}
function managerDashboard(data){
  const container=mgr("dashboard");container.replaceChildren();
  const info=data.dashboard;
  for(const [label,value] of [["銘柄",info.symbols],["データセット",info.datasets],["保存容量",bytesText(info.bytes)],["最新",info.current],["更新可能",info.available],["品質警告",info.warnings],["最終更新",info.lastUpdated?new Date(info.lastUpdated).toLocaleDateString("ja-JP"):"—"],["空き容量",bytesText(data.freeBytes)]]){
    const card=document.createElement("div"),caption=document.createElement("span"),number=document.createElement("strong");
    card.className="manager-card";caption.textContent=label;number.textContent=value;card.append(caption,number);container.append(card);
  }
}
async function managerRun(task,description){
  if(managerBusy)return;
  managerBusy=true;managerActions();mgr("message").textContent=description;
  try{return await task();}catch(error){mgr("message").textContent=error.message;}
  finally{managerBusy=false;managerActions();}
}
async function refreshManager(rebuild=false){
  return managerRun(async()=>{
    const data=await window.electronAPI.scanDatasets(rebuild);
    managerData=data;managerSelection=new Set([...managerSelection].filter(key=>data.datasets.some(item=>item.key===key)));
    mgr("root").textContent=data.root;managerDashboard(data);
    const frame=mgr("frame"),old=frame.value;frame.replaceChildren(new Option("すべて",""));
    for(const value of [...new Set(data.datasets.map(item=>item.timeframe))].sort())frame.append(new Option(value,value));
    frame.value=old;mgr("preview").hidden=true;
    mgr("message").textContent=data.datasets.length+" データセット ・ 再解析 "+data.scanned+" ファイル ・ 索引再利用 "+data.reused+" ファイル";
    renderManager();
  },"保存済みデータを読込中…");
}
mgr("select-root").onclick=async()=>{
  const root=await window.electronAPI.selectOutputDirectory();if(!root)return;
  outputDirectoryInput.value=root;mgr("root").textContent=root;managerSelection.clear();await refreshManager();
};
mgr("refresh").onclick=()=>refreshManager();
mgr("rebuild").onclick=()=>refreshManager(true);
mgr("cancel").onclick=()=>window.electronAPI.cancelDownload();
mgr("folder").onclick=async()=>{try{if(managerData)await window.electronAPI.openOutput(managerData.root);}catch(error){mgr("message").textContent=error.message;}};
for(const id of ["search","frame","type","quality","sort"])mgr(id).addEventListener(id==="search"?"input":"change",renderManager);
mgr("all").onchange=()=>{for(const item of managerFilters())mgr("all").checked?managerSelection.add(item.key):managerSelection.delete(item.key);mgr("preview").hidden=true;renderManager();};
mgr("plan").onclick=async()=>{
  try{
    const jobs=await window.electronAPI.planUpdates(managerKeys());
    const list=mgr("plan-rows");list.replaceChildren();mgr("preview").hidden=false;mgr("update").disabled=!jobs.length;
    if(!jobs.length)list.textContent="更新対象期間がありません。";
    for(const job of jobs){const p=document.createElement("p");p.textContent=[job.symbol,job.from+" ～ "+job.to,job.timeframes.map(frame=>frame+"分").join(", ")+(job.saveRawTicks?" + Tick":""),"既存検証済み区間 "+job.reusableHours+"時間","取得量概算 "+bytesText(job.estimatedBytes),job.outputDirectory].join(" ・ ");list.append(p);}
  }catch(error){mgr("message").textContent=error.message;}
};
mgr("plan-cancel").onclick=()=>mgr("preview").hidden=true;
mgr("update").onclick=async()=>{
  mgr("preview").hidden=true;
  const selected=pickedDatasets();for(const item of selected)item.status="UPDATING";renderManager();
  const data=await managerRun(()=>window.electronAPI.updateDatasets(),"一括更新中…");
  await refreshManager();
  if(data)mgr("message").textContent=data.results.map(item=>item.symbol+" "+labelJa(item.status)+(item.error?" "+item.error:"")).join(" ・ ")||"更新を終了しました。";
};
mgr("validate").onclick=async()=>{
  const supported=pickedDatasets().filter(item=>["standard_csv","raw_tick_csv","parquet"].includes(item.format));
  if(!supported.length){mgr("message").textContent="標準CSV、生Tick CSV、Parquetを選択してください。";return;}
  const data=await managerRun(()=>window.electronAPI.revalidateDatasets(supported.map(item=>item.key)),"品質を再検証中…");
  await refreshManager();
  if(data){
    mgr("message").textContent=data.results.map(item=>item.dataset+" "+(item.error||qualityLabels[item.status])).join(" ・ ");
    const completed=data.results.filter(item=>item.qualityResults);
    if(completed.length){const last=completed.at(-1);showQualityResults({...last,qualityResults:completed.flatMap(item=>item.qualityResults),instrumentResults:completed.flatMap(item=>item.instrumentResults)});}
  }
};
mgr("report").onclick=async()=>{try{const item=pickedDatasets()[0];if(!item.report)throw new Error("品質再検証でレポートを生成してください。");await window.electronAPI.openOutput(item.report);}catch(error){mgr("message").textContent=error.message;}};
mgr("chart").onclick=()=>{const item=pickedDatasets()[0];if(!["standard_csv","raw_tick_csv","parquet"].includes(item.format)){mgr("message").textContent="分析には標準CSV、生Tick CSV、Parquetを選択してください。";return;}openTab("analysis");setAnalysisFiles(item.paths);analysisEl("symbol").value=item.symbol;analysisEl("from").value=dateText(item.start)==="—"?"":dateText(item.start);analysisEl("to").value=dateText(item.end)==="—"?"":dateText(item.end);};
mgr("convert").onclick=()=>{const files=pickedDatasets().flatMap(item=>item.paths);openTab("download");setConversionFiles(files);document.getElementById("conversion-panel").open=true;document.getElementById("conversion-panel").scrollIntoView();};
mgr("open").onclick=async()=>{try{const file=pickedDatasets()[0].paths[0];if(file)await window.electronAPI.openOutput(file.replace(/[\\/][^\\/]+$/,""));}catch(error){mgr("message").textContent=error.message;}};
mgr("delete").onclick=async()=>{
  const data=await managerRun(()=>window.electronAPI.trashDatasets(managerKeys()),"対象ファイルの確認中…");
  if(data){await refreshManager();mgr("message").textContent=data.deleted+"ファイルを移動しました。"+data.errors.map(item=>item.error).join(" ・ ");}
};
window.electronAPI.onDownloadProgress(progress=>{if(managerBusy)mgr("message").textContent=progress.message||progress.stage;});
document.getElementById("inspector-manager").onclick=()=>{openTab("manager");if(!managerData)refreshManager();};
document.querySelector('[data-tab="manager"]').addEventListener("click",()=>{if(!managerData||managerData.root!==outputDirectoryInput.value)refreshManager();});
managerActions();
