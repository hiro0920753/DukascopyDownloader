const { parentPort, workerData } = require("node:worker_threads");
const { downloadAndSave } = require("./downloader");
const { PauseGate } = require("./core/pause");

const controller = new AbortController();
const pause = new PauseGate(() => parentPort.postMessage({ progress: { stage: "Paused", message: "一時停止中" } }));
parentPort.on("message", message => {
  if (message === "cancel") controller.abort();
  if (message === "pause") pause.pause();
  if (message === "resume") {
    pause.resume();
    parentPort.postMessage({ progress: { stage: "Downloading", message: "取得を再開します。" } });
  }
});

downloadAndSave(workerData, progress => parentPort.postMessage({ progress }), { signal: controller.signal, pause })
  .then(result => parentPort.postMessage({ result }))
  .catch(error => parentPort.postMessage({ error: error.message || String(error) }))
  .finally(() => parentPort.close());
