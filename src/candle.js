/**
 * DukascopyのTickデータを任意の分足へ変換する。
 *
 * 各行の定義:
 *
 * time:
 *   バー開始時刻。Unix timeの秒単位。
 *
 * bid / ask:
 *   そのバー開始後に到着した最初の有効Tick。
 *
 * open / high / low / close:
 *   そのバー内のBid価格から生成したOHLC。
 *
 * tick_volume:
 *   そのバー内の有効Tick数。
 *
 * spread:
 *   そのバー開始後最初のTickにおける ask - bid。
 *
 * この形式を使用するバックテストでは、
 *
 *   signal    = bar[t]
 *   execution = bar[t + 1].bid / ask
 *
 * とする。
 */

/**
 * Tickを任意分足へ集約する。
 *
 * @param {Array<Object>} ticks
 * @param {number} timeframeMinutes
 *
 * @returns {Array<Object>}
 */
function aggregateTicks(
  ticks,
  timeframeMinutes
) {
  if (!Array.isArray(ticks)) {
    throw new TypeError(
      "ticks must be an array"
    );
  }

  if (
    !Number.isInteger(timeframeMinutes) ||
    timeframeMinutes <= 0
  ) {
    throw new RangeError(
      "timeframeMinutes must be a positive integer"
    );
  }

  const accumulator = createCandleAccumulator(timeframeMinutes);
  accumulator.add(ticks);
  return accumulator.finish();
}

// First/last timestamps reproduce the previous stable timestamp sort even
// when chunks arrive out of order. Only bars are retained between chunks.
function createCandleAccumulator(timeframeMinutes, bucketStart) {
  const timeframeMs = timeframeMinutes * 60000;
  const candleMap = new Map();
  function add(ticks) {
  for (const raw of ticks) {
    const tick = normalizeTick(raw);
    if (!tick) continue;
    /*
     * バー開始時刻を算出する。
     *
     * 5分足の例:
     *
     * 10:00:00 ～ 10:04:59
     *     → 10:00:00
     *
     * 10:05:00 ～ 10:09:59
     *     → 10:05:00
     */
    const candleStart = bucketStart ? bucketStart(tick.timestamp) :
      Math.floor(tick.timestamp / timeframeMs) * timeframeMs;

    let candle =
      candleMap.get(candleStart);

    /*
     * このバーで最初に到着したTick。
     *
     * ここで保存したfirstBid / firstAskが、
     * CSVのbid / askになる。
     */
    if (!candle) {
      candle = {
        time: candleStart,

        firstBid: tick.bid,
        firstAsk: tick.ask,
        firstTickTime: tick.timestamp,
        lastTickTime: tick.timestamp,

        open: tick.bid,
        high: tick.bid,
        low: tick.bid,
        close: tick.bid,

        tickVolume: 1,
      };

      candleMap.set(
        candleStart,
        candle
      );

      continue;
    }

    /*
     * Bid価格を使ってOHLCを更新する。
     */
    candle.high =
      Math.max(
        candle.high,
        tick.bid
      );

    candle.low =
      Math.min(
        candle.low,
        tick.bid
      );

    if (tick.timestamp < candle.firstTickTime) {
      candle.firstTickTime = tick.timestamp;
      candle.firstBid = tick.bid;
      candle.firstAsk = tick.ask;
      candle.open = tick.bid;
    }
    if (tick.timestamp >= candle.lastTickTime) {
      candle.lastTickTime = tick.timestamp;
      candle.close = tick.bid;
    }

    candle.tickVolume += 1;
  }

  }
  function finish() {
  return Array.from(
    candleMap.values()
  )
    .sort(
      (a, b) =>
        a.time - b.time
    )
    .map((candle) => ({
      /*
       * ミリ秒から秒へ変換する。
       */
      time:
        Math.floor(
          candle.time / 1000
        ),

      /*
       * バー開始後の最初のBid/Ask。
       */
      bid:
        candle.firstBid,

      ask:
        candle.firstAsk,

      /*
       * Bid基準OHLC。
       */
      open:
        candle.open,

      high:
        candle.high,

      low:
        candle.low,

      close:
        candle.close,

      /*
       * バー内Tick件数。
       */
      tick_volume:
        candle.tickVolume,

      /*
       * バー開始後最初のTickのスプレッド。
       *
       * このspreadは約定候補価格と同じ時点の値。
       */
      spread:
        roundPrice(
          candle.firstAsk -
          candle.firstBid,
          4
        )
    }));
  }
  return { add, finish };
}

/**
 * Dukascopy Tickを内部形式へ変換する。
 *
 * @param {Object} tick
 *
 * @returns {{
 *   timestamp: number,
 *   bid: number,
 *   ask: number
 * } | null}
 */
function normalizeTick(tick) {
  if (
    tick === null ||
    typeof tick !== "object"
  ) {
    return null;
  }

  const timestamp =
    Number(tick.timestamp);

  const bid =
    Number(tick.bidPrice);

  const ask =
    Number(tick.askPrice);

  if (
    !Number.isFinite(timestamp) ||
    !Number.isFinite(bid) ||
    !Number.isFinite(ask)
  ) {
    return null;
  }

  /*
   * 通常はAsk >= Bid。
   * 逆転データは異常値として除外する。
   */
  if (ask < bid) {
    return null;
  }

  return {
    timestamp,
    bid,
    ask,
  };
}

module.exports = {
  aggregateTicks,
  normalizeTick,
  createCandleAccumulator,
};

function roundPrice(
  value,
  decimals = 10
) {
  const factor =
    10 ** decimals;

  return (
    Math.round(
      value * factor
    ) / factor
  );
}
