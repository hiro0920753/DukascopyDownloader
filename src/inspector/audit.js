const { validateTick, validateCandle, timestamp } = require("./validators");
const { createCalendar, dayMs, hourMs } = require("./marketCalendar");
const { setImmediate: yieldTurn } = require("node:timers/promises");

const dateKey = time => new Date(time).toISOString().slice(0, 10);
const iso = time => timestamp(time) ? new Date(time).toISOString() : "";
const failureCategories = new Set(["communication_error", "download_failed", "decode_failed", "save_failed"]);

class SymbolAudit {
  constructor({ symbol, timeframe, from, to, timeframeMinutes }, writeIssue) {
    this.symbol = symbol;
    this.timeframe = timeframe;
    this.from = +from;
    this.to = +to;
    this.step = timeframeMinutes * 60000;
    this.calendar = createCalendar(symbol);
    this.writeIssue = writeIssue;
    this.days = new Map();
    this.sourceHours = new Map();
    this.counts = {};
    this.severities = { ERROR: 0, WARNING: 0, INFO: 0 };
    this.tickCount = 0;
    this.candleCount = 0;
    this.duplicates = 0;
    this.invalid = 0;
    this.downloadErrors = 0;
    this.decodeErrors = 0;
    this.first = Infinity;
    this.last = -Infinity;
    this.previousTick = null;
    this.previousCandle = null;
    this.previousKeys = new Set();
    this.samples = [];
    this.sampleCounts = { ERROR: 0, WARNING: 0, INFO: 0 };
  }

  day(time) {
    const date = dateKey(time);
    if (!this.days.has(date)) {
      this.days.set(date, { date, ticks: 0, candles: 0, missing: 0, expected: 0,
        duplicates: 0, invalid: 0, closed: 0, candidates: 0, errors: 0,
        warnings: 0, issues: [], seen: new Uint8Array(1440) });
    }
    return this.days.get(date);
  }

  issue(time, severity, category, description, source, day = this.day(timestamp(time) ? time : this.from)) {
    const entry = { datetime: iso(time), symbol: this.symbol, timeframe: this.timeframe,
      severity, category, description, source_file: source };
    this.counts[category] = (this.counts[category] || 0) + 1;
    this.severities[severity]++;
    if (severity === "ERROR") day.errors++;
    if (severity === "WARNING") day.warnings++;
    if (day.issues.length < 12) day.issues.push(entry);
    if (this.sampleCounts[severity] < 500) {
      this.samples.push(entry);
      this.sampleCounts[severity]++;
    }
    this.writeIssue(entry);
  }

  recordBatch(batch) {
    const { from, to, category, source, detail, ticks } = batch;
    if (category) {
      this.sourceHours.set(Math.floor(from / hourMs) * hourMs, category);
      if (failureCategories.has(category)) {
        if (category === "decode_failed") this.decodeErrors++;
        else this.downloadErrors++;
        this.issue(from, "ERROR", category, iso(from) + " – " + iso(to) + " " + (detail || ""), source);
      } else if (category === "provider_empty") {
        this.issue(from, "INFO", "provider_empty_response", iso(from) + " ～ " + iso(to) + " に提供元から空データが返されました。", source);
      }
    }
    const keys = new Set();
    for (const tick of ticks) {
      const time = Number(tick?.timestamp);
      const day = this.day(timestamp(time) && time >= this.from && time < this.to ? time : from);
      this.tickCount++;
      day.ticks++;
      let invalid = false;
      const issue = (type, description, severity = "ERROR") => {
        if (severity === "ERROR") invalid = true;
        this.issue(time, severity, type, description, source, day);
      };
      validateTick(tick, Math.max(this.from, from), Math.min(this.to, to), issue);
      if (timestamp(time)) {
        if (this.previousTick !== null && time < this.previousTick) issue("out_of_order", "ティックの日時が直前のレコードより古くなっています。", "WARNING");
        this.previousTick = time;
      }
      const key = JSON.stringify([tick?.timestamp, tick?.bidPrice, tick?.askPrice, tick?.bidVolume, tick?.askVolume],
        (_, value) => typeof value === "number" && !Number.isFinite(value) ? String(value) : value);
      if (keys.has(key) || this.previousKeys.has(key)) {
        this.duplicates++;
        day.duplicates++;
        issue("duplicate_tick", "日時・価格・数量がすべて一致するティックがあります。", "WARNING");
      }
      keys.add(key);
      if (invalid) { this.invalid++; day.invalid++; }
    }
    if (keys.size) this.previousKeys = keys;
  }

  recordCandles(candles, source) {
    for (const candle of candles) {
      const time = Number(candle.time) * 1000;
      const validTime = timestamp(time) && time >= Math.floor(this.from / this.step) * this.step && time < this.to;
      const day = this.day(validTime ? time : this.from);
      day.candles++;
      this.candleCount++;
      let invalid = false;
      const issue = (type, description, severity = "ERROR") => {
        if (severity === "ERROR") invalid = true;
        this.issue(time, severity, type, description, source, day);
      };
      validateCandle(candle, this.step, issue);
      if (!validTime) issue("outside_request", "ローソク足が指定された取得期間外にあります。");
      if (validTime) {
        if (this.previousCandle !== null && time < this.previousCandle) issue("out_of_order", "ローソク足の日時が直前のレコードより古くなっています。", "WARNING");
        this.previousCandle = time;
        this.first = Math.min(this.first, time);
        this.last = Math.max(this.last, time);
        if (time % 60000 === 0) {
          const slot = Math.floor((time % dayMs + dayMs) % dayMs / 60000);
          if (day.seen[slot]) {
            this.duplicates++;
            day.duplicates++;
            issue("duplicate_time", "同じ日時のローソク足が複数あります。", "WARNING");
          }
          day.seen[slot] = 1;
        }
      }
      if (invalid) { this.invalid++; day.invalid++; }
    }
  }

  missingCategory(start, end) {
    if (this.calendar.known && !this.calendar.open(start, end)) return "weekend_gap";
    let empty = false;
    for (let hour = Math.floor(start / hourMs) * hourMs; hour < end; hour += hourMs) {
      const category = this.sourceHours.get(hour);
      if (failureCategories.has(category)) return category;
      if (category === "provider_empty") empty = true;
    }
    return this.calendar.candidate(start) || (empty ? "provider_empty" : "unexpected_gap");
  }

  async finish(signal) {
    let expected = 0, observed = 0, missing = 0, maximum = 0, run = 0;
    let gap = null;
    const flush = () => {
      if (!gap) return;
      const { start, end, count, category, day } = gap;
      const info = ["weekend_gap", "holiday_candidate", "short_session_candidate"].includes(category);
      this.issue(start, info ? "INFO" : failureCategories.has(category) ? "ERROR" : "WARNING",
        category, count.toLocaleString("ja-JP") + " 本の足がありません（" + iso(start) + " ～ " + iso(end) + "）", "Candle grid", day);
      gap = null;
    };
    let lastDay = "";
    for (let time = Math.floor(this.from / this.step) * this.step; time < this.to; time += this.step) {
      const day = this.day(time);
      if (day.date !== lastDay) {
        signal?.throwIfAborted();
        if (lastDay) await yieldTurn();
        lastDay = day.date;
      }
      const seen = day.seen[Math.floor((time % dayMs + dayMs) % dayMs / 60000)];
      const start = Math.max(this.from, time);
      const end = Math.min(this.to, time + this.step);
      const open = !this.calendar.known || this.calendar.open(start, end);
      if (open || seen) { expected++; day.expected++; }
      if (seen) { observed++; run = 0; flush(); continue; }
      const category = this.missingCategory(start, end);
      if (category === "weekend_gap") { day.closed++; run = 0; }
      else {
        missing++; day.missing++;
        run += end - start;
        maximum = Math.max(maximum, run);
        if (category.endsWith("_candidate")) day.candidates++;
      }
      if (!gap || gap.category !== category || gap.day !== day) {
        flush();
        gap = { start: time, end, count: 0, category, day };
      }
      gap.end = end;
      gap.count++;
    }
    flush();
    const completeCalendar = this.calendar.known && this.step <= dayMs;
    const coverage = completeCalendar && expected ? observed / expected * 100 : null;
    const days = [...this.days.values()].sort((a, b) => a.date.localeCompare(b.date));
    for (const day of days) {
      delete day.seen;
      day.status = day.errors ? "bad" : day.warnings ? "warn" : day.candidates ? "holiday" :
        !day.expected && !day.candles ? "closed" : "good";
    }
    const status = this.severities.ERROR ? "ERROR" : this.severities.WARNING || days.some(d => d.candidates) ?
      "WARNING" : coverage === null ? "UNKNOWN" : "OK";
    return {
      symbol: this.symbol, timeframe: this.timeframe, start_date: dateKey(this.from),
      end_date: dateKey(this.to - 1), actual_start: iso(this.first), actual_end: iso(this.last),
      total_ticks: this.tickCount, total_candles: this.candleCount,
      missing_candles: missing, maximum_gap_seconds: maximum / 1000, duplicate_records: this.duplicates,
      invalid_records: this.invalid, download_errors: this.downloadErrors, decode_errors: this.decodeErrors,
      expected_candles: completeCalendar ? expected : null, observed_expected_candles: completeCalendar ? observed : null,
      data_coverage: coverage, coverage_estimated: coverage !== null, status, counts: this.counts,
      severities: this.severities, days, issue_samples: this.samples
    };
  }
}

module.exports = { SymbolAudit, failureCategories };
