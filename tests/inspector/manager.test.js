const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs/promises");
const path=require("node:path");
const os=require("node:os");
const {scanDatasets,planUpdates,updateDatasets,revalidateDatasets,authorizedFile}=require("../../src/core/manager/manager");
const {loadSettings,saveSettings}=require("../../src/core/manager/settings");
const {standardCsv}=require("../../src/core/storage/publish");
const {HistoryStore}=require("../../src/core/storage/history");
const {rawHeader,rawLine}=require("../../src/core/storage/raw");
const day=Date.parse("2025-01-06");
async function rootFixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"dukascopy-manager-test-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));return root;
}
async function bars(root,symbol,frame="M15",name="2025_01.csv"){
  const dir=path.join(root,symbol,frame);await fs.mkdir(dir,{recursive:true});const file=path.join(dir,name);
  await fs.writeFile(file,standardCsv([{time:day/1000,bid:1.1,ask:1.1002,open:1.1,high:1.2,low:1,close:1.11,tick_volume:5,spread:.0002}]));
  return file;
}
test("manager discovers legacy data and indexes changed files only; reports excluded",async t=>{
  const root=await rootFixture(t);
  const original=await bars(root,"EURUSD");await bars(root,"USDJPY","M1");
  await fs.mkdir(path.join(root,"reports"),{recursive:true});await fs.copyFile(original,path.join(root,"reports","data.csv"));
  await fs.writeFile(path.join(root,"not_prices.csv"),"test,test\n1,3\n");
  const first=await scanDatasets({outputDirectory:root,now:day+2*86400000});
  assert.equal(first.datasets.length,2);assert.equal(first.scanned,3);assert.equal(first.datasets[0].status,"UNVERIFIED");
  const again=await scanDatasets({outputDirectory:root});assert.equal(again.scanned,0);assert.equal(again.reused,3);
  await fs.appendFile(original,"\n");const changed=await scanDatasets({outputDirectory:root});assert.equal(changed.scanned,1);assert.equal(changed.reused,2);
  const rebuilt=await scanDatasets({outputDirectory:root,rebuild:true});assert.equal(rebuilt.scanned,3);
  assert.throws(()=>authorizedFile(root,path.join(root,"..","other.csv")));
  const root2=await rootFixture(t);assert.equal((await scanDatasets({outputDirectory:root2})).datasets.length,0);
});
test("update planning uses one job per symbol, preserves partial failures and reuses cached hours",async t=>{
  const root=await rootFixture(t),first=await bars(root,"EURUSD","M15"),second=await bars(root,"EURUSD","M1");
  await bars(root,"USDJPY");
  const store=new HistoryStore(root);const hour=3600000;
  try{store.saveHour("EURUSD",{from:day,to:day+hour,ticks:[],category:"provider_empty",source:"fixture"});}finally{store.close();}
  const indexed=await scanDatasets({outputDirectory:root,now:day+2*86400000+hour});
  const jobs=planUpdates(indexed.datasets,root,day+2*86400000+hour);
  assert.equal(jobs.length,2);assert.deepEqual(jobs[0].timeframes.sort((a,b)=>a-b),[1,15]);assert.equal(jobs[0].reusableHours,1);
  let requested=0;
  async function* source(symbol,from,to){
    for(let cursor=+from;cursor<+to;cursor+=hour){
      requested++;
      if(symbol==="usdjpy"){yield {from:cursor,to:cursor+hour,ticks:[],source:"fixture",category:"download_failed",detail:"test"};continue;}
      yield {from:cursor,to:cursor+hour,ticks:[{timestamp:cursor+1,bidPrice:1.1,askPrice:1.1002,bidVolume:1,askVolume:1}],source:"fixture"};
    }
  }
  const result=await updateDatasets({jobs,settings:{qualityCheck:true,generateReport:true}},()=>{},undefined,{fetchTickBatches:source});
  assert.equal(result.results.length,2);assert.ok(result.results.some(row=>row.status==="Failed"||row.status==="Completed with Warnings"));
  assert.equal(requested,95);
  const after=await scanDatasets({outputDirectory:root,now:day+2*86400000+hour});
  assert.ok(after.datasets.some(row=>row.symbol==="USDJPY"&&row.status==="FAILED"));
  assert.ok(after.datasets.some(row=>row.symbol==="EURUSD"&&row.verifiedEnd===day+2*86400000));
  await fs.access(first);await fs.access(second);
  const abort=new AbortController();abort.abort();
  assert.equal((await updateDatasets({jobs},()=>{},abort.signal)).canceled,true);
});
test("offline revalidation records report, invalidates report when file changes, and missing managed files differ from deleted records",async t=>{
  const root=await rootFixture(t),file=await bars(root,"EURUSD");
  const initial=await scanDatasets({outputDirectory:root});
  const result=await revalidateDatasets({outputDirectory:root,datasets:initial.datasets});
  assert.equal(result.results.length,1);await fs.access(result.results[0].reportPath);
  const after=await scanDatasets({outputDirectory:root});
  assert.equal(after.datasets[0].report,result.results[0].reportPath);assert.ok(after.datasets[0].missing>0);
  await fs.appendFile(file,"\n");
  // Whitespace change changes checksum and must invalidate the previous report.
  const changed=await scanDatasets({outputDirectory:root});assert.equal(changed.datasets[0].report,null);
  const store=new HistoryStore(root);
  try{store.recordFile({file_path:path.relative(root,file),symbol:"EURUSD",timeframe:"M15",download_status:"COMPLETE",checksum:"fixture"});}finally{store.close();}
  await fs.unlink(file);const lost=await scanDatasets({outputDirectory:root});assert.equal(lost.datasets[0].status,"INCONSISTENT");
  const update=new HistoryStore(root);try{update.db.prepare("UPDATE files SET download_status='DELETED'").run();}finally{update.close();}
  assert.equal((await scanDatasets({outputDirectory:root})).datasets.length,0);
});
test("settings migrate old schema, round-trip validated values and limit retry policy",async t=>{
  const root=await rootFixture(t),file=path.join(root,"settings.json");
  assert.equal(loadSettings(file).schema_version,1);
  const config=saveSettings(file,{schema_version:0,outputDirectory:root,timeframes:[15,7,15],favorites:["eurusd","../x"],retries:99,connections:10,timezone:"Asia/Tokyo",qualityCheck:false});
  assert.equal(config.schema_version,1);assert.deepEqual(config.timeframes,[15,7]);assert.deepEqual(config.favorites,["eurusd"]);assert.equal(config.retries,4);assert.equal(config.connections,1);assert.deepEqual(loadSettings(file),config);
});
