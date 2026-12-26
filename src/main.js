const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, Menu } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { Worker } = require("node:worker_threads");
const { instrumentMetaData } = require("dukascopy-node");
const active = new Map();
const allowedPaths = new Map();
const selectedRoots = new Map();
const selectedFiles = new Map();
const managerStates = new Map();
const pendingUpdates = new Map();
const themeModes = ["system", "light", "dark"];
let themeMode = "system";

function themeFile() {
  return path.join(app.getPath("userData"), "appearance.json");
}

function loadTheme() {
  try {
    const saved = JSON.parse(fs.readFileSync(themeFile(), "utf8")).theme;
    if (themeModes.includes(saved)) themeMode = saved;
  } catch {}
  nativeTheme.themeSource = themeMode;
}

function createWindow() {
  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 760,
    minWidth: 420,
    minHeight: 500,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#101722" : "#eef2f7",

    webPreferences: {
      preload: path.join(__dirname, "preload.js"),

      // HTML側からNode.jsを直接触らせない
      nodeIntegration: false,

      // preloadと画面を分離する
      contextIsolation: true,
    },
  });

  mainWindow.loadFile("renderer/index.html");
}

app.whenReady().then(() => {
  loadTheme();
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "ファイル", submenu: [{ role: "quit", label: "終了" }] },
    { label: "編集", submenu: [
      { role: "undo", label: "元に戻す" }, { role: "redo", label: "やり直す" },
      { type: "separator" }, { role: "cut", label: "切り取り" },
      { role: "copy", label: "コピー" }, { role: "paste", label: "貼り付け" },
      { role: "selectAll", label: "すべて選択" }
    ] },
    { label: "表示", submenu: [
      { role: "resetZoom", label: "標準サイズ" }, { role: "zoomIn", label: "拡大" },
      { role: "zoomOut", label: "縮小" }, { role: "togglefullscreen", label: "全画面表示" }
    ] }
  ]));
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

/**
 * 保存先フォルダを選択する
 */
ipcMain.handle("select-output-directory", async event => {
  const result = await dialog.showOpenDialog({
    title: "保存先フォルダを選択",
    buttonLabel: "選択",
    properties: ["openDirectory", "createDirectory"],
  });

  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }

  selectedRoots.set(event.sender.id, fs.realpathSync(result.filePaths[0]));
  managerStates.delete(event.sender.id);
  pendingUpdates.delete(event.sender.id);
  return selectedRoots.get(event.sender.id);
});

ipcMain.handle("get-theme", () => themeMode);
ipcMain.handle("set-theme", (_event, theme) => {
  if (!themeModes.includes(theme)) return;
  themeMode = theme;
  nativeTheme.themeSource = theme;
  fs.mkdirSync(app.getPath("userData"), { recursive: true });
  fs.writeFileSync(themeFile(), JSON.stringify({ theme }), "utf8");
});

/**
 * Renderer側からダウンロード要求を受け取る
 */
ipcMain.handle("download-data", async (event, options) => {
  const sender = event.sender;
  try {
    validateDownloadOptions(options);
    if(options.retries===undefined){try{options.retries=storedSettings().retries;}catch{options.retries=2;}}
    if (active.has(sender.id)) throw new Error("ダウンロードはすでに実行中です。");
    if (options.force === true) {
      const confirmation = await dialog.showMessageBox(BrowserWindow.fromWebContents(sender), {
        type: "warning", title: "強制再ダウンロード",
        message: "保存済みのデータを再取得しますか？",
        detail: options.instruments.join(", ") + "\n" + options.from + " ～ " + options.to +
          "\n時間足：" + (options.timeframes || [options.timeframeMinutes]).join(", ") + "分" +
          (options.saveRawTicks ? " ＋ 生Tick" : "") + "\n保存先：" + options.outputDirectory,
        buttons: ["キャンセル", "再取得する"], defaultId: 0, cancelId: 0
      });
      if (confirmation.response !== 1) return { success: false, error: "強制再ダウンロードを取りやめました。" };
    }
    selectedRoots.set(sender.id, options.outputDirectory);
    const worker = new Worker(path.join(__dirname, "downloadWorker.js"), { workerData: options });
    active.set(sender.id, worker);
    const result = await new Promise((resolve, reject) => {
      let outcome, failure;
      worker.on("message", ({ progress, result, error }) => {
        if (progress && !sender.isDestroyed()) sender.send("download-progress", progress);
        if (result) outcome=result;
        if (error) failure=new Error(error);
      });
      worker.once("error", error=>{failure=error;});
      worker.once("exit", code => {
        active.delete(sender.id);
        if(failure||code||outcome===undefined)reject(failure||new Error("処理が終了しました（終了コード " + code + "）"));
        else resolve(outcome);
      });
    });
    registerPaths(event, [result.outputDirectory, result.reportPath, result.reportDirectory,
      ...(result.instrumentResults || []).flatMap(item => item.outputFiles || []),
      ...(result.conversion?.files || []).map(item => item.path)]);
    if (options.autoOpenReport && result.reportPath && !sender.isDestroyed()) await shell.openPath(result.reportPath);

    return {
      success: true,
      result,
    };
  } catch (error) {
    console.error(error);

    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

ipcMain.handle("cancel-download", event => {
  active.get(event.sender.id)?.postMessage("cancel");
});

ipcMain.handle("pause-download", event => {
  active.get(event.sender.id)?.postMessage("pause");
});

ipcMain.handle("resume-download", event => {
  active.get(event.sender.id)?.postMessage("resume");
});

ipcMain.handle("select-conversion-files", async event => {
  const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
    title:"変換元データを選択", properties:["openFile","multiSelections"],
    filters:[{name:"CSV / Parquet",extensions:["csv","parquet"]}]
  });
  if (result.canceled) return [];
  const paths = result.filePaths.map(file => fs.realpathSync(file));
  selectedFiles.set(event.sender.id, new Set([...(selectedFiles.get(event.sender.id) || []), ...paths]));
  return paths;
});

async function runOperation(event, operation, options) {
  const sender = event.sender;
  if (active.has(sender.id)) throw new Error("別の処理が実行中です。");
  const worker = new Worker(path.join(__dirname,"operationWorker.js"),{workerData:{operation,options}});
  active.set(sender.id,worker);
  return new Promise((resolve,reject)=>{
    let outcome, failure;
    worker.on("message",({progress,result,error})=>{
      if (progress && !sender.isDestroyed()) sender.send("download-progress",progress);
      if (result) outcome=result;
      if (error) failure=new Error(error);
    });
    worker.once("error",error=>{failure=error;});
    worker.once("exit",code=>{
      active.delete(sender.id);
      if(failure||code||outcome===undefined)reject(failure||new Error("処理が終了しました ("+code+")"));
      else resolve(outcome);
    });
  });
}

ipcMain.handle("convert-files", async (event, options) => {
  const root = selectedRoots.get(event.sender.id);
  if (!root) throw new Error("保存先を選択してください。");
  fileSelection(event,options?.files);
  const result = await runOperation(event,"convert",{...options,outputDirectory:root});
  const paths = allowedPaths.get(event.sender.id) || new Set();
  paths.add(root);
  for (const file of result.files) paths.add(file.path);
  allowedPaths.set(event.sender.id, paths);
  return result;
});

function fileSelection(event, files) {
  const selected = selectedFiles.get(event.sender.id), authorized = allowedPaths.get(event.sender.id);
  if (!Array.isArray(files) || !files.length || files.some(file =>
    typeof file !== "string" || (!selected?.has(file) && !authorized?.has(file)) || !fs.statSync(file).isFile())) {
    throw new Error("対象ファイルを選択してください。");
  }
  return files;
}

ipcMain.handle("analyze-files", (event, options) => {
  fileSelection(event, options?.files);
  return runOperation(event, "analyze", options);
});

ipcMain.handle("export-analysis", async (event, options) => {
  const formats = {csv:"CSV", json:"JSON", html:"HTML", png:"PNG"};
  const { format, content } = options || {};
  if (!Object.hasOwn(formats,format) || typeof content !== "string" || content.length > 100000000) throw new Error("出力データが不正です。");
  const data = format === "png" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
  if(format === "png" && data.subarray(0,8).toString("hex") !== "89504e470d0a1a0a") throw new Error("画像形式が不正です。");
  const result = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), {
    title:"分析結果の保存", defaultPath:"analysis."+format, filters:[{name:formats[format],extensions:[format]}]
  });
  if (result.canceled || !result.filePath) return null;
  const temp = result.filePath + "." + require("node:crypto").randomUUID() + ".tmp";
  try { fs.writeFileSync(temp,data,{flag:"wx"}); fs.renameSync(temp,result.filePath); }
  finally { if(fs.existsSync(temp)) fs.unlinkSync(temp); }
  return result.filePath;
});

const settingsModule = require("./core/manager/settings");
const settingsPath = () => path.join(app.getPath("userData"), "settings.json");
function storedSettings() {return settingsModule.loadSettings(settingsPath());}
ipcMain.handle("get-settings", event => {
  const config=storedSettings();
  if(config.outputDirectory&&fs.existsSync(config.outputDirectory)&&fs.statSync(config.outputDirectory).isDirectory()){
    selectedRoots.set(event.sender.id,fs.realpathSync(config.outputDirectory));
  }
  return config;
});
ipcMain.handle("save-settings", (event,input)=>{
  if(input?.outputDirectory&&path.resolve(input.outputDirectory)!==selectedRoots.get(event.sender.id))throw new Error("保存先は参照ボタンから選択してください。");
  return settingsModule.saveSettings(settingsPath(),input);
});
function managerRoot(event){
  const root=selectedRoots.get(event.sender.id);
  if(!root||!fs.existsSync(root)||!fs.statSync(root).isDirectory())throw new Error("保存先を選択してください。");
  return fs.realpathSync(root);
}
function registerPaths(event,paths){
  const allowed=allowedPaths.get(event.sender.id)||new Set();
  for(const target of paths.filter(Boolean))allowed.add(target);
  allowedPaths.set(event.sender.id,allowed);
}
function managerSelection(event,keys){
  const state=managerStates.get(event.sender.id);
  if(!state||state.root!==managerRoot(event)||!Array.isArray(keys)||!keys.length)throw new Error("管理データを選択してください。");
  const datasets=keys.map(key=>state.datasets.find(item=>item.key===key));
  if(datasets.some(item=>!item))throw new Error("選択したデータが見つかりません。再読込してください。");
  return datasets;
}
ipcMain.handle("scan-datasets",async(event,rebuild=false)=>{
  const root=managerRoot(event);
  const result=await runOperation(event,"scan",{outputDirectory:root,rebuild:rebuild===true});
  managerStates.set(event.sender.id,result);
  pendingUpdates.delete(event.sender.id);
  registerPaths(event,[root,...result.datasets.flatMap(item=>[...item.paths,...item.paths.map(file=>path.dirname(file)),item.report])]);
  return result;
});
ipcMain.handle("plan-updates",(event,keys)=>{
  const datasets=managerSelection(event,keys),root=managerRoot(event);
  const jobs=require("./core/manager/manager").planUpdates(datasets,root);
  pendingUpdates.set(event.sender.id,{root,jobs,keys:[...keys]});
  return jobs;
});
ipcMain.handle("update-datasets",async event=>{
  const plan=pendingUpdates.get(event.sender.id);
  if(!plan||plan.root!==managerRoot(event)||!plan.jobs.length)throw new Error("更新内容を確認してください。");
  managerSelection(event,plan.keys);
  pendingUpdates.delete(event.sender.id);
  const config=storedSettings();
  const result=await runOperation(event,"update",{jobs:plan.jobs,settings:{...config,conversionOptions:{timezone:config.timezone},reportTheme:themeMode}});
  registerPaths(event,result.results.map(item=>item.reportPath));
  return result;
});
ipcMain.handle("revalidate-datasets",async(event,keys)=>{
  const datasets=managerSelection(event,keys);
  const outputDirectory=managerRoot(event);
  const {authorizedFile}=require("./core/manager/manager");
  for(const item of datasets)for(const file of item.paths)authorizedFile(outputDirectory,file);
  const result=await runOperation(event,"revalidate",{datasets,outputDirectory,reportTheme:themeMode});
  registerPaths(event,result.results.map(item=>item.reportPath));
  return result;
});
ipcMain.handle("trash-datasets",async(event,keys)=>{
  if(active.has(event.sender.id))throw new Error("処理中は削除できません。");
  const datasets=managerSelection(event,keys),root=managerRoot(event);
  const {authorizedFile}=require("./core/manager/manager");
  const files=[...new Set(datasets.flatMap(item=>item.paths))].map(file=>{
    const target=authorizedFile(root,file),stat=fs.statSync(target);
    return {target,size:stat.size,mtime:stat.mtimeMs};
  });
  if(!files.length)return {deleted:0,errors:[]};
  const confirm=await dialog.showMessageBox(BrowserWindow.fromWebContents(event.sender),{
    type:"warning",title:"データをごみ箱に移動",message:files.length+"ファイルを削除しますか？",
    detail:"容量 "+files.reduce((n,f)=>n+f.size,0).toLocaleString("ja-JP")+" bytes\n"+files.map(f=>f.target+" ("+f.size.toLocaleString("ja-JP")+" bytes)").join("\n"),
    buttons:["キャンセル","ごみ箱へ移動"],cancelId:0,defaultId:0
  });
  if(confirm.response!==1)return {deleted:0,errors:[]};
  if(active.has(event.sender.id)||root!==managerRoot(event))throw new Error("保存先または処理状況が変わりました。");
  const {HistoryStore}=require("./core/storage/history");
  const store=new HistoryStore(root);let deleted=0;const errors=[];
  try{
    for(const file of files){
      try{
        const stat=fs.statSync(authorizedFile(root,file.target));
        if(stat.size!==file.size||stat.mtimeMs!==file.mtime)throw new Error("確認後にファイルが変更されました。");
        await shell.trashItem(file.target);deleted++;
        const relative=path.relative(root,file.target);
        store.db.prepare("UPDATE files SET download_status='DELETED',quality_status='UNKNOWN' WHERE file_path IN (?,?)").run(relative,relative.replaceAll("\\","/"));
        store.db.prepare("DELETE FROM scan_index WHERE file_path=?").run(relative);
        allowedPaths.get(event.sender.id)?.delete(file.target);
      }catch(error){errors.push({file:file.target,error:error.message});}
    }
  }finally{store.close();}
  managerStates.delete(event.sender.id);pendingUpdates.delete(event.sender.id);
  return {deleted,errors};
});

ipcMain.handle("list-history", async event => {
  const root = selectedRoots.get(event.sender.id);
  if (!root || !fs.existsSync(path.join(root, ".dukascopy", "history.sqlite"))) return [];
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, "historyWorker.js"), { workerData: root });
    worker.once("message", value => value.error ? reject(new Error(value.error)) : resolve(value.rows));
    worker.once("error", reject);
    worker.once("exit", code => { if (code) reject(new Error("履歴の読み込みに失敗しました。")); });
  });
});

ipcMain.handle("storage-info", event => {
  const root = selectedRoots.get(event.sender.id);
  if (!root || !fs.existsSync(root)) return null;
  const stat = fs.statfsSync(root);
  return { freeBytes: stat.bavail * stat.bsize };
});

ipcMain.handle("open-output", async (event, target) => {
  if (!allowedPaths.get(event.sender.id)?.has(target)) throw new Error("保存先が見つかりません。");
  const error = await shell.openPath(target);
  if (error) throw new Error(error);
});

function validateDownloadOptions(options) {
  if (options?.timeframes !== undefined && (!Array.isArray(options.timeframes) ||
      options.timeframes.some(value => !Number.isSafeInteger(value) || value <= 0 || value > 525600))) {
    throw new Error("時間足の指定が不正です。");
  }
  if (!options) {
    throw new Error(
      "ダウンロード条件がありません。"
    );
  }

  if (
    !Array.isArray(options.instruments) ||
    options.instruments.length === 0
  ) {
    throw new Error(
      "通貨ペアを1つ以上選択してください。"
    );
  }

  for (const instrument of options.instruments) {
    if (
      typeof instrument !== "string" ||
      !/^[a-z0-9_-]+$/i.test(instrument.trim()) ||
      !Object.hasOwn(instrumentMetaData, instrument.trim().toLowerCase())
    ) {
      throw new Error(
        "不正な通貨ペアが含まれています。"
      );
    }
  }

  if (!options.from || !options.to) {
    throw new Error(
      "開始日と終了日を入力してください。"
    );
  }

  if (options.from > options.to) {
    throw new Error(
      "開始日は終了日以前にしてください。"
    );
  }

  if (
    !Number.isInteger(
      options.timeframeMinutes
    )
  ) {
    throw new Error(
      "時間足は整数で指定してください。"
    );
  }

  if (
    options.timeframeMinutes <= 0
  ) {
    throw new Error(
      "時間足は1以上にしてください。"
    );
  }

  if (
    typeof options.outputDirectory !== "string" ||
    !path.isAbsolute(options.outputDirectory) ||
    options.outputDirectory.includes("\0")
  ) {
    throw new Error(
      "保存先フォルダを選択してください。"
    );
  }
}
