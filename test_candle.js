const {
  aggregateTicks,
} = require("./src/candle");

function createTick(
  isoTime,
  bid,
  ask
) {
  return {
    timestamp:
      Date.parse(isoTime),

    bidPrice:
      bid,

    askPrice:
      ask,
  };
}

const ticks = [
  /*
   * 10:00足
   */
  createTick(
    "2026-08-01T10:00:01.000Z",
    1.10000,
    1.10012
  ),

  createTick(
    "2026-08-01T10:00:20.000Z",
    1.10005,
    1.10017
  ),

  createTick(
    "2026-08-01T10:00:40.000Z",
    1.09998,
    1.10010
  ),

  createTick(
    "2026-08-01T10:00:59.000Z",
    1.10008,
    1.10020
  ),

  /*
   * 10:01足
   */
  createTick(
    "2026-08-01T10:01:00.120Z",
    1.10009,
    1.10021
  ),

  createTick(
    "2026-08-01T10:01:30.000Z",
    1.10015,
    1.10027
  ),

  createTick(
    "2026-08-01T10:01:59.000Z",
    1.10011,
    1.10023
  ),
];

const candles =
  aggregateTicks(
    ticks,
    1
  );

console.dir(
  candles,
  {
    depth: null,
  }
);

/*
 * 検証
 */
if (
  candles.length !== 2
) {
  throw new Error(
    `足数が不正です: ${candles.length}`
  );
}

/*
 * 10:00足のbid/askは、
 * 10:00:01の最初のTick。
 */
if (
  candles[0].bid !==
    1.10000 ||
  candles[0].ask !==
    1.10012
) {
  throw new Error(
    "10:00足の最初のBid/Askが不正です。"
  );
}

/*
 * 10:00足のcloseは、
 * 10:00:59の最後のBid。
 */
if (
  candles[0].close !==
    1.10008
) {
  throw new Error(
    "10:00足のCloseが不正です。"
  );
}

/*
 * bidとcloseは通常異なる。
 */
if (
  candles[0].bid ===
    candles[0].close
) {
  throw new Error(
    "bidとcloseが同じです。集約仕様を確認してください。"
  );
}

console.log(
  "candle.js test passed."
);