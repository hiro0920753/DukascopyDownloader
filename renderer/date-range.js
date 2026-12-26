// The end date is the last complete UTC day. Month presets use calendar
// months with a day-of-month clamp, rather than fixed 30-day approximations.
function recentRange(preset, now = new Date()) {
  const endExclusive = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const end = new Date(+endExclusive - 86400000);
  const start = new Date(endExclusive);
  const match = /^(\d+)(d|m)$/.exec(preset);
  if (!match) throw new Error("期間の指定が不正です。");
  const amount = Number(match[1]);
  if (match[2] === "d") {
    start.setUTCDate(start.getUTCDate() - amount);
  } else {
    const day = start.getUTCDate();
    start.setUTCDate(1);
    start.setUTCMonth(start.getUTCMonth() - amount);
    const lastDay = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
    start.setUTCDate(Math.min(day, lastDay));
  }
  return { from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10) };
}

if (typeof module !== "undefined") module.exports = { recentRange };
