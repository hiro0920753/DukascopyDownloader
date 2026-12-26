const analysisEl = name => document.getElementById("analysis-" + name);
let analysisFiles = [], analysisResult, analysisBusy = false, chartRange = [0,1], dragPosition;
function setAnalysisFiles(files) {
  analysisFiles = files;
  analysisEl("file-list").textContent = files.length ? files.join(" ・ ") : "ファイルを選択してください。";
}
analysisEl("files").onclick = async () => {
  const files = await window.electronAPI.selectConversionFiles();
  if(files.length) setAnalysisFiles(files);
};
analysisEl("cancel").onclick = () => window.electronAPI.cancelDownload();
window.electronAPI.onDownloadProgress(progress => {
  if(analysisBusy && progress.stage === "Analyzing") analysisEl("message").textContent = progress.message;
});
const statKeys = ["period","group","count","mean","median","min","max","stddev","p90","p95","p99","exceedCount","exceedSeconds","weightedMean","weightSeconds"];
const cellValue = (row,key) => key === "period" ? (row.period === 0 ? "対象" : "比較") : row[key] == null ? "—" : typeof row[key] === "number" ? row[key].toLocaleString("ja-JP",{maximumFractionDigits:6}) : row[key];
analysisEl("start").onclick = async () => {
  analysisBusy = true;
  analysisEl("start").disabled = true;
  analysisEl("cancel").disabled = false;
  analysisEl("message").textContent = "分析中…";
  try {
    const options = {files:analysisFiles};
    for(const [key,id] of Object.entries({from:"from",to:"to",compareFrom:"compare-from",compareTo:"compare-to",symbol:"symbol",timezone:"zone",unit:"unit",unitSize:"unit-size",group:"group",threshold:"threshold",maxGapSeconds:"gap"})) options[key] = analysisEl(id).value;
    if(Boolean(options.from)!==Boolean(options.to)||Boolean(options.compareFrom)!==Boolean(options.compareTo)) throw new Error("開始日と終了日を指定してください。");
    analysisResult = await window.electronAPI.analyzeFiles(options);
    chartRange = [0,1];
    analysisEl("results").hidden = false;
    analysisEl("source").textContent = [analysisResult.symbol, analysisResult.source_type === "tick" ? "生Tick（全件・時間加重）" : "ローソク足先頭のBid/Ask（時間加重なし）", analysisResult.unit, analysisResult.timezone, "無効 "+analysisResult.invalid+"件"].join(" ・ ");
    const rows = analysisEl("rows");
    rows.replaceChildren();
    for(const stats of analysisResult.summaries) {
      const row = document.createElement("tr");
      for(const key of statKeys) {const cell=document.createElement("td");cell.textContent=cellValue(stats,key);row.append(cell);}
      rows.append(row);
    }
    analysisEl("message").textContent = analysisResult.read.toLocaleString()+"件の読込完了（"+analysisResult.elapsedSeconds.toFixed(1)+"秒）";
    drawAnalysis();
  } catch(error) {analysisEl("message").textContent=error.message;}
  finally {analysisBusy=false;analysisEl("start").disabled=false;analysisEl("cancel").disabled=true;}
};
function openIssueAnalysis(issue,row,result) {
  const files=(result.instrumentResults||[]).filter(item=>String(item.instrument||item.symbol).toUpperCase()===String(issue.symbol).toUpperCase()).flatMap(item=>item.outputFiles||[]);
  const matching=files.filter(file=>/[\\/]TICK[\\/]/i.test(file));
  const frame=String(row.timeframe);
  const target=matching.length?matching:files.filter(file=>file.toUpperCase().includes("\\"+frame.toUpperCase()+"\\"));
  openTab("analysis");
  setAnalysisFiles(target.length?target:files);
  analysisEl("symbol").value=issue.symbol||"";
  const time=Date.parse(issue.datetime);
  if(Number.isFinite(time)){analysisEl("from").value=new Date(time-86400000).toISOString().slice(0,10);analysisEl("to").value=new Date(time+86400000).toISOString().slice(0,10);}
  if(analysisFiles.length) analysisEl("start").click();
}
const canvas=analysisEl("canvas"), ctx=canvas.getContext("2d");
const plot={left:110,top:60,width:1630,height:580};
function chartTime(time) {
  const zone=analysisResult?.timezone||"UTC";
  const fixed=/^UTC([+-])(\d\d):(\d\d)$/.exec(zone);
  if(fixed) return new Date(time+(fixed[1]==="-"?-1:1)*(+fixed[2]*60 + +fixed[3])*60000).toISOString().slice(0,16).replace("T"," ");
  return new Intl.DateTimeFormat("ja-JP",{timeZone:zone,year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).format(time);
}
function drawAnalysis() {
  if(!analysisResult)return;
  const mode=analysisEl("chart").value, dark=document.documentElement.dataset.theme==="dark" || (document.documentElement.dataset.theme==="system"&&matchMedia("(prefers-color-scheme: dark)").matches);
  const fg=dark?"#e9eff8":"#24364a", grid=dark?"#34465c":"#cdd7e2";
  ctx.fillStyle=dark?"#182231":"#ffffff";ctx.fillRect(0,0,canvas.width,canvas.height);
  ctx.font="23px sans-serif";ctx.fillStyle=fg;ctx.fillText(analysisEl("chart").selectedOptions[0].textContent+"  "+analysisResult.symbol,plot.left,35);
  const primary=analysisResult.periods[0], start=primary.start+(primary.end-primary.start)*chartRange[0], end=primary.start+(primary.end-primary.start)*chartRange[1];
  const points=analysisResult.chart.filter(point=>point.time>=start&&point.time<end);
  const barMode=["histogram","hour","weekday","year","weekday_hour"].includes(mode);
  if(mode==="weekday_hour"){
    const map=new Map((analysisResult.groups.weekday_hour||[]).map(item=>[item.key,item.mean]));
    const max=Math.max(0,...map.values())||1;
    for(let r=0;r<7;r++)for(let h=0;h<24;h++){
      const day="日月火水木金土"[r], val=map.get(day+" "+String(h).padStart(2,"0"));
      const x=plot.left+h*plot.width/24,y=plot.top+r*plot.height/7;
      ctx.fillStyle=val==null?grid:"hsl(211 75% "+(85-50*val/max)+"%)";ctx.fillRect(x,y,plot.width/24-3,plot.height/7-3);
      if(h===0){ctx.fillStyle=fg;ctx.fillText(day,65,y+40);}
      if(r===6){ctx.fillStyle=fg;ctx.fillText(String(h),x+15,plot.top+plot.height+28);}
    }return;
  }
  let bars=[];
  if(barMode) {
    bars=mode==="histogram"?analysisResult.histogram.map(bin=>({key:bin.from.toFixed(2),value:bin.count})):
      [...(analysisResult.groups[mode]||[])].sort((a,b)=>mode==="weekday"?"日月火水木金土".indexOf(a.key)-"日月火水木金土".indexOf(b.key):a.key.localeCompare(b.key)).map(item=>({key:item.key,value:item.mean}));
  }
  const series=mode==="volume"?["volume"]:mode==="spread"?["spreadAvg",...(document.getElementById("chart-extremes").checked?["spreadMin","spreadMax"]:[])]:
    mode==="candle"?["bidHigh","bidLow"]:["bidClose","askClose","bidHigh","bidLow","askHigh","askLow"].filter(key=>document.getElementById(key.startsWith("ask")?"chart-ask":"chart-bid").checked&&(key.endsWith("Close")||document.getElementById("chart-extremes").checked));
  const vals=barMode?bars.map(b=>b.value):points.flatMap(p=>series.map(key=>p[key]));
  if(!vals.length)return;
  const low=barMode||mode==="volume"?0:Math.min(...vals), high=Math.max(...vals), span=high-low||1;
  const y=value=>plot.top+plot.height-(value-low)/span*plot.height;
  const x=time=>plot.left+(time-start)/(end-start)*plot.width;
  ctx.lineWidth=1;
  for(let i=0;i<=5;i++){const value=low+span*i/5,pos=y(value);ctx.strokeStyle=grid;ctx.beginPath();ctx.moveTo(plot.left,pos);ctx.lineTo(plot.left+plot.width,pos);ctx.stroke();ctx.fillStyle=fg;ctx.font="19px sans-serif";ctx.fillText(value.toPrecision(6),5,pos+5);}
  if(barMode){
    const step=plot.width/Math.max(1,bars.length);
    bars.forEach((bar,i)=>{ctx.fillStyle="#578ed0";ctx.fillRect(plot.left+i*step+3,y(bar.value),Math.max(1,step-6),Math.max(1,y(0)-y(bar.value)));if(i%Math.ceil(bars.length/12)===0){ctx.fillStyle=fg;ctx.fillText(bar.key,plot.left+i*step,plot.top+plot.height+28);}});return;
  }
  for(let i=0;i<=4;i++){const t=start+(end-start)*i/4;ctx.fillStyle=fg;ctx.fillText(chartTime(t),Math.min(x(t),plot.left+plot.width-210),plot.top+plot.height+30);}
  if(mode==="candle"){
    for(const p of points){const cx=x(p.time),w=Math.min(12,plot.width/Math.max(1,points.length)*.7);ctx.strokeStyle=ctx.fillStyle=p.bidClose>=p.bidOpen?"#22a78a":"#e16e70";ctx.beginPath();ctx.moveTo(cx,y(p.bidHigh));ctx.lineTo(cx,y(p.bidLow));ctx.stroke();ctx.fillRect(cx-w/2,Math.min(y(p.bidOpen),y(p.bidClose)),w,Math.max(2,Math.abs(y(p.bidOpen)-y(p.bidClose))));}
  }else if(mode==="volume"){for(const p of points){ctx.fillStyle="#578ed0";ctx.fillRect(x(p.time),y(p.volume),Math.max(2,plot.width/Math.max(1,points.length)*.65),Math.max(1,y(0)-y(p.volume)));}}
  else for(const [i,key] of series.entries()){ctx.strokeStyle=key.startsWith("ask")?"#22c99b":key.startsWith("bid")?"#60a5fa":["#60a5fa","#22c99b","#fa9d44"][i];ctx.lineWidth=2;ctx.beginPath();points.forEach((p,j)=>j?ctx.lineTo(x(p.time),y(p[key])):ctx.moveTo(x(p.time),y(p[key])));ctx.stroke();}
}
for(const id of ["analysis-chart","chart-bid","chart-ask","chart-extremes"])document.getElementById(id).addEventListener("change",drawAnalysis);
document.getElementById("chart-reset").onclick=()=>{chartRange=[0,1];drawAnalysis();};
const isTimeChart=()=>["candle","price","spread","volume"].includes(analysisEl("chart").value);
canvas.addEventListener("wheel",event=>{if(!isTimeChart())return;event.preventDefault();const width=chartRange[1]-chartRange[0], next=Math.max(.005,Math.min(1,width*(event.deltaY>0?1.25:.8))),rect=canvas.getBoundingClientRect(),fraction=Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width)),left=Math.min(1-next,Math.max(0,chartRange[0]+fraction*(width-next)));chartRange=[left,left+next];drawAnalysis();},{passive:false});
canvas.addEventListener("pointerdown",event=>{if(isTimeChart()){dragPosition=event.clientX;canvas.setPointerCapture(event.pointerId);}});
canvas.addEventListener("pointerup",()=>dragPosition=undefined);
canvas.addEventListener("pointermove",event=>{
  if(!analysisResult||!isTimeChart())return;
  const rect=canvas.getBoundingClientRect(), width=chartRange[1]-chartRange[0];
  if(dragPosition!==undefined){const left=Math.max(0,Math.min(1-width,chartRange[0]+(dragPosition-event.clientX)/rect.width*width));chartRange=[left,left+width];dragPosition=event.clientX;drawAnalysis();}
  const p=analysisResult.periods[0],t=p.start+(p.end-p.start)*(chartRange[0]+width*((event.clientX-rect.left)/rect.width));
  const nearest=analysisResult.chart.reduce((best,item)=>!best||Math.abs(item.time-t)<Math.abs(best.time-t)?item:best,null);
  if(nearest)document.getElementById("chart-hover").textContent=chartTime(nearest.time)+" ・ Bid "+nearest.bidClose+" ・ Ask "+nearest.askClose+" ・ スプレッド "+nearest.spreadAvg.toFixed(4)+" ・ 件数 "+nearest.volume;
});
const htmlEsc=value=>String(value).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
analysisEl("export").addEventListener("click",async event=>{
  const format=event.target.dataset.export;if(!format||!analysisResult)return;
  const csv=[statKeys.join(","),...analysisResult.summaries.map(row=>statKeys.map(key=>'"'+String(row[key]??"").replaceAll('"','""')+'"').join(","))].join("\n");
  let content=format==="csv"?csv:format==="json"?JSON.stringify(analysisResult,null,2):canvas.toDataURL("image/png").split(",")[1];
  if(format==="html")content='<!doctype html><html lang="ja"><meta charset="utf-8"><title>分析結果</title><h1>'+htmlEsc(analysisEl("source").textContent)+'</h1><img width="100%" src="data:image/png;base64,'+content+'"><pre>'+htmlEsc(csv)+'</pre></html>';
  try{const dest=await window.electronAPI.exportAnalysis({format,content});if(dest)analysisEl("message").textContent="保存しました："+dest;}catch(error){analysisEl("message").textContent=error.message;}
});

new MutationObserver(drawAnalysis).observe(document.documentElement,{attributes:true,attributeFilter:["data-theme"]});
