// Human-facing labels shared by the desktop UI and the offline HTML report.
// The JSON and CSV machine-readable codes remain stable.
const japaneseLabels = {
  "Indexing": "索引作成中",
  "Analyzing": "分析中",
  "Validating": "検証中",
  "standard_csv": "標準CSV",
  "raw_tick_csv": "生Tick CSV",
  "ohlcv_csv": "OHLCV CSV",
  "mt4_csv": "MT4 CSV",
  "mt5_bar_csv": "MT5 M1",
  "mt5_tick_csv": "MT5 Tick",
  "parquet": "Parquet",
  "Converting": "変換中",
  "Paused": "一時停止中",
  "COMPLETE": "取得完了",
  "PARTIAL": "一部取得",
  "INCONSISTENT": "ファイル不整合",
  "FAILED": "取得失敗",
  "INTERRUPTED": "中断",
  "IN_PROGRESS": "取得中",
  "Downloading": "データ取得中",
  "Validating Ticks": "ティック検証中",
  "Aggregating": "ローソク足集約中",
  "Validating Candles": "ローソク足検証中",
  "Generating Report": "レポート生成中",
  "Completed": "完了",
  "Completed with Warnings": "完了・要確認",
  "Failed": "失敗",
  "Canceled": "キャンセル済み",
  "completed": "完了",
  "failed": "失敗",
  "canceled": "キャンセル済み",
  "OK": "正常",
  "WARNING": "要確認",
  "ERROR": "異常",
  "INFO": "参考情報",
  "UNKNOWN": "未検証・判定不能",
  "good": "正常",
  "warn": "要確認",
  "bad": "異常",
  "holiday": "休場候補",
  "closed": "休場",
  "communication_error": "通信エラー",
  "download_failed": "取得失敗",
  "decode_failed": "デコード失敗",
  "save_failed": "保存失敗",
  "provider_empty": "提供元の空データ",
  "provider_empty_response": "提供元の空レスポンス",
  "invalid_number": "数値不正",
  "non_positive_price": "ゼロ以下の価格",
  "invalid_time": "日時不正",
  "outside_request": "取得期間外",
  "ask_below_bid": "Bid・Ask逆転",
  "interval_mismatch": "時間足間隔不整合",
  "invalid_ohlc": "OHLC不整合",
  "bid_open_mismatch": "Bidと始値の不一致",
  "negative_spread": "負のスプレッド",
  "spread_mismatch": "スプレッド不整合",
  "invalid_volume": "ティック出来高不正",
  "out_of_order": "時系列逆転",
  "duplicate_tick": "ティック完全重複",
  "duplicate_time": "ローソク足時刻重複",
  "weekend_gap": "通常の週末休場",
  "holiday_candidate": "祝日候補",
  "short_session_candidate": "短縮取引候補",
  "unexpected_gap": "原因不明の欠損",
  "Candle grid": "時間足グリッド",
  "Quality reports": "品質レポート",
};

function labelJa(value) {
  return Object.hasOwn(japaneseLabels, value) ? japaneseLabels[value] : value;
}

function timeframeJa(value) {
  const match = /^(M|H|D)(\d+)$/.exec(value || "");
  if (!match) return value;
  return match[2] + ({ M: "分足", H: "時間足", D: "日足" }[match[1]]);
}

if (typeof module !== "undefined") {
  module.exports = { japaneseLabels, labelJa, timeframeJa };
}
