const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { downloadAndSave } = require("../../src/downloader");
const { HistoryStore } = require("../../src/core/storage/history");
const { PauseGate } = require("../../src/core/pause");
const { createCsv } = require("../../src/downloader");
const { aggregateTicks } = require("../../src/candle");
const hour = 3600000;

async function temp(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dukascopy-history-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

function options(root, from = "2025-01-06", to = from, extra = {}) {
  return { instruments: ["eurusd"], from, to, timeframeMinutes: 60, outputDirectory: root, qualityCheck: false, ...extra };
}

function fixture(requests, controller, stopAfter = Infinity) {
  return async function* (symbol, from, to) {
    for (let time = +from; time < +to; time += hour) {
      requests.push(time);
      yield { from: time, to: time + hour, source: "fixture",
        ticks: [{ timestamp: time + 1000, bidPrice: 1.1, askPrice: 1.1002, bidVolume: 1, askVolume: 2 }] };
      if (requests.length >= stopAfter) { controller.abort(); return; }
    }
  };
}

test("cancel in the middle of a month, restart, reuse verified intervals and compare exact CSV", async t => {
  const root = await temp(t), fresh = await temp(t);
  const controller = new AbortController();
  const first = [], second = [], all = [];
  const paused = await downloadAndSave(options(root), undefined, {
    fetchTickBatches: fixture(first, controller, 5), signal: controller.signal
  });
  assert.equal(paused.status, "Canceled");
  const resumed = await downloadAndSave(options(root), undefined, { fetchTickBatches: fixture(second) });
  const reference = await downloadAndSave(options(fresh), undefined, { fetchTickBatches: fixture(all) });
  assert.equal(first.length, 5);
  assert.equal(second.length, 19);
  assert.equal(resumed.reusedHours, 5);
  assert.equal(await fs.readFile(resumed.instrumentResults[0].outputFiles[0], "utf8"),
    await fs.readFile(reference.instrumentResults[0].outputFiles[0], "utf8"));
  const third = [];
  await downloadAndSave(options(root), undefined, { fetchTickBatches: fixture(third) });
  assert.equal(third.length, 0);
});

test("partial overlap and both date extensions preserve the entire month", async t => {
  const root = await temp(t);
  for (const [from, to, expected] of [
    ["2025-01-07", "2025-01-09", 72],
    ["2025-01-08", "2025-01-10", 24],
    ["2025-01-06", "2025-01-08", 24]
  ]) {
    const requests = [];
    await downloadAndSave(options(root, from, to), undefined, { fetchTickBatches: fixture(requests) });
    assert.equal(requests.length, expected);
  }
  const csv = await fs.readFile(path.join(root, "EURUSD", "H1", "2025_01.csv"), "utf8");
  assert.equal(csv.trim().split(/\r?\n/).length - 1, 120);
});

test("legacy CSV is preserved outside the new requested span; corrupt managed CSV is restored from cache", async t => {
  const root = await temp(t);
  const folder = path.join(root, "EURUSD", "H1");
  await fs.mkdir(folder, { recursive: true });
  const file = path.join(folder, "2025_01.csv");
  const oldTime = Date.parse("2025-01-05T00:00Z");
  const legacy = createCsv(aggregateTicks([{ timestamp: oldTime, bidPrice: 1.2, askPrice: 1.21 }], 60));
  await fs.writeFile(file, legacy);
  await downloadAndSave(options(root), undefined, { fetchTickBatches: fixture([]) });
  assert.match(await fs.readFile(file, "utf8"), new RegExp(String(oldTime / 1000)));
  const other = await temp(t);
  await downloadAndSave(options(other), undefined, { fetchTickBatches: fixture([]) });
  const managed = path.join(other, "EURUSD", "H1", "2025_01.csv");
  const expected = await fs.readFile(managed);
  await fs.writeFile(managed, "broken");
  const requests = [];
  await downloadAndSave(options(other), undefined, { fetchTickBatches: fixture(requests) });
  assert.deepEqual(await fs.readFile(managed), expected);
  assert.equal(requests.length, 0);
  await fs.unlink(managed);
  await downloadAndSave(options(other), undefined, { fetchTickBatches: fixture(requests) });
  assert.deepEqual(await fs.readFile(managed), expected);
});

test("failed hour is fetched again; invalid cache checksum is repaired; publication failure preserves original", async t => {
  const root = await temp(t);
  const from = Date.parse("2025-01-06");
  async function* failing(symbol, start, end) {
    for await (const batch of fixture([])(symbol, start, end)) {
      yield batch.from === from ? { ...batch, ticks: [], category: "communication_error", detail: "offline" } : batch;
    }
  }
  await downloadAndSave(options(root), undefined, { fetchTickBatches: failing });
  const requests = [];
  await downloadAndSave(options(root), undefined, { fetchTickBatches: fixture(requests) });
  assert.deepEqual(requests, [from]);
  const store = new HistoryStore(root);
  store.db.prepare("UPDATE hours SET checksum='bad' WHERE start=?").run(from);
  store.close();
  const repair = [];
  await downloadAndSave(options(root), undefined, { fetchTickBatches: fixture(repair) });
  assert.deepEqual(repair, [from]);
  const file = path.join(root, "EURUSD", "H1", "2025_01.csv");
  const original = await fs.readFile(file);
  await downloadAndSave(options(root, "2025-01-07"), undefined, {
    fetchTickBatches: fixture([]), storage: { rename() { throw new Error("simulated disk error"); } }
  });
  assert.deepEqual(await fs.readFile(file), original);
});

test("a stale interrupted job and corrupt history recover safely; pause gates work", async t => {
  const root = await temp(t);
  const store = new HistoryStore(root);
  const job = store.startJob(options(root));
  assert.throws(() => new HistoryStore(root), /使用中/);
  store.close();
  const again = new HistoryStore(root);
  assert.equal(again.db.prepare("SELECT download_status FROM jobs WHERE id=?").get(job).download_status, "INTERRUPTED");
  again.close();
  const corrupt = await temp(t);
  await fs.mkdir(path.join(corrupt, ".dukascopy"));
  await fs.writeFile(path.join(corrupt, ".dukascopy", "history.sqlite"), "not sqlite");
  const recovered = new HistoryStore(corrupt);
  assert.ok(recovered.recovery);
  recovered.close();
  const gate = new PauseGate();
  gate.pause();
  let resumed = false;
  const waiting = gate.wait().then(() => { resumed = true; });
  await new Promise(setImmediate);
  assert.equal(resumed, false);
  gate.resume();
  await waiting;
  assert.equal(resumed, true);
});

test("forced child-process termination retains the committed hour and releases stale ownership on restart", async t => {
  const root = await temp(t);
  const program = `
    const { downloadAndSave } = require(${JSON.stringify(path.resolve(__dirname, "../../src/downloader.js"))});
    async function* fixture(symbol, from) {
      yield { from:+from, to:+from+3600000, ticks:[{timestamp:+from+1000,bidPrice:1.1,askPrice:1.1002}], source:"fixture" };
      console.log("COMMITTED");
      await new Promise(resolve=>setTimeout(resolve,60000));
    }
    downloadAndSave(${JSON.stringify(options(root))},undefined,{fetchTickBatches:fixture}).catch(e=>{console.error(e);process.exitCode=1});
  `;
  const child = spawn(process.execPath, ["-e", program], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("child commit timed out")), 10000);
      child.stdout.on("data", chunk => {
        output += chunk;
        if (output.includes("COMMITTED")) { clearTimeout(timer); resolve(); }
      });
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("exit", code => { clearTimeout(timer); reject(new Error("child exited: " + code)); });
    });
  } finally {
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once("exit", resolve));
      child.kill();
      await exited;
    }
  }
  const requests = [];
  const result = await downloadAndSave(options(root), undefined, { fetchTickBatches: fixture(requests) });
  assert.equal(result.reusedHours, 1);
  assert.equal(requests.length, 23);
  assert.equal(result.totalCandleCount, 24);
});
