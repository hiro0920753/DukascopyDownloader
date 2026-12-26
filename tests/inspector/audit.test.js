const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { SymbolAudit } = require("../../src/inspector/audit");
const { createCalendar } = require("../../src/inspector/marketCalendar");
const { downloadAndSave, createCsv } = require("../../src/downloader");
const { aggregateTicks } = require("../../src/candle");
const { fetchTickBatches, bi5Url, decodeBi5, retryAfterMs } = require("../../src/inspector/source");
const { compressFile } = require("lzma-purejs");
const { recentRange } = require("../../renderer/date-range");

const ms = value => Date.parse(value);
const tick = (time, bid = 1.1, ask = bid + 0.00012) => ({
  timestamp: typeof time === "number" ? time : ms(time), bidPrice: bid, askPrice: ask, bidVolume: 1, askVolume: 2
});
const candle = (time, extra = {}) => ({
  time: time / 1000, open: 1.1, high: 1.2, low: 1.0, close: 1.15,
  bid: 1.1, ask: 1.10012, spread: 0.0001, tick_volume: 2, ...extra
});
function createAudit(from, to, minutes = 15, symbol = "EURUSD") {
  const issues = [];
  const audit = new SymbolAudit({ symbol, timeframe: "M" + minutes, from: ms(from), to: ms(to),
    timeframeMinutes: minutes }, issue => issues.push(issue));
  return { audit, issues };
}

for (const minutes of [1, 5, 15, 60]) {
  test("normal M" + minutes + " data and equal timestamp ticks", async () => {
    const { audit } = createAudit("2026-08-03T10:00Z", "2026-08-03T11:00Z", minutes);
    const ticks = [];
    for (let time = audit.from; time < audit.to; time += minutes * 60000) {
      ticks.push(tick(time), tick(time, 1.10001));
    }
    audit.recordBatch({ from: audit.from, to: audit.to, ticks, source: "test" });
    audit.recordCandles(aggregateTicks(ticks, minutes), "test.csv");
    const result = await audit.finish();
    assert.equal(result.status, "OK");
    assert.equal(result.data_coverage, 100);
    assert.equal(result.duplicate_records, 0);
  });
}

test("common FX Data Inspector fixture: duplicate, gap, invalid OHLC", async () => {
  const { audit } = createAudit("2026-08-03T10:00Z", "2026-08-03T11:00Z");
  const start = audit.from;
  audit.recordCandles([
    candle(start, { open: 150, high: 150.2, low: 149.9, close: 150.1, bid: 150.09, ask: 150.11, spread: .02 }),
    candle(start + 900000, { open: 150.1, high: 150.3, low: 150, close: 150.2, bid: 150.19, ask: 150.21, spread: .02 }),
    candle(start + 900000, { open: 150.1, high: 150.3, low: 150, close: 150.2, bid: 150.19, ask: 150.21, spread: .02 }),
    candle(start + 2700000, { open: 150.4, high: 150.2, low: 150.3, close: 150.35, bid: 150.34, ask: 150.36, spread: .02 })
  ], "reference.csv");
  const result = await audit.finish();
  assert.equal(result.counts.duplicate_time, 1);
  assert.equal(result.counts.unexpected_gap, 1);
  assert.equal(result.counts.invalid_ohlc, 1);
  assert.equal(result.missing_candles, 1);
});

test("DST weekend, Sunday open, holiday candidate and unknown non-FX calendar", async () => {
  const cal = createCalendar("EURUSD");
  for (const [time, open] of [["2026-08-28T20:59Z", true], ["2026-08-28T21:00Z", false],
    ["2026-08-30T20:59Z", false], ["2026-08-30T21:00Z", true],
    ["2026-12-18T21:59Z", true], ["2026-12-18T22:00Z", false],
    ["2026-12-20T22:00Z", true]]) {
    assert.equal(cal.open(ms(time), ms(time) + 60000), open, time);
  }
  const { audit } = createAudit("2026-08-28T20:45Z", "2026-08-30T21:15Z");
  audit.recordCandles([candle(audit.from), candle(ms("2026-08-30T21:00Z"))], "weekend");
  const result = await audit.finish();
  assert.equal(result.missing_candles, 0);
  assert.equal(result.status, "OK");
  const holiday = createAudit("2026-12-25T00:00Z", "2026-12-25T01:00Z");
  assert.equal((await holiday.audit.finish()).counts.holiday_candidate, 1);
  const other = createAudit("2026-08-29T00:00Z", "2026-08-29T01:00Z", 15, "XAUUSD");
  const unknown = await other.audit.finish();
  assert.equal(unknown.data_coverage, null);
  assert.equal(unknown.missing_candles, 4);
});

test("leading, trailing and month boundary gaps, duplicates across batches, invalid records", async () => {
  const { audit, issues } = createAudit("2026-08-31T23:00Z", "2026-09-01T02:00Z", 15);
  const t = tick("2026-08-31T23:15Z");
  audit.recordBatch({ from: audit.from, to: audit.from + 3600000, ticks: [t, tick(t.timestamp, 1.1, 1), tick(t.timestamp - 1)], source: "first" });
  audit.recordBatch({ from: audit.from + 3600000, to: audit.to, ticks: [t, tick(NaN, null, Infinity)], source: "second" });
  audit.recordCandles([candle(t.timestamp)], "2026_08.csv");
  audit.recordCandles([candle(t.timestamp), candle(ms("2026-09-01T01:15Z"), { high: 0, spread: -1, tick_volume: 0 })], "2026_09.csv");
  const result = await audit.finish();
  assert.equal(result.missing_candles, 10);
  assert.equal(result.maximum_gap_seconds, 6300);
  assert.equal(result.duplicate_records, 2);
  assert.equal(result.status, "ERROR");
  for (const category of ["outside_request", "out_of_order", "invalid_number", "ask_below_bid", "invalid_time", "negative_spread", "invalid_volume"]) {
    assert.ok(issues.some(issue => issue.category === category), category);
  }
});

test("source distinguishes HTTP, communication, decode and empty responses", async () => {
  const start = new Date("2025-01-06T00:00Z"), end = new Date("2025-01-06T05:00Z");
  const responses = [
    () => new Response("", { status: 503 }),
    () => new Response("", { status: 503 }),
    () => new Response("", { status: 503 }),
    () => { throw new Error("offline"); },
    () => { throw new Error("offline"); },
    () => { throw new Error("offline"); },
    () => new Response("broken json"),
    () => new Response(""),
    () => new Response(compressedTick(0, 110020, 110000))
  ];
  let i = 0;
  const batches = [];
  for await (const batch of fetchTickBatches("eurusd", start, end, undefined, async () => responses[i++]())) batches.push(batch);
  assert.deepEqual(batches.map(b => b.category), ["download_failed", "communication_error", "decode_failed", "provider_empty", null]);
  assert.equal(batches[4].ticks[0].bidPrice, 1.1);
});

function compressedTick(offset, ask, bid) {
  const bytes = Buffer.alloc(20);
  bytes.writeUInt32BE(offset, 0);
  bytes.writeUInt32BE(ask, 4);
  bytes.writeUInt32BE(bid, 8);
  bytes.writeFloatBE(1.5, 12);
  bytes.writeFloatBE(2.25, 16);
  return Buffer.from(compressFile(bytes));
}

test("BI5 hourly URL, millisecond and price scaling for EUR/USD and USD/JPY", () => {
  const hour = Date.parse("2025-01-06T10:00:00Z");
  assert.match(bi5Url("EURUSD", hour), /EURUSD\/2025\/00\/06\/10h_ticks\.bi5$/);
  assert.match(bi5Url("USDJPY", Date.parse("2025-12-31T23:00:00Z")), /USDJPY\/2025\/11\/31\/23h_ticks\.bi5$/);
  assert.deepEqual(decodeBi5(compressedTick(1234, 110020, 110000), "EURUSD", hour), [
    {timestamp: hour + 1234, askPrice: 1.1002, bidPrice: 1.1, askVolume: 1.5, bidVolume: 2.25}
  ]);
  const decoded = decodeBi5(compressedTick(10, 156123, 156120), "USDJPY", hour);
  assert.equal(decoded[0].bidPrice, 156.12);
  assert.equal(decoded[0].askPrice, 156.123);
  assert.throws(() => decodeBi5(Buffer.from("broken"), "EURUSD", hour));
});

test("throttled HTTP responses are retried and persistent access restrictions stop the source", async () => {
  const from = new Date("2025-01-06T10:00Z"), to = new Date(+from + 3600000);
  let calls = 0;
  const responses = [];
  for await (const batch of fetchTickBatches("eurusd", from, to, undefined, async () =>
    ++calls === 1 ? new Response("", {status:429, headers:{"Retry-After":"20"}}) :
      new Response(compressedTick(0, 110020, 110000)))) responses.push(batch);
  assert.equal(calls, 2);
  assert.equal(responses[0].ticks.length, 1);
  assert.equal(retryAfterMs("20"), 20000);
  assert.equal(retryAfterMs("bad"), null);
  await assert.rejects(async () => {
    for await (const _ of fetchTickBatches("eurusd", from, to, undefined, async () => new Response("", {status:202}))) {}
  }, { code: "SOURCE_BLOCKED" });
});

test("recent date presets end on the most recent complete UTC day", () => {
  const now = new Date("2026-12-20T03:00:00Z");
  assert.deepEqual(recentRange("12m", now), { from: "2025-12-20", to: "2026-12-19" });
  assert.deepEqual(recentRange("24m", now), { from: "2024-12-20", to: "2026-12-19" });
  assert.deepEqual(recentRange("7d", now), { from: "2026-12-13", to: "2026-12-19" });
  assert.deepEqual(recentRange("1m", new Date("2024-03-31T04:00Z")),
    { from: "2024-02-29", to: "2024-03-30" });
});

async function* fixture(symbol, from, to) {
  const ticks = [tick(+from + 1000), tick(+from + 1000), tick(+from + 61000, 1.11)];
  yield { from: +from, to: +to, ticks, source: symbol };
}

test("ON and OFF CSV compatibility, multiple months and symbols; output schema and HTML", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dukascopy-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const options = { instruments: ["eurusd", "usdjpy"], from: "2026-08-31", to: "2026-09-01", timeframeMinutes: 1 };
  const progress = [];
  const on = await downloadAndSave({ ...options, outputDirectory: path.join(root, "on"), reportTheme: "dark" }, p=>progress.push(p), { fetchTickBatches: fixture });
  const off = await downloadAndSave({ ...options, outputDirectory: path.join(root, "off"), qualityCheck: false }, undefined, {
    fetchTickBatches: fixture
  });
  assert.equal(on.totalFileCount, 4);
  assert.equal(progress.at(-1).percent, 100);
  assert.equal(progress.at(-1).completedHours, 96);
  assert.ok(progress.some(p => p.estimatedCompletionAt !== null && p.completedHours > 0));
  for (const item of on.instrumentResults) for (const file of item.outputFiles) {
    const relative = path.relative(on.outputDirectory, file);
    const actual = await fs.readFile(file, "utf8");
    assert.equal(actual, await fs.readFile(path.join(off.outputDirectory, relative), "utf8"));
    const start = ms(path.basename(file).startsWith("2026_08") ? "2026-08-31T00:00Z" : "2026-09-01T00:00Z");
    const expected = createCsv(aggregateTicks([tick(start + 1000), tick(start + 1000), tick(start + 61000, 1.11)], 1));
    assert.equal(actual, expected);
  }
  const summary = JSON.parse(await fs.readFile(path.join(on.reportDirectory, "audit_summary.json"), "utf8"));
  assert.equal(summary.schema_version, "1.0.0");
  assert.equal(summary.results.length, 2);
  const html = await fs.readFile(on.reportPath, "utf8");
  assert.match(html, /日別品質カレンダー/);
  assert.match(html, /<html lang="ja" data-theme="dark">/);
  assert.match(html, /<option value="WARNING">要確認<\/option>/);
  assert.match(await fs.readFile(path.join(on.reportDirectory, "issues.csv"), "utf8"), /duplicate_tick/);
  await assert.rejects(fs.access(path.join(off.outputDirectory, "reports")));
});

test("empty data, error intervals, cancellation, report creation failure preserves CSV", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dukascopy-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const options = { instruments: ["eurusd"], from: "2026-08-03", to: "2026-08-03",
    timeframeMinutes: 60, outputDirectory: root, generateReport: false };
  async function* errors(symbol, from) {
    for (const [index, category] of ["provider_empty", "communication_error", "decode_failed", "download_failed"].entries()) {
      yield { from: +from + index * 3600000, to: +from + (index + 1) * 3600000, category, ticks: [], source: "test" };
    }
  }
  const result = await downloadAndSave(options, undefined, { fetchTickBatches: errors });
  assert.equal(result.status, "Failed");
  assert.equal(result.qualityResults[0].download_errors, 2);
  assert.equal(result.qualityResults[0].decode_errors, 1);
  assert.equal(result.reportPath, null);
  const controller = new AbortController();
  async function* canceled(symbol, from, to) {
    yield* fixture(symbol, from, to);
    controller.abort();
  }
  const cancel = await downloadAndSave(options, undefined, { fetchTickBatches: canceled, signal: controller.signal });
  assert.equal(cancel.status, "Canceled");
  const saved = await downloadAndSave(options, undefined, { fetchTickBatches: fixture,
    Report: class { constructor() { throw new Error("disk full"); } } });
  assert.equal(saved.totalFileCount, 1);
  assert.equal(saved.reportError, "disk full");
  assert.equal(saved.status, "Completed with Warnings");
  await fs.access(saved.instrumentResults[0].outputFiles[0]);
});
