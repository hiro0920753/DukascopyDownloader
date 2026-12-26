const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs/promises");
const path=require("node:path");
const os=require("node:os");
const {analyzeFiles}=require("../../src/core/analysis/analyze");
const {rawHeader,rawLine}=require("../../src/core/storage/raw");
const {standardCsv}=require("../../src/core/storage/publish");
const approx=(a,b)=>assert.ok(Math.abs(a-b)<1e-8,a+" != "+b);
async function fixture(t,raw=true,rows) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"dukascopy-analysis-test-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dir=path.join(root,"EURUSD",raw?"TICK":"M1");
  await fs.mkdir(dir,{recursive:true});
  const file=path.join(dir,"2025_01.csv");
  await fs.writeFile(file,raw?rawHeader+"\n"+rows.map(rawLine).join(""):standardCsv(rows));
  return file;
}
const start=Date.parse("2025-01-06T00:00Z");
function tick(offset,spread){return {timestamp:start+offset*1000,bidPrice:1,askPrice:1+spread*.0001,bidVolume:1,askVolume:2};}
test("exact statistics and duration weights from full raw Tick samples",async t=>{
  const file=await fixture(t,true,[tick(0,1),tick(10,2),tick(30,3),tick(70,4)]);
  const result=await analyzeFiles({files:[file],from:"2025-01-06",to:"2025-01-06",unit:"points",unitSize:.0001,threshold:2.1,group:"hour",timezone:"Asia/Tokyo"});
  const row=result.summaries[0];
  assert.equal(row.count,4);approx(row.mean,2.5);approx(row.median,2.5);approx(row.p90,3.7);approx(row.stddev,Math.sqrt(1.25));
  assert.equal(row.exceedCount,2);assert.equal(row.exceedSeconds,40);approx(row.weightedMean,170/70);assert.equal(row.weightSeconds,70);
  assert.equal(result.summaries[1].group,"09");assert.equal(result.histogram.reduce((n,b)=>n+b.count,0),4);
  approx(result.chart[0].spreadMax,4);
});
test("duplicates preserved, gaps excluded, comparison and spread spike retained",async t=>{
  const file=await fixture(t,true,[tick(0,1),tick(0,2),tick(1,50),tick(400,1),tick(86400,3)]);
  const data=await analyzeFiles({files:[file],from:"2025-01-06",to:"2025-01-06",compareFrom:"2025-01-07",compareTo:"2025-01-07",maxGapSeconds:60});
  const primary=data.summaries.find(row=>row.period===0),other=data.summaries.find(row=>row.period===1);
  assert.equal(primary.count,4);assert.equal(primary.weightSeconds,1);approx(primary.weightedMean,2);approx(primary.max,50);assert.equal(other.count,1);
  approx(data.chart[0].spreadMax,50);
});
test("candle head statistics are identified and no time weights are invented",async t=>{
  const file=await fixture(t,false,[{time:start/1000,bid:1,ask:1.0001,open:1,high:1.02,low:.99,close:1.01,tick_volume:12,spread:.0001}]);
  const result=await analyzeFiles({files:[file],from:"2025-01-06",to:"2025-01-06"});
  assert.equal(result.source_type,"candle_head");assert.equal(result.summaries[0].weightedMean,null);assert.equal(result.chart[0].volume,12);assert.equal(result.chart[0].bidHigh,1.02);
});
