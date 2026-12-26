function timezone(spec = "UTC") {
  const fixed = /^UTC([+-])(\d{2}):(\d{2})$/.exec(spec);
  let fixedMinutes = null;
  if (fixed) {
    const hours = Number(fixed[2]), minutes = Number(fixed[3]);
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes)) throw new Error("UTCオフセットが不正です。");
    fixedMinutes = (hours * 60 + minutes) * (fixed[1] === "-" ? -1 : 1);
  }
  const formatter = fixed ? null : new Intl.DateTimeFormat("en-CA", {
    timeZone: spec, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  });
  let lastMinute, cachedOffset;
  function offsetAt(time) {
    if (fixedMinutes !== null) return fixedMinutes * 60000;
    const minute = Math.floor(time / 60000);
    if (minute === lastMinute) return cachedOffset;
    const fields = Object.fromEntries(formatter.formatToParts(new Date(time)).map(p => [p.type, p.value]));
    cachedOffset = Date.UTC(+fields.year, +fields.month - 1, +fields.day, +fields.hour, +fields.minute, +fields.second) -
      Math.floor(time / 1000) * 1000;
    lastMinute = minute;
    return cachedOffset;
  }
  function parts(time) {
    const offset = offsetAt(time);
    const iso = new Date(time + offset).toISOString();
    const mins = Math.abs(offset / 60000);
    const suffix = offset === 0 ? "Z" : (offset < 0 ? "-" : "+") +
      String(Math.floor(mins / 60)).padStart(2, "0") + ":" + String(mins % 60).padStart(2, "0");
    return { date: iso.slice(0, 10).replaceAll("-", "."), time: iso.slice(11, 23),
      iso: iso.slice(0, 23) + suffix, offsetMinutes: offset / 60000 };
  }
  function bucketStart(time, minutes) {
    const step = minutes * 60000;
    const offset = offsetAt(time);
    const localStart = Math.floor((time + offset) / step) * step;
    let utc = localStart - offset;
    for (let i = 0; i < 3; i++) {
      const next = localStart - offsetAt(utc);
      if (next === utc) break;
      utc = next;
    }
    return utc;
  }
  return { name: spec, parts, offsetAt, bucketStart };
}

module.exports = { timezone };
