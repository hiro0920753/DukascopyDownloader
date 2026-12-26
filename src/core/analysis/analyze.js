const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const { sourceInfo, readRows } = require("../converter/convert");
const { timezone } = require("../converter/timezone");
const { createCalendar, isFx } = require("../../inspector/marketCalendar");
const dayMs = 86400000;
const weekdays = ["日","月","火","水","木","金","土"];
const allKey = "全期間";

function factorFor(symbol, settings) {
  const unit = settings.unit || "pips";
  if (unit === "price") return 1;
  const explicit = Number(settings.unitSize);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  if (!isFx(symbol)) throw new Error("この銘柄のpipsまたはポイント換算値を指定してください。");
  const pip = symbol.endsWith("JPY") ? 0.01 : 0.0001;
  if (unit === "pips") return pip;
  if (unit === "points") return pip / 10;
  throw new Error("スプレッド単位が不正です。");
}

function dateRange(from, to) {
  if (!from || !to) return null;
  const start = Date.parse(from + "T00:00:00Z"), end = Date.parse(to + "T00:00:00Z") + dayMs;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error("分析期間が不正です。");
  return { start, end, from, to };
}

function localParts(zone, time) {
  const date = zone.parts(time);
  const [y,m,d] = date.date.split(".").map(Number);
  return { year:String(y), month:date.date.slice(0,7).replace(".","-"),
    weekday:weekdays[new Date(Date.UTC(y,m-1,d)).getUTCDay()], hour:date.time.slice(0,2) };
}

function groupKey(zone, time, group) {
  if (group === "all" || group === "custom") return allKey;
  const p = localParts(zone,time);
  return group === "weekday_hour" ? p.weekday+" "+p.hour : p[group] || allKey;
}

class Stats {
  constructor() { this.count=0; this.mean=0; this.m2=0; this.min=Infinity; this.max=-Infinity;
    this.exceed=0; this.weight=0; this.weighted=0; this.exceedSeconds=0; }
  add(value, threshold) {
    this.count++;
    const delta=value-this.mean;
    this.mean+=delta/this.count;
    this.m2+=delta*(value-this.mean);
    this.min=Math.min(this.min,value);this.max=Math.max(this.max,value);
    if(value>threshold)this.exceed++;
  }
  duration(value, seconds, threshold) {
    this.weight+=seconds;this.weighted+=value*seconds;if(value>threshold)this.exceedSeconds+=seconds;
  }
}

function createChart(start,end,maxPoints=900) {
  const resolution=Math.max(1,Math.ceil((end-start)/maxPoints));
  const bins=new Map();
  return {
    add(time,bid,ask,spread,high,low,close,volume) {
      const idx=Math.floor((time-start)/resolution);
      if(idx<0||time>=end)return;
      let b=bins.get(idx);
      if(!b) {
        b={time:start+idx*resolution,firstTime:time,lastTime:time,bidOpen:bid,bidHigh:high,bidLow:low,bidClose:close,
          askHigh:ask,askLow:ask,askClose:ask,spreadMin:spread,spreadMax:spread,spreadSum:0,spreadCount:0,volume:0};
        bins.set(idx,b);
      }
      if (time<b.firstTime) {b.firstTime=time;b.bidOpen=bid;}
      if (time>=b.lastTime) {b.lastTime=time;b.bidClose=close;b.askClose=ask;}
      b.bidHigh=Math.max(b.bidHigh,high);b.bidLow=Math.min(b.bidLow,low);
      b.askHigh=Math.max(b.askHigh,ask);b.askLow=Math.min(b.askLow,ask);
      b.spreadMin=Math.min(b.spreadMin,spread);b.spreadMax=Math.max(b.spreadMax,spread);
      b.spreadSum+=spread;b.spreadCount++;
      b.volume+=volume;
    },
    result() {
      return Array.from(bins.values()).sort((a,b)=>a.time-b.time).map(({spreadSum,spreadCount,firstTime,lastTime,...bin})=>({
        ...bin,spreadAvg:spreadSum/spreadCount
      }));
    }
  };
}

function quantile(select,period,group,count,q) {
  if(!count)return null;
  const rank=(count-1)*q,low=Math.floor(rank),high=Math.ceil(rank);
  const a=select.get(period,group,low).value;
  if(low===high)return a;
  const b=select.get(period,group,high).value;
  return a+(b-a)*(rank-low);
}

function addMean(map,key,value) {
  const item=map.get(key)||{key,count:0,sum:0};
  item.count++;item.sum+=value;map.set(key,item);
}

async function inferRange(infos, signal) {
  let first=Infinity,last=-Infinity;
  for(const info of infos) {
    const match=/^(\d{4})_(\d{2})\./.exec(path.basename(info.file));
    if(match) {
      first=Math.min(first,Date.UTC(+match[1],+match[2]-1,1));
      last=Math.max(last,Date.UTC(+match[1],+match[2],1)-1);
      continue;
    }
    for await(const row of readRows(info)) {
      signal?.throwIfAborted();
      const t=info.raw?row.timestamp:row.time*1000;
      if(Number.isFinite(t)){first=Math.min(first,t);last=Math.max(last,t)}
    }
  }
  if(!Number.isFinite(first))throw new Error("分析できる日時がありません。");
  return dateRange(new Date(first).toISOString().slice(0,10),new Date(last).toISOString().slice(0,10));
}

async function analyzeFiles(settings, progress=()=>{}, signal) {
  if(!Array.isArray(settings.files)||!settings.files.length)throw new Error("分析するファイルを選択してください。");
  const infos=[];
  for(const file of [...new Set(settings.files)].sort())infos.push(await sourceInfo(file,settings));
  const base=infos[0];
  if(infos.some(info=>info.raw!==base.raw||info.symbol!==base.symbol||info.minutes!==base.minutes)) {
    throw new Error("同じ銘柄・データ種別・時間足のファイルを選択してください。");
  }
  const zone=timezone(settings.timezone||"UTC"), factor=factorFor(base.symbol,settings);
  const selected=dateRange(settings.from,settings.to)||await inferRange(infos,signal);
  const comparison=dateRange(settings.compareFrom,settings.compareTo);
  const periods=comparison?[selected,comparison]:[selected];
  const group=settings.group||"all", threshold=Number(settings.threshold??2), maxGap=Math.max(1,Number(settings.maxGapSeconds)||60)*1000;
  if(!Number.isFinite(threshold)||threshold<0)throw new Error("閾値が不正です。");
  const calendar=createCalendar(base.symbol);
  const workspace=fs.mkdtempSync(path.join(os.tmpdir(),"dukascopy-analysis-"));
  const db=new DatabaseSync(path.join(workspace,"samples.sqlite"));
  const stats=new Map(), chart=createChart(selected.start,selected.end), means={hour:new Map(),weekday:new Map(),year:new Map(),weekday_hour:new Map()};
  let invalid=0,read=0,previous=null,latest=-Infinity;
  const started=Date.now();
  db.exec("PRAGMA journal_mode=OFF; PRAGMA temp_store=FILE; PRAGMA cache_size=-32768; CREATE TABLE samples(period INTEGER, grp TEXT, value REAL); BEGIN;");
  const insert=db.prepare("INSERT INTO samples VALUES(?,?,?)");
  let writes=0;
  function keyFor(period,key) {return period+"|"+key;}
  function getStats(period,key) {
    const k=keyFor(period,key);
    if(!stats.has(k))stats.set(k,{period,group:key,data:new Stats()});
    return stats.get(k).data;
  }
  function addSample(i,key,value) {
    getStats(i,key).add(value,threshold);
    insert.run(i,key,value);
    if(++writes%10000===0)db.exec("COMMIT;BEGIN;");
  }
  function duration(i,start,end,value) {
    const range=periods[i],lo=Math.max(start,range.start),hi=Math.min(end,range.end);
    if(hi<=lo)return;
    getStats(i,allKey).duration(value,(hi-lo)/1000,threshold);
    if(group==="all"||group==="custom")return;
    let pos=lo;
    while(pos<hi){
      const key=groupKey(zone,pos,group);
      let boundary=hi;
      if(groupKey(zone,hi-1,group)!==key){
        let left=pos+1,right=hi-1;
        while(left<right){const mid=Math.floor((left+right)/2);if(groupKey(zone,mid,group)===key)left=mid+1;else right=mid}
        boundary=left;
      }
      getStats(i,key).duration(value,(boundary-pos)/1000,threshold);
      pos=boundary;
    }
  }
  try {
    for(const info of infos) for await(const row of readRows(info)){
      signal?.throwIfAborted();
      read++;
      const time=base.raw?row.timestamp:row.time*1000;
      const bid=base.raw?row.bidPrice:row.bid,ask=base.raw?row.askPrice:row.ask;
      const spread=(ask-bid)/factor, valid=Number.isSafeInteger(time)&&bid>0&&ask>=bid&&Number.isFinite(spread);
      const inPrimary=time>=selected.start&&time<selected.end;
      if(inPrimary&&!valid)invalid++;
      if(inPrimary&&[time,bid,ask,spread].every(Number.isFinite)){
        const high=base.raw?bid:row.high,low=base.raw?bid:row.low,close=base.raw?bid:row.close;
        if([high,low,close].every(Number.isFinite))chart.add(time,bid,ask,spread,high,low,close,base.raw?1:row.tick_volume||0);
      }
      if(valid){
        for(let i=0;i<periods.length;i++){
          const range=periods[i];
          if(time<range.start||time>=range.end)continue;
          addSample(i,allKey,spread);
          const key=groupKey(zone,time,group);
          if(key!==allKey)addSample(i,key,spread);
        }
        if(inPrimary){
          const p=localParts(zone,time);
          addMean(means.hour,p.hour,spread);addMean(means.weekday,p.weekday,spread);addMean(means.year,p.year,spread);
          addMean(means.weekday_hour,p.weekday+" "+p.hour,spread);
        }
      }
      if(base.raw){
        if(valid&&previous&&time>=latest&&time>previous.time&&time-previous.time<=maxGap&&
          (!calendar.known||calendar.open(previous.time,previous.time+1)&&calendar.open(time-1,time))){
          for(let i=0;i<periods.length;i++)duration(i,previous.time,time,previous.spread);
        }
        if(time>=latest&&valid)previous={time,spread};
        else previous=null;
        if(Number.isFinite(time))latest=Math.max(latest,time);
      }
      if(read%10000===0){progress({stage:"Analyzing",message:read.toLocaleString("ja-JP")+" 件を分析"});await yieldTurn()}
    }
    db.exec("COMMIT; CREATE INDEX sorted_samples ON samples(period,grp,value);");
    const select=db.prepare("SELECT value FROM samples WHERE period=? AND grp=? ORDER BY value LIMIT 1 OFFSET ?");
    const summaries=[];
    for(const {period,group:key,data} of stats.values()){
      signal?.throwIfAborted();
      summaries.push({period,group:key,count:data.count,mean:data.count?data.mean:null,
        median:quantile(select,period,key,data.count,.5),min:data.count?data.min:null,max:data.count?data.max:null,
        stddev:data.count?Math.sqrt(data.m2/data.count):null,p90:quantile(select,period,key,data.count,.9),
        p95:quantile(select,period,key,data.count,.95),p99:quantile(select,period,key,data.count,.99),
        exceedCount:data.exceed,exceedSeconds:base.raw?data.exceedSeconds:null,
        weightedMean:base.raw&&data.weight?data.weighted/data.weight:null,weightSeconds:base.raw?data.weight:null});
      await yieldTurn();
    }
    const primary=stats.get(keyFor(0,allKey))?.data;
    const histogram=[];
    if(primary?.count){
      const width=(primary.max-primary.min)/24;
      if(width===0)histogram.push({from:primary.min,to:primary.max,count:primary.count});
      else{
        const rows=db.prepare("SELECT MIN(23,CAST((value-?)/? AS INTEGER)) AS bin,COUNT(*) AS count FROM samples WHERE period=0 AND grp=? GROUP BY bin").all(primary.min,width,allKey);
        const counts=new Map(rows.map(row=>[row.bin,row.count]));
        for(let i=0;i<24;i++)histogram.push({from:primary.min+i*width,to:primary.min+(i+1)*width,count:counts.get(i)||0});
      }
    }
    const groups=Object.fromEntries(Object.entries(means).map(([name,map])=>[name,[...map.values()].map(item=>({key:item.key,count:item.count,mean:item.sum/item.count}))]));
    return {schema_version:"1.0",symbol:base.symbol,timeframe:base.raw?"TICK":base.minutes,source_type:base.raw?"tick":"candle_head",
      source_files:infos.map(i=>i.file),periods,group,timezone:zone.name,unit:settings.unit||"pips",unitSize:factor,threshold,
      maxGapSeconds:maxGap/1000,summaries,invalid,read,chart:chart.result(),histogram,groups,
      elapsedSeconds:(Date.now()-started)/1000};
  } finally {
    db.close();
    fs.rmSync(workspace,{recursive:true,force:true});
  }
}

module.exports = { analyzeFiles, factorFor, groupKey };
