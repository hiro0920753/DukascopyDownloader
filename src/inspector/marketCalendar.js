// FX Data Inspector (MIT, Copyright 2026 Hiro): fixed holiday candidates.
// Use New York session boundaries rather than whole UTC weekend days.
const currencies = new Set(["USD", "EUR", "JPY", "GBP", "AUD", "NZD", "CAD", "CHF"]);
const dayMs = 86400000;
const hourMs = 3600000;
const ny = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hour: "numeric", hourCycle: "h23"
});

function isFx(symbol) {
  return symbol.length === 6 && currencies.has(symbol.slice(0, 3)) &&
    currencies.has(symbol.slice(3));
}

function createCalendar(symbol) {
  const known = isFx(symbol);
  const sessions = new Map();
  function daySession(day) {
    if (!sessions.has(day)) {
      const weekday = new Date(day).getUTCDay();
      const offset = 12 - Number(ny.format(new Date(day + 12 * hourMs)));
      const boundary = day + (17 + offset) * hourMs;
      sessions.set(day, weekday === 6 ? null :
        weekday === 0 ? [boundary, day + dayMs] :
        weekday === 5 ? [day, boundary] : [day, day + dayMs]);
    }
    return sessions.get(day);
  }
  function open(start, end) {
    for (let day = Math.floor(start / dayMs) * dayMs; day < end; day += dayMs) {
      const session = daySession(day);
      if (session && start < session[1] && end > session[0]) return true;
    }
    return false;
  }
  function candidate(time) {
    const date = new Date(time);
    const key = date.toISOString().slice(5, 10);
    if (!known) return null;
    if (["01-01", "12-25", "12-26"].includes(key)) return "holiday_candidate";
    if (["12-24", "12-31"].includes(key)) return "short_session_candidate";
    return null;
  }
  return { known, open, candidate };
}

module.exports = { createCalendar, isFx, dayMs, hourMs };
