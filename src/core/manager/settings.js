const fs=require("node:fs");
const path=require("node:path");
const {randomUUID}=require("node:crypto");
const {instrumentMetaData}=require("dukascopy-node");
const {timezone}=require("../converter/timezone");
const defaults={schema_version:1,outputDirectory:"",favorites:["eurusd","usdjpy"],timeframes:[15],outputFormats:[],
  saveRawTicks:false,timezone:"UTC",pipSize:null,qualityCheck:true,generateReport:true,autoOpenReport:true,retries:2,connections:1};
const permittedFormats=new Set(["standard_csv","raw_tick_csv","ohlcv_csv","mt4_csv","mt5_bar_csv","mt5_tick_csv","parquet"]);
function normalize(input={}) {
  if(input.schema_version!==undefined&&![0,1].includes(input.schema_version))throw new Error("未対応の設定バージョンです。");
  const config={...defaults,...input,schema_version:1};
  config.outputDirectory=typeof config.outputDirectory==="string"&&path.isAbsolute(config.outputDirectory)?config.outputDirectory:"";
  config.favorites=[...new Set((Array.isArray(config.favorites)?config.favorites:defaults.favorites).filter(v=>typeof v==="string"&&Object.hasOwn(instrumentMetaData,v)))];
  config.timeframes=[...new Set((Array.isArray(config.timeframes)?config.timeframes:defaults.timeframes).filter(v=>Number.isSafeInteger(v)&&v>0&&v<=525600))];
  if(!config.timeframes.length)config.timeframes=[15];
  config.outputFormats=[...new Set((Array.isArray(config.outputFormats)?config.outputFormats:[]).filter(v=>permittedFormats.has(v)))];
  try{timezone(config.timezone);}catch{config.timezone="UTC";}
  config.pipSize=Number.isFinite(Number(config.pipSize))&&Number(config.pipSize)>0?Number(config.pipSize):null;
  config.retries=Math.min(4,Math.max(0,Number.isSafeInteger(config.retries)?config.retries:2));
  config.connections=1;
  for(const key of ["saveRawTicks","qualityCheck","generateReport","autoOpenReport"])config[key]=config[key]===true;
  return Object.fromEntries(Object.keys(defaults).map(key=>[key,config[key]]));
}
function loadSettings(file) {
  try{return normalize(JSON.parse(fs.readFileSync(file,"utf8")));}
  catch(error){if(error.code==="ENOENT")return normalize();throw error;}
}
function saveSettings(file,input) {
  const config=normalize(input);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const temp=file+"."+randomUUID()+".tmp";
  try{fs.writeFileSync(temp,JSON.stringify(config,null,2),{flag:"wx"});fs.renameSync(temp,file);}
  finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
  return config;
}
module.exports={defaults,normalize,loadSettings,saveSettings};
