const fs = require("node:fs");
const path = require("node:path");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const { HistoryStore } = require("../storage/history");
const { digest } = require("../storage/history");
const readline = require("node:readline");
const { standardColumns } = require("../storage/publish");
const { hashFile } = require("../storage/raw");
const { sourceInfo, readRows, frameMinutes } = require("../converter/convert");
const { createCalendar, dayMs } = require("../../inspector/marketCalendar");
const { SymbolAudit } = require("../../inspector/audit");
const { AuditReport } = require("../../inspector/report");

const nativeFormats = new Set(["standard_csv","raw_tick_csv","parquet"]);
const dayString = time => new Date(time).toISOString().slice(0,10);
function latestBoundary(now=Date.now()) {
  return Math.floor((now-3600000)/dayMs)*dayMs;
}
function datasetKey(row) {
  const group = row.file_path.replaceAll("\\","/").split("/");
  const variant = group[0]==="converted" ? group.slice(0,-1).join("/") : "";
  return [row.symbol,row.timeframe,row.data_type,row.output_format,variant].join("|");
}
function inside(root,file) {
  const relative=path.relative(root,file);
  return relative && !path.isAbsolute(relative) && relative!==".." && !relative.startsWith(".."+path.sep);
}
function authorizedFile(root,file) {
  const resolved=path.resolve(file);
  if(!inside(root,resolved)||!fs.existsSync(resolved)||!fs.statSync(resolved).isFile()||
    path.relative(resolved,fs.realpathSync(resolved))!=="")throw new Error("ファイルが移動・変更されたか、保存先外にあります。");
  return resolved;
}
function* discover(root,folder=root) {
  for(const entry of fs.readdirSync(folder,{withFileTypes:true})){
    const target=path.join(folder,entry.name);
    if(entry.isSymbolicLink()||entry.name.startsWith(".")||/^(reports|backups|temp|tmp)$/i.test(entry.name))continue;
    if(entry.isDirectory())yield* discover(root,target);
    else if(entry.isFile()&&/\.(csv|parquet)$/i.test(entry.name)&&inside(root,target))yield target;
  }
}
function metadataFormat(info) {return info.parquet?"parquet":info.raw?"raw_tick_csv":"standard_csv";}
function frameName(minutes){return ({60:"H1",240:"H4",1440:"D1"})[minutes]||"M"+minutes;}
function lookup(store,relative) {return store.file(relative)||store.file(relative.replaceAll("\\","/"))||store.file(relative.replaceAll("/","\\"));}
async function* auditRows(info) {
  if(info.raw || info.parquet){yield* readRows(info);return;}
  const reader=readline.createInterface({input:fs.createReadStream(info.file,{encoding:"utf8"}),crlfDelay:Infinity});
  let first=true;
  try{
    for await(const line of reader){
      if(first){first=false;continue;}
      if(!line.trim())continue;
      const values=line.split(",");
      yield Object.fromEntries(standardColumns.map((key,i)=>[key,values[i]?.trim()?Number(values[i]):NaN]));
    }
  }finally{reader.close();}
}
async function inspect(file,relative,manifest,signal) {
  const checksum=hashFile(file);
  if(manifest?.checksum===checksum) {
    if(!nativeFormats.has(manifest.output_format))return {...manifest,file_path:relative,missing:null};
  }
  let info;
  try{info=await sourceInfo(file,{symbol:manifest?.symbol,timeframeMinutes:frameMinutes(manifest?.timeframe)});}
  catch(error){
    if(manifest)return {...manifest,file_path:relative,checksum,download_status:"INCONSISTENT",quality_status:"UNKNOWN",missing:null,error:error.message};
    return null;
  }
  let start=Infinity,end=-Infinity,count=0,missing=0,invalid=0,previous=null,problem;
  const calendar=createCalendar(info.symbol),step=info.minutes*60000;
  try{
    for await(const row of auditRows(info)){
      signal?.throwIfAborted();
      const time=info.raw?row.timestamp:row.time*1000;
      count++;
      if(!Number.isSafeInteger(time)){invalid++;continue;}
      if(!info.raw&&previous!==null&&time>previous+step&&calendar.known&&time-previous<=366*dayMs){
        for(let at=previous+step;at<time;at+=step)if(calendar.open(at,at+step))missing++;
      }
      if(!info.raw&&previous!==null&&time<=previous)invalid++;
      previous=time;
      start=Math.min(start,time);end=Math.max(end,time);
      if(count%10000===0)await yieldTurn();
    }
  }catch(error){if(signal?.aborted)throw error;problem=error.message;}
  const verified=manifest?.checksum===checksum;
  return {file_path:relative,symbol:info.symbol,timeframe:info.raw?"TICK":frameName(info.minutes),
    data_type:info.raw?"tick":"candles",output_format:metadataFormat(info),actual_start:Number.isFinite(start)?start:null,
    actual_end:Number.isFinite(end)?end:null, record_count:count, checksum, missing:info.raw||!calendar.known?null:missing,
    download_status:problem||manifest&&!verified?"INCONSISTENT":verified?manifest.download_status:"LOCAL",
    quality_status:problem||invalid?"ERROR":verified?manifest.quality_status:"UNKNOWN",
    error:problem||null};
}
function manifestState(row,manifest) {
  if(!manifest)return row;
  if(row.checksum!==manifest.checksum)return {...row,download_status:"INCONSISTENT",quality_status:"UNKNOWN"};
  return {...row,download_status:manifest.download_status,quality_status:manifest.quality_status,
    last_updated:manifest.last_updated,completed_intervals:JSON.parse(manifest.completed_intervals||"[]"),
    failed_intervals:JSON.parse(manifest.failed_intervals||"[]"),request_start:manifest.request_start,request_end:manifest.request_end};
}
function mergeRanges(intervals) {
  const merged=[];
  for(const [start,end] of intervals.sort((a,b)=>a[0]-b[0])){
    const last=merged.at(-1);
    if(last&&start<=last[1])last[1]=Math.max(last[1],end);
    else merged.push([start,end]);
  }
  return merged;
}
function statusOf(dataset,boundary) {
  const states=dataset.files.map(file=>file.download_status);
  if(states.includes("INCONSISTENT"))return "INCONSISTENT";
  if(dataset.jobStatus==="FAILED")return "FAILED";
  if(dataset.jobStatus==="INTERRUPTED")return "INTERRUPTED";
  if(states.some(s=>s==="FAILED"||s==="PARTIAL")||dataset.files.some(file=>file.failed_intervals?.length))return "FAILED";
  if(states.includes("INTERRUPTED"))return "INTERRUPTED";
  if(dataset.quality==="ERROR"||dataset.quality==="WARNING")return "WARNING";
  if(!dataset.verifiedEnd)return "UNVERIFIED";
  if(dataset.firstMissing!=null&&dataset.firstMissing<boundary)return "AVAILABLE";
  const calendar=createCalendar(dataset.symbol);
  return dataset.verifiedEnd>=boundary||calendar.known&&!calendar.open(dataset.verifiedEnd,boundary)?"CURRENT":"AVAILABLE";
}
function summarize(rows,root,boundary) {
  const groups=new Map();
  for(const row of rows){
    const key=datasetKey(row);
    if(!groups.has(key))groups.set(key,{key,symbol:row.symbol,timeframe:row.timeframe,type:row.data_type,format:row.output_format,
      files:[],records:0,bytes:0,start:null,end:null,missing:0,quality:"OK",lastUpdated:null,report:null});
    const item=groups.get(key);
    item.files.push(row);
    item.records+=row.record_count||0;item.bytes+=row.file_size||0;
    if(row.actual_start!=null)item.start=Math.min(item.start??Infinity,row.actual_start);
    if(row.actual_end!=null)item.end=Math.max(item.end??-Infinity,row.actual_end);
    item.missing=item.missing===null||row.missing===null?null:item.missing+(row.missing||0);
    const order=["OK","UNKNOWN","WARNING","ERROR"];
    if(order.indexOf(row.quality_status)>order.indexOf(item.quality))item.quality=row.quality_status;
    if(row.last_updated>item.lastUpdated||!item.lastUpdated)item.lastUpdated=row.last_updated;
    if(row.report)item.report=row.report;
  }
  for(const item of groups.values()){
    const intervals=mergeRanges(item.files.filter(f=>f.download_status!=="INCONSISTENT").flatMap(f=>f.completed_intervals||[]));
    item.verifiedEnd=intervals.at(-1)?.[1]||null;
    item.firstMissing=null;
    for(let i=1;i<intervals.length;i++)if(intervals[i-1][1]<intervals[i][0]){item.firstMissing=intervals[i-1][1];break;}
    const failed=item.files.flatMap(f=>f.failed_intervals||[]).map(i=>i[0]);
    if(failed.length)item.firstMissing=Math.min(item.firstMissing??Infinity,...failed);
    if(item.files.some(f=>!f.completed_intervals?.length&&f.actual_start!=null))item.firstMissing=Math.min(item.firstMissing??Infinity,...item.files.filter(f=>!f.completed_intervals?.length&&f.actual_start!=null).map(f=>f.actual_start));
    item.fingerprint=digest(JSON.stringify(item.files.map(f=>[f.file_path,f.checksum,f.absent]).sort()));

    item.status=statusOf(item,boundary);
    item.files.sort((a,b)=>a.file_path.localeCompare(b.file_path));
    item.paths=item.files.filter(f=>!f.absent).map(f=>path.join(root,f.file_path));
    item.reusableHours=intervals.reduce((n,[start,end])=>n+(end-start)/3600000,0);
  }
  return [...groups.values()].sort((a,b)=>a.symbol.localeCompare(b.symbol)||a.timeframe.localeCompare(b.timeframe)||a.format.localeCompare(b.format));
}
async function scanDatasets(options,progress=()=>{},signal) {
  const store=new HistoryStore(options.outputDirectory);
  try{
    store.db.exec("CREATE TABLE IF NOT EXISTS scan_index(file_path TEXT PRIMARY KEY,mtime REAL,size INTEGER,metadata TEXT); CREATE TABLE IF NOT EXISTS manager_reports(dataset TEXT PRIMARY KEY,report TEXT,quality TEXT,missing INTEGER,fingerprint TEXT);");
    const load=store.db.prepare("SELECT * FROM scan_index WHERE file_path=?"),save=store.db.prepare("INSERT OR REPLACE INTO scan_index VALUES(?,?,?,?)");
    const rows=[],seen=new Set(),manifestEntries=store.listFiles();
    let scanned=0,reused=0;
    for(const file of discover(store.root)){
      signal?.throwIfAborted();
      const relative=path.relative(store.root,file),stat=fs.statSync(file),old=load.get(relative),manifest=lookup(store,relative);
      let info;
      if(!options.rebuild&&old?.mtime===stat.mtimeMs&&old.size===stat.size){info=JSON.parse(old.metadata);reused++;}
      else{info=await inspect(file,relative,manifest,signal);scanned++;save.run(relative,stat.mtimeMs,stat.size,JSON.stringify(info));}
      if(info){
        seen.add(relative.replaceAll("\\","/"));
        const row=manifestState(info,manifest);
        rows.push({...row,file_size:stat.size,last_updated:row.last_updated||new Date(stat.mtimeMs).toISOString()});
      }
      if((scanned+reused)%100===0){progress({stage:"Indexing",message:(scanned+reused)+"ファイルを確認"});await yieldTurn();}
    }
    for(const file of manifestEntries)if(!seen.has(file.file_path.replaceAll("\\","/"))&&file.download_status!=="DELETED"){
      rows.push({...file,download_status:"INCONSISTENT",quality_status:"UNKNOWN",missing:null,absent:true});
    }
    const reports=store.db.prepare("SELECT * FROM manager_reports").all();
    const datasets=summarize(rows,store.root,latestBoundary(options.now));
    const jobs=store.db.prepare("SELECT options,download_status,last_updated FROM jobs ORDER BY last_updated DESC").all().map(job=>({...job, options:JSON.parse(job.options)}));
    for(const item of datasets){
      const lastJob=jobs.find(job=>{
        try{const opt=job.options;return opt.instruments?.some(symbol=>symbol.toUpperCase()===item.symbol)&&
          (item.type==="tick"?opt.saveRawTicks:(opt.timeframes||[opt.timeframeMinutes]).includes(frameMinutes(item.timeframe)));}catch{return false;}
      });
      if(lastJob?.last_updated>=item.lastUpdated){item.jobStatus=lastJob.download_status;item.status=statusOf(item,latestBoundary(options.now));}
      const saved=reports.find(r=>r.dataset===item.key);
      if(saved&&saved.fingerprint===item.fingerprint&&saved.report&&inside(store.root,saved.report)&&fs.existsSync(saved.report)){item.report=saved.report; if(item.status!=="INCONSISTENT"){item.quality=saved.quality;item.missing=saved.missing;item.status=statusOf(item,latestBoundary(options.now));}}
    }
    const fsInfo=fs.statfsSync(store.root);
    return {root:store.root,datasets,scanned,reused,freeBytes:fsInfo.bavail*fsInfo.bsize,
      dashboard:{symbols:new Set(datasets.map(d=>d.symbol)).size,datasets:datasets.length,bytes:datasets.reduce((a,b)=>a+b.bytes,0),
      current:datasets.filter(d=>d.status==="CURRENT").length,available:datasets.filter(d=>d.status==="AVAILABLE").length,
      warnings:datasets.filter(d=>["WARNING","ERROR"].includes(d.quality)).length,
      lastUpdated:datasets.map(d=>d.lastUpdated).filter(Boolean).sort().at(-1)||null}};
  }finally{store.close();}
}
function planUpdates(datasets,root,now=Date.now()) {
  const boundary=latestBoundary(now),jobs=new Map();
  for(const item of datasets){
    const start=item.status==="INCONSISTENT"||!item.verifiedEnd ? item.start : Math.min(item.verifiedEnd,item.firstMissing??Infinity);
    if(start==null||start>=boundary)continue;
    const from=Math.floor(start/dayMs)*dayMs;
    const job=jobs.get(item.symbol)||{symbol:item.symbol,from:dayString(from),to:dayString(boundary-1),timeframes:[],saveRawTicks:false,outputFormats:[],outputDirectory:root,reusableHours:0,estimatedBytes:0};
    job.from=job.from<dayString(from)?job.from:dayString(from);
    if(item.type==="tick")job.saveRawTicks=true;
    else {const minutes=frameMinutes(item.timeframe);if(minutes)job.timeframes.push(minutes);}
    if(item.format!=="standard_csv"&&item.format!=="raw_tick_csv")job.outputFormats.push(item.format);
    job.reusableHours=Math.max(job.reusableHours,item.reusableHours||0);
    job.estimatedBytes=(boundary-Date.parse(job.from))/dayMs*15*1024*1024;
    jobs.set(item.symbol,job);
  }
  const store=fs.existsSync(path.join(root,".dukascopy","history.sqlite"))?new HistoryStore(root,{readOnly:true}):null;
  try{
    return [...jobs.values()].map(job=>{
      const reusableHours=store?.db.prepare("SELECT COUNT(*) AS count FROM hours WHERE symbol=? AND start>=? AND start<? AND status IN ('COMPLETE','EMPTY')").get(job.symbol,Date.parse(job.from),boundary).count||0;
      return {...job,reusableHours,timeframes:[...new Set(job.timeframes)],outputFormats:[...new Set(job.outputFormats)]};
    });
  }finally{store?.close();}

}
async function updateDatasets(options,progress=()=>{},signal,dependencies={}) {
  const results=[];
  const { downloadAndSave }=require("../../downloader");
  for(const job of options.jobs){
    if(signal?.aborted)break;
    try{
      const result=await downloadAndSave({...options.settings,...job,instruments:[job.symbol.toLowerCase()],timeframeMinutes:job.timeframes[0]||1,
        generateCandles:job.timeframes.length>0,qualityCheck:options.settings?.qualityCheck!==false,generateReport:options.settings?.generateReport!==false},
        progress,{...dependencies,signal});
      results.push({symbol:job.symbol,status:result.status,reportPath:result.reportPath,error:result.stopReason});
    }catch(error){results.push({symbol:job.symbol,status:signal?.aborted?"Canceled":"Failed",error:error.message});}
  }
  return {results,canceled:signal?.aborted||false};
}
async function revalidateDatasets(options,progress=()=>{},signal) {
  const store=new HistoryStore(options.outputDirectory);
  const results=[];
  try{
    store.db.exec("CREATE TABLE IF NOT EXISTS manager_reports(dataset TEXT PRIMARY KEY,report TEXT,quality TEXT,missing INTEGER,fingerprint TEXT);");
    for(const dataset of options.datasets){
      signal?.throwIfAborted();
      if(!nativeFormats.has(dataset.format)||!dataset.paths.length||dataset.start==null)continue;
      const from=Math.floor(dataset.start/dayMs)*dayMs,to=Math.floor(dataset.end/dayMs)*dayMs+dayMs;
      const minutes=frameMinutes(dataset.timeframe)||1;
      require("../storage/publish").safeOutputPath(store,path.join("reports","check"));
      const report=new AuditReport({outputDirectory:store.root,generateReport:true,reportTheme:options.reportTheme,from:dayString(from),to:dayString(to-1)});
      const audit=new SymbolAudit({symbol:dataset.symbol,timeframe:dataset.timeframe,from,to,timeframeMinutes:minutes},issue=>report.writeIssue(issue));
      try{
        progress({stage:"Validating",message:dataset.symbol+" "+dataset.timeframe+" を検証"});
        let rows=[],hour=null,count=0;
        const flush=()=>{
          if(!rows.length)return;
          if(dataset.type==="tick"){
            audit.recordBatch({from:hour,to:hour+3600000,ticks:rows,source:"保存済みTick"});
            const accumulator=require("../../candle").createCandleAccumulator(1);accumulator.add(rows.filter(row=>Number.isFinite(row.timestamp)));audit.recordCandles(accumulator.finish(),"保存済みTickからの検証用集約");
          }else audit.recordCandles(rows,"保存済みローソク足");
          rows=[];
        };
        for(const file of dataset.paths){
          const info=await sourceInfo(authorizedFile(store.root,file),{symbol:dataset.symbol,timeframeMinutes:minutes});
          for await(const row of auditRows(info)){
            signal?.throwIfAborted();
            if(info.raw){const next=Number.isFinite(row.timestamp)?Math.floor(row.timestamp/3600000)*3600000:(hour??from);if(hour!==null&&next!==hour)flush();hour=next;}
            rows.push(row);
            if(!info.raw&&rows.length>=4096)flush();
            if(++count%10000===0)await yieldTurn();
          }
        }
        flush();
        const summary=await audit.finish(signal),finish=report.finish([summary],"local");
        store.db.prepare("INSERT OR REPLACE INTO manager_reports VALUES(?,?,?,?,?)").run(dataset.key,finish.reportPath,summary.status,summary.missing_candles,dataset.fingerprint);
        for(const row of dataset.files){const old=lookup(store,row.file_path);if(old)store.setQuality(old.file_path,summary.status);}
        results.push({dataset:dataset.key,reportPath:finish.reportPath,qualityResults:[summary],instrumentResults:[{symbol:dataset.symbol,outputFiles:dataset.paths}],outputDirectory:store.root,status:summary.status});
      }catch(error){if(signal?.aborted)throw error;results.push({dataset:dataset.key,error:error.message});}
      finally{report.close();}
    }
    return {results};
  }finally{store.close();}
}

module.exports={scanDatasets,planUpdates,updateDatasets,revalidateDatasets,authorizedFile,latestBoundary};
