const { workerData, parentPort } = require("node:worker_threads");
const controller = new AbortController();
parentPort.on("message", message => { if (message === "cancel") controller.abort(); });

async function run() {
  const { operation, options } = workerData;
  const progress = value => parentPort.postMessage({ progress: value });
  if (operation === "convert") {
    const { convertFiles } = require("./core/converter/convert");
    return convertFiles(options, progress, controller.signal);
  }
  if (operation === "analyze") return require("./core/analysis/analyze").analyzeFiles(options, progress, controller.signal);
  if (["scan","update","revalidate"].includes(operation)) {
    const manager=require("./core/manager/manager");
    const method={scan:"scanDatasets",update:"updateDatasets",revalidate:"revalidateDatasets"}[operation];
    return manager[method](options,progress,controller.signal);
  }
  throw new Error("未対応の操作です。");
}
run().then(result => parentPort.postMessage({result}))
  .catch(error => parentPort.postMessage({error:error.message || String(error)}))
  .finally(()=>parentPort.close());
