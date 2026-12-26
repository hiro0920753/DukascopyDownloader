const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { downloadAndSave } = require("../../src/downloader");
const { aggregateTicks } = require("../../src/candle");
const { readRaw } = require("../../src/core/storage/raw");
const { parseStandardCsv } = require("../../src/core/storage/publish");

const hour = 3600000;
async function root(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dukascopy-raw-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function ticksAt(start) {
  return [
    {timestamp:start+1000,bidPrice:1.1,askPrice:1.1002,bidVolume:1.25,askVolume:2},
    {timestamp:start+1000,bidPrice:1.1,askPrice:1.1002,bidVolume:1.25,askVolume:2},
    {timestamp:start+1000,bidPrice:1.1001,askPrice:1.1003,bidVolume:3,askVolume:4},
    {timestamp:start+hour-1000,bidPrice:1.09,askPrice:1.1,bidVolume:1,askVolume:1}
  ];
}

function source(counter) {
  return async function* (symbol, from, to) {
    for (let start = +from; start < +to; start += hour) {
      counter.push(start);
      yield { from: start, to: start+hour, ticks: ticksAt(start), source: "fixture" };
    }
  };
}

function opts(dir, extra={}) {
  return { instruments:["eurusd"],from:"2025-01-31",to:"2025-02-01",timeframeMinutes:15,
    outputDirectory:dir,qualityCheck:false,...extra };
}

async function readBars(dir, timeframe) {
  const folder = path.join(dir,"EURUSD",timeframe);
  const files = (await fs.readdir(folder)).filter(n=>n.endsWith(".csv")).sort();
  const bars=[];
  for(const file of files) bars.push(...parseStandardCsv(await fs.readFile(path.join(folder,file),"utf8")));
  return bars.sort((a,b)=>a.time-b.time);
}

test("raw output preserves exact duplicates and order; multiple frames reuse a single fetch and match independent generation", async t => {
  const dir = await root(t), counter=[];
  const result = await downloadAndSave(opts(dir,{timeframes:[1,15,60,1440],saveRawTicks:true}),undefined,{fetchTickBatches:source(counter)});
  assert.equal(counter.length,48);
  assert.equal(result.totalRawTickCount,192);
  const rows=[];
  for(const month of ["2025_01.csv","2025_02.csv"]) for await(const row of readRaw(path.join(dir,"EURUSD","TICK",month))) rows.push(row);
  const original = counter.flatMap(ticksAt);
  assert.deepEqual(rows,original);
  for(const [timeframe,minutes] of [["M1",1],["M15",15],["H1",60],["D1",1440]]) {
    assert.deepEqual(await readBars(dir,timeframe),aggregateTicks(original,minutes));
  }
  const offline = await downloadAndSave(opts(dir,{timeframes:[5,30],localOnly:true}),undefined,{fetchTickBatches:()=>{throw Error("network used")}});
  assert.equal(offline.fetchedHours,0);
  assert.deepEqual(await readBars(dir,"M5"),aggregateTicks(original,5));
});

test("arbitrary seven-minute bars cross both hourly and monthly boundaries without duplicates", async t => {
  const dir=await root(t), counter=[];
  const result=await downloadAndSave(opts(dir,{timeframeMinutes:7,timeframes:[7]}),undefined,{fetchTickBatches:source(counter)});
  const actual=await readBars(dir,"M7");
  assert.deepEqual(actual,aggregateTicks(counter.flatMap(ticksAt),7));
  assert.equal(new Set(actual.map(row=>row.time)).size,actual.length);
  assert.equal(result.totalCandleCount,actual.length);
});

test("standalone raw CSV is usable offline without inventing verified coverage", async t => {
  const original=await root(t), imported=await root(t);
  await downloadAndSave(opts(original,{saveRawTicks:true,generateCandles:false}),undefined,{fetchTickBatches:source([])});
  await fs.mkdir(path.join(imported,"EURUSD","TICK"),{recursive:true});
  for(const file of ["2025_01.csv","2025_02.csv"]) await fs.copyFile(path.join(original,"EURUSD","TICK",file),path.join(imported,"EURUSD","TICK",file));
  const result=await downloadAndSave(opts(imported,{timeframes:[15],localOnly:true}),undefined,{fetchTickBatches:()=>{throw Error("network used")}});
  assert.equal(result.fetchedHours,0);
  assert.ok(result.totalCandleCount>0);
  const expected = await readBars(imported,"M15");
  const rows=[];
  for(const file of ["2025_01.csv","2025_02.csv"]) for await(const r of readRaw(path.join(imported,"EURUSD","TICK",file))) rows.push(r);
  assert.deepEqual(expected,aggregateTicks(rows,15));
});
