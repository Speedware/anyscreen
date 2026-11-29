const DAY_MS = 86_400_000;
const DAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const formatters = new Map();

const dayNumber = (date) => Date.parse(`${date}T00:00:00Z`) / DAY_MS;
const minuteOfDay = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const weekday = (day) => ((day + 4) % 7 + 7) % 7;

function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return false;
  const day = dayNumber(value);
  return Number.isFinite(day) && new Date(day * DAY_MS).toISOString().slice(0, 10) === value;
}

function localClock(now, timezone) {
  if (!formatters.has(timezone)) {
    formatters.set(timezone, new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }));
  }
  const parts = Object.fromEntries(formatters.get(timezone).formatToParts(now).map(({ type, value }) => [type, value]));
  return { date: `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day}`, day: DAY_INDEX[parts.weekday], minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

function windows(row) {
  const start = minuteOfDay(row.start_time);
  const end = row.end_time === '23:59' ? 1440 : minuteOfDay(row.end_time);
  const first = row.start_date ? dayNumber(row.start_date) : -Infinity;
  const last = row.end_date ? dayNumber(row.end_date) : Infinity;
  let days;
  try { days = JSON.parse(row.days_of_week); } catch { return []; }
  if (!Array.isArray(days)) return [];
  if (start === end) return [];
  if (start < end) return [{ start, end, first, last, days }];
  const result = [{ start, end: 1440, first, last, days }];
  if (end > 0) result.push({ start: 0, end, first: first + 1, last, days: days.map((d) => (d + 1) % 7) });
  return result;
}

function hasShow(row) {
  const [first] = windows(row);
  if (!first) return false;
  if (!Number.isFinite(first.first) || !Number.isFinite(first.last)) return first.days.length > 0;
  for (let day = first.first; day <= Math.min(first.last, first.first + 6); day += 1) {
    if (first.days.includes(weekday(day))) return true;
  }
  return false;
}

function isActive(row, clock) {
  const date = dayNumber(clock.date);
  return windows(row).some((w) => date >= w.first && date <= w.last && w.days.includes(clock.day)
    && clock.minute >= w.start && clock.minute < w.end);
}

function overlaps(a, b) {
  const right = windows(b);
  return windows(a).some((x) => right.some((y) => {
    if (x.start >= y.end || y.start >= x.end) return false;
    const first = Math.max(x.first, y.first);
    const last = Math.min(x.last, y.last);
    if (first > last) return false;
    return x.days.some((d) => y.days.includes(d) && (!Number.isFinite(first) || !Number.isFinite(last)
      || first + (d - weekday(first) + 7) % 7 <= last));
  }));
}

module.exports = { isDate, localClock, isActive, overlaps, hasShow };
