function number(value) {
  return typeof value === "number" || (typeof value === "string" && value.trim())
    ? Number(value) : NaN;
}

function timestamp(value) {
  return Number.isSafeInteger(value) && Math.abs(value) <= 8640000000000000;
}

function checkPrices(record, keys, issue) {
  const values = {};
  for (const key of keys) {
    const value = number(record[key]);
    values[key] = value;
    if (!Number.isFinite(value)) issue("invalid_number", key + " が空欄または有限数ではありません。");
    else if (value <= 0) issue("non_positive_price", key + " = " + value + "（ゼロ以下）");
  }
  return values;
}

function validateTick(tick, from, to, issue) {
  tick = tick || {};
  const time = number(tick.timestamp);
  if (!timestamp(time) || time < 0) issue("invalid_time", "ミリ秒単位の日時が不正です。");
  else if (time < from || time >= to) issue("outside_request", "ティックが指定された取得期間外にあります。");
  const { bidPrice, askPrice } = checkPrices(tick, ["bidPrice", "askPrice"], issue);
  if (askPrice < bidPrice) issue("ask_below_bid", "Ask が Bid を下回り、スプレッドが負になっています。");
  return time;
}

// The existing CSV rounds spreads to four decimal places.
function validateCandle(candle, step, issue) {
  const time = number(candle.time) * 1000;
  if (!timestamp(time) || time < 0) issue("invalid_time", "Unix時刻が不正です。");
  else if (time % step !== 0) issue("interval_mismatch", "ローソク足の開始時刻が時間足の間隔と一致しません。", "WARNING");
  const { open, high, low, close, bid, ask } =
    checkPrices(candle, ["open", "high", "low", "close", "bid", "ask"], issue);
  const epsilon = Number.EPSILON * Math.max(1, ...[high, low, open, close, bid, ask]
    .filter(Number.isFinite).map(Math.abs)) * 8;
  if (high + epsilon < low || open < low - epsilon || open > high + epsilon ||
      close < low - epsilon || close > high + epsilon) issue("invalid_ohlc", "始値・終値が高値と安値の範囲外にあるか、高値と安値が逆転しています。");
  if (Math.abs(bid - open) > epsilon) issue("bid_open_mismatch", "最初のBid価格が始値と一致しません。");
  if (ask < bid - epsilon) issue("ask_below_bid", "Ask が Bid を下回っています。");
  const spread = number(candle.spread);
  if (!Number.isFinite(spread)) issue("invalid_number", "スプレッドが空欄または有限数ではありません。");
  else if (spread < 0) issue("negative_spread", "スプレッドが負になっています。");
  else if (Math.abs(spread - (ask - bid)) > 0.00005 + epsilon) {
    issue("spread_mismatch", "スプレッドが Ask − Bid と一致しません。");
  }
  const volume = number(candle.tick_volume);
  if (!Number.isSafeInteger(volume) || volume <= 0) issue("invalid_volume", "ティック出来高が正の整数ではありません。");
  return time;
}

module.exports = { validateTick, validateCandle, timestamp, number };
