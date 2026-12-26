const { workerData, parentPort } = require("node:worker_threads");
const { HistoryStore } = require("./core/storage/history");

let store;
try {
  store = new HistoryStore(workerData, { readOnly: true });
  parentPort.postMessage({ rows: store.listFiles() });
} catch (error) {
  parentPort.postMessage({ error: error.message });
} finally {
  store?.close();
  parentPort.close();
}
