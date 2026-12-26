const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { ParquetReader } = require("@dsnp/parquetjs");
const { convertFiles, rowText, readRows, sourceInfo } = require("../../src/core/converter/convert");
const { timezone } = require("../../src/core/converter/timezone");
const { rawHeader, rawLine } = require("../../src/core/storage/raw");
const { standardCsv } = require("../../src/core/storage/publish");

async function createFixture(t,symbol="EURUSD") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"dukascopy-convert-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const folder=path.join(root,symbol,"TICK");
  await fs.mkdir(folder,{recursive:true});
  const date=Date.parse("2025-01-31T23:59:00Z");
  const tick=(timestamp,bid)=>({timestamp,bidPrice:bid,askPrice:bid+0.0002,bidVolume:1.5,askVolume:2.5});
  const rows=[tick(date+1234,1.1),tick(date+1234,1.1001),tick(date+61000,1.11)];
  const a=path.join(folder,"2025_01.csv"),b=path.join(folder,"2025_02.csv");
  await fs.writeFile(a,rawHeader+"\r\n"+rows.slice(0,2).map(rawLine).join(""));
  await fs.writeFile(b,rawHeader+"\r\n"+rawLine(rows[2]));
  return {root,files:[a,b],rows};
}

test("IANA, fixed offsets, DST and local daily aggregation use different boundaries",()=>{
  const utc=timezone("UTC"),tokyo=timezone("Asia/Tokyo"),ny=timezone("America/New_York");
  const time=Date.parse("2026-03-08T07:30Z");
  assert.equal(tokyo.parts(time).iso,"2026-03-08T16:30:00.000+09:00");
  assert.equal(ny.parts(time).iso,"2026-03-08T03:30:00.000-04:00");
  assert.equal(ny.parts(Date.parse("2026-03-08T06:30Z")).offsetMinutes,-300);
  assert.equal(timezone("UTC+02:30").parts(time).offsetMinutes,150);
  assert.equal(ny.bucketStart(time,1440),Date.parse("2026-03-08T05:00Z"));
  assert.equal(utc.bucketStart(time,1440),Date.parse("2026-03-08T00:00Z"));
  assert.notEqual(ny.bucketStart(Date.parse("2026-11-01T05:30Z"),60),
    ny.bucketStart(Date.parse("2026-11-01T06:30Z"),60));
});

test("all CSV forms and Parquet preserve timestamp and volume; same-millisecond ticks survive", async t=>{
  const {root,files,rows}=await createFixture(t);
  const result=await convertFiles({outputDirectory:root,files,formats:["raw_tick_csv","standard_csv","ohlcv_csv","mt4_csv","mt5_bar_csv","mt5_tick_csv","parquet"],
    timeframeMinutes:1,timezone:"UTC"});
  assert.deepEqual(result.errors,[]);
  const tickFile=result.files.find(f=>f.format==="mt5_tick_csv"&&f.path.includes("2025_01"));
  const tickLines=(await fs.readFile(tickFile.path,"utf8")).trim().split(/\r?\n/);
  assert.equal(tickLines.length,3);
  assert.ok(tickLines[1].includes("23:59:01.234"));
  assert.ok(tickLines[2].includes("23:59:01.234"));
  const mt5bar=result.files.find(f=>f.format==="mt5_bar_csv"&&f.path.includes("2025_01"));
  assert.match(await fs.readFile(mt5bar.path,"utf8"),/<TICKVOL>,<VOL>,<SPREAD>/);
  const mt4=result.files.find(f=>f.format==="mt4_csv"&&f.path.includes("2025_01"));
  assert.match(await fs.readFile(mt4.path,"utf8"),/^2025\.01\.31,23:59,/);
  const parquet=result.files.find(f=>f.format==="parquet"&&f.path.includes("2025_01"));
  const reader=await ParquetReader.openFile(parquet.path);
  try {
    const cursor=reader.getCursor();
    const first=await cursor.next(),second=await cursor.next();
    assert.equal(Number(first.timestamp),rows[0].timestamp);
    assert.equal(Number(second.timestamp),rows[1].timestamp);
    assert.equal(first.bid_volume,1.5);
    assert.equal(first.timestamp_utc.getTime(),rows[0].timestamp);
  } finally {await reader.close()}
  const info=await sourceInfo(parquet.path);
  const roundtrip=[];
  for await(const row of readRows(info)) roundtrip.push(row);
  assert.deepEqual(roundtrip,rows.slice(0,2));
});

test("local aggregation spanning month boundaries preserves bars and refuses invented tick data",async t=>{
  const {root,files}=await createFixture(t);
  const result=await convertFiles({outputDirectory:root,files,formats:["standard_csv"],timeframeMinutes:1440,
    timezone:"Asia/Tokyo",barBasis:"local"});
  assert.deepEqual(result.errors,[]);
  assert.equal(result.files.length,1);
  assert.equal(result.files[0].record_count,1);
  const bars=(await fs.readFile(result.files[0].path,"utf8")).trim().split(/\r?\n/);
  assert.equal(Number(bars[1].split(",")[0])*1000,Date.parse("2025-01-31T15:00Z"));
  const rejected=await convertFiles({outputDirectory:root,files:[result.files[0].path],formats:["mt5_tick_csv"],timezone:"UTC"});
  assert.equal(rejected.errors.length,1);
  assert.equal(rejected.files.length,0);
});

test("XAUUSD uses the configured point size instead of an assumed FX pip",()=>{
  const candle={time:1738368000,open:2500,high:2501,low:2499,close:2500,bid:2500,ask:2500.12,tick_volume:20,spread:.12};
  assert.match(rowText(candle,"mt5_bar_csv",timezone("UTC"),{pointSize:.01},"XAUUSD"),/,20,0,12\r\n$/);
  assert.throws(()=>rowText(candle,"mt5_bar_csv",timezone("UTC"),{},"XAUUSD"),/ポイント/);
});

test("standard bars can be written to Parquet with UTC timestamp and exact OHLC values",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"dukascopy-bars-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const folder=path.join(root,"USDJPY","M1");await fs.mkdir(folder,{recursive:true});
  const file=path.join(folder,"2025_01.csv");
  const row={time:1738367940,bid:155.123,ask:155.125,open:155.123,high:155.126,low:155.12,close:155.122,tick_volume:10,spread:.002};
  await fs.writeFile(file,standardCsv([row]));
  const result=await convertFiles({outputDirectory:root,files:[file],formats:["parquet"],timezone:"UTC"});
  assert.deepEqual(result.errors,[]);
  const info=await sourceInfo(result.files[0].path);
  const rows=[];
  for await(const entry of readRows(info)) rows.push(entry);
  assert.deepEqual(rows,[row]);
});

test("mixed raw and candle inputs produce compatible mixed formats without spurious errors", async t=>{
  const {root,files}=await createFixture(t);
  const folder=path.join(root,"EURUSD","M1");
  await fs.mkdir(folder,{recursive:true});
  const file=path.join(folder,"2025_01.csv");
  await fs.writeFile(file,standardCsv([{time:1738367940,bid:1.1,ask:1.1002,open:1.1,high:1.1,low:1.1,close:1.1,tick_volume:1,spread:.0002}]));
  const result=await convertFiles({outputDirectory:root,files:[...files,file],formats:["mt5_tick_csv","mt5_bar_csv","parquet"]});
  assert.deepEqual(result.errors,[]);
  assert.ok(result.files.some(item=>item.format==="mt5_tick_csv"));
});
