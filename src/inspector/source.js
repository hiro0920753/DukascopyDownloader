const { generateUrls, normaliseDates, processData, formatOutput, instrumentMetaData } =
  require("dukascopy-node");
const { hourMs, isFx } = require("./marketCalendar");
const { setTimeout: delay } = require("node:timers/promises");
const { decompressFile } = require("lzma-purejs");
const maxHourBytes = 128 * 1024 * 1024;

// One shared limiter per worker, including across months and symbols.
// Increase spacing and respect the provider's Retry-After on HTTP 429.
let requestInterval = 750;
let nextRequestAt = 0;
let cooldownUntil = 0;

function retryAfterMs(header, now = Date.now()) {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

async function waitForRequestSlot(signal) {
  while (true) {
    signal?.throwIfAborted();
    const now = Date.now();
    const wait = Math.max(nextRequestAt, cooldownUntil) - now;
    if (wait <= 0) {
      nextRequestAt = now + requestInterval;
      return;
    }
    await delay(wait, undefined, { signal });
  }
}

async function fetchWithThrottle(url, signal, fetcher, onWait, pause, retries = 2) {
  const realNetwork = fetcher === fetch;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (realNetwork) await waitForRequestSlot(signal);
    await pause?.wait(signal);
    const timeout = AbortSignal.timeout(30000);
    let response;
    try {
      response = await fetcher(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch (error) {
      signal?.throwIfAborted();
      if (attempt === retries) throw error;
      if (realNetwork) await delay(1000 * 2 ** attempt, undefined, { signal });
      continue;
    }
    if ([500, 502, 503, 504].includes(response.status) && attempt < retries) {
      await response.body?.cancel();
      if (realNetwork) await delay(1000 * 2 ** attempt, undefined, { signal });
      continue;
    }
    if (response.status !== 429) return response;
    const retryAfter = retryAfterMs(response.headers.get("retry-after"));
    const wait = Math.max(15000 * 2 ** attempt, retryAfter ?? 0);
    if (realNetwork) {
      requestInterval = Math.min(5000, Math.max(1500, requestInterval * 2));
      cooldownUntil = Math.max(cooldownUntil, Date.now() + wait);
      if (attempt < retries) onWait?.("取得先の混雑のため待機しています（HTTP 429、約" + Math.ceil(wait / 1000) + "秒）。");
    }
    if (attempt === retries) return response;
    await response.body?.cancel();
  }
}

function bi5Url(symbol, time) {
  const date = new Date(time);
  const pad = value => String(value).padStart(2, "0");
  // Dukascopy's legacy datafeed uses zero-based UTC months.
  return "https://www.dukascopy.com/datafeed/" + symbol + "/" + date.getUTCFullYear() +
    "/" + pad(date.getUTCMonth()) + "/" + pad(date.getUTCDate()) + "/" + pad(date.getUTCHours()) + "h_ticks.bi5";
}

function decodeBi5(buffer, symbol, hourStart) {
  // Validate the LZMA-alone header before allocating the declared output.
  // Cap a malformed hourly file before the decoder allocates its buffers.
  if (buffer.length < 13 || buffer[0] >= 225 || buffer.readUInt32LE(1) > maxHourBytes) {
    throw new Error("BI5ファイルの圧縮ヘッダーが不正です。");
  }
  const size = buffer.readBigUInt64LE(5);
  if (size > BigInt(maxHourBytes) || size % 20n !== 0n) {
    throw new Error("BI5ファイルの展開サイズが不正です。");
  }
  const decoded = decompressFile(buffer);
  const records = Buffer.isBuffer(decoded) ? decoded : Buffer.from(decoded);
  if (records.length !== Number(size)) throw new Error("BI5ファイルの展開サイズが一致しません。");
  if (records.length % 20 !== 0) throw new Error("BI5ティックファイルのレコード長が不正です。");
  const divisor = symbol.endsWith("JPY") ? 1000 : 100000;
  const ticks = [];
  for (let offset = 0; offset < records.length; offset += 20) {
    ticks.push({
      timestamp: hourStart + records.readUInt32BE(offset),
      askPrice: records.readUInt32BE(offset + 4) / divisor,
      bidPrice: records.readUInt32BE(offset + 8) / divisor,
      askVolume: records.readFloatBE(offset + 12),
      bidVolume: records.readFloatBE(offset + 16)
    });
  }
  return ticks;
}

// Inspect malformed decoded arrays rejected by the library (e.g. negative
// deltas or missing prices). These records are audit evidence only.
function inspectRejectedBuffer(buffer) {
  try {
    const data = JSON.parse(buffer.toString("utf8"));
    if (!Array.isArray(data.times)) return [];
    let time = Number(data.timestamp);
    const multiplier = Number(data.multiplier);
    let bid = Math.round(Number(data.bid) / multiplier);
    let ask = Math.round(Number(data.ask) / multiplier);
    return data.times.map((delta, i) => {
      time += typeof delta === "number" ? delta : NaN;
      bid += typeof data.bids?.[i] === "number" ? data.bids[i] : NaN;
      ask += typeof data.asks?.[i] === "number" ? data.asks[i] : NaN;
      return { timestamp: time, bidPrice: bid * multiplier, askPrice: ask * multiplier,
        bidVolume: data.bidVolumes?.[i], askVolume: data.askVolumes?.[i] };
    });
  } catch { return []; }
}

// FX pairs use Dukascopy's public hourly BI5 historical file service.
// Other instruments retain the JSON API because their price factors vary.
async function* fetchTickBatches(instrument, from, to, signal, fetcher = fetch, onWait, pause, retries = 2) {
  if (!instrumentMetaData[instrument]) throw new Error("未対応の銘柄です：" + instrument);
  const [start, end] = normaliseDates({
    instrument, startDate: from, endDate: to, timeframe: "tick", utcOffset: 0
  });
  if (+end <= +start) return;
  const symbol = instrument.toUpperCase();
  const binary = isFx(symbol);
  const base = Math.floor(+start / hourMs) * hourMs;
  const urls = binary
    ? Array.from({ length: Math.max(0, Math.ceil((+end - base) / hourMs)) }, (_, i) => bi5Url(symbol, base + i * hourMs))
    : generateUrls({ instrument, timeframe: "tick", priceType: "bid", startDate: start, endDate: end });
  // Serialize files so a 429 cooldown is shared before another request is sent.
  // The pacing still applies across monthly and instrument boundaries.
  for (let i = 0; i < urls.length; i++) {
    signal?.throwIfAborted();
    const hourStart = base + i * hourMs;
    const begin = Math.max(+start, hourStart);
    const finish = Math.min(+end, hourStart + hourMs);
    const item = await fetchHour(urls[i], begin, finish, hourStart, symbol, binary, signal, fetcher, onWait, pause, retries);
    yield { ...item, filterFrom: +start, filterTo: +end };
    if (item.accessBlocked) {
      const error = new Error("Dukascopyの取得先がアクセスを制限しています（HTTP 202 / 403 / 429）。処理を中止しました。");
      error.code = "SOURCE_BLOCKED";
      throw error;
    }
  }
}

async function fetchHour(url, begin, finish, hourStart, symbol, binary, signal, fetcher, onWait, pause, retries) {
  const result = { from: begin, to: finish, source: url, ticks: [] };
  let buffer;
  try {
    const response = await fetchWithThrottle(url, signal, fetcher, onWait, pause, retries);
    if (response.status !== 200) {
      // Absent files are recorded separately so the calendar can distinguish
      // ordinary market closure from an unexpected gap.
      if (binary && [404, 410].includes(response.status)) return { ...result, category: "provider_empty", detail: "HTTP " + response.status };
      const detail = "HTTP " + response.status +
        (response.headers.get("x-amzn-waf-action") === "challenge" ? "（取得先のアクセス保護）" : "");
      return { ...result, category: "download_failed", detail,
        accessBlocked: [202, 403, 429].includes(response.status) };
    }
    buffer = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    signal?.throwIfAborted();
    return { ...result, category: "communication_error", detail: error.message };
  }
  if (!buffer.length) return { ...result, category: "provider_empty" };
  try {
    if (binary) {
      const ticks = decodeBi5(buffer, symbol, hourStart);
      return { ...result, ticks, category: ticks.length ? null : "provider_empty" };
    }
    const data = processData({
      requestedTimeframe: "tick", bufferObjects: [{ url, buffer }],
      priceType: "bid", volumes: true, volumeUnits: "millions", ignoreFlats: true
    });
    const ticks = formatOutput({ processedData: data, format: "json", timeframe: "tick" });
    return { ...result, ticks, category: ticks.length ? null : "provider_empty" };
  } catch (error) {
    return { ...result, category: "decode_failed", detail: error.message || String(error),
      ticks: binary ? [] : inspectRejectedBuffer(buffer) };
  }
}

module.exports = { fetchTickBatches, bi5Url, decodeBi5, retryAfterMs };
