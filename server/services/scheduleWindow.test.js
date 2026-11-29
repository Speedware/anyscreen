const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isDate, localClock, isActive, overlaps, hasShow } = require('./scheduleWindow');

const schedule = (days, start, end, first = null, last = null) => ({
  days_of_week: JSON.stringify(days), start_time: start, end_time: end, start_date: first, end_date: last,
});
const moscow = (iso) => localClock(new Date(iso), 'Europe/Moscow');

test('accepts calendar dates only', () => {
  assert.equal(isDate('2028-02-29'), true);
  for (const date of ['2027-02-29', '2028-02-30', '2028-2-01', '0000-01-01', null]) {
    assert.equal(isDate(date), false);
  }
});

test('uses inclusive local dates and an exclusive end time', () => {
  const window = schedule([1, 2], '00:00', '01:00', '2026-06-08', '2026-06-09');
  assert.equal(isActive(window, moscow('2026-06-07T20:59:00Z')), false);
  assert.equal(isActive(window, moscow('2026-06-07T21:00:00Z')), true);
  assert.equal(isActive(window, moscow('2026-06-08T21:59:00Z')), true);
  assert.equal(isActive(window, moscow('2026-06-08T22:00:00Z')), false);
  assert.equal(isActive(window, moscow('2026-06-09T21:00:00Z')), false);
});

test('matches overnight hours to the weekday when the show started', () => {
  const window = schedule([0], '23:00', '01:00');
  assert.equal(isActive(window, moscow('2026-06-07T21:30:00Z')), true);
  assert.equal(isActive(window, moscow('2026-06-07T22:00:00Z')), false);
  assert.equal(isActive(window, moscow('2026-06-08T21:30:00Z')), false);
  assert.equal(overlaps(window, schedule([1], '00:30', '01:30')), true);
  assert.equal(overlaps(window, schedule([0], '00:30', '01:30')), false);
});

test('starts overnight shows only inside the period and stops at its last midnight', () => {
  const december = schedule([0, 1, 2, 3, 4, 5, 6], '23:00', '01:00', '2026-12-01', '2026-12-07');
  assert.equal(isActive(december, moscow('2026-11-30T21:30:00Z')), false);
  assert.equal(isActive(december, moscow('2026-12-01T20:30:00Z')), true);
  assert.equal(isActive(december, moscow('2026-12-01T21:30:00Z')), true);
  assert.equal(isActive(december, moscow('2026-12-06T21:30:00Z')), true);
  assert.equal(isActive(december, moscow('2026-12-06T22:00:00Z')), false);
  assert.equal(isActive(december, moscow('2026-12-07T20:30:00Z')), true);
  assert.equal(isActive(december, moscow('2026-12-07T20:59:00Z')), true);
  assert.equal(isActive(december, moscow('2026-12-07T21:00:00Z')), false);
  assert.equal(isActive(december, moscow('2026-12-07T21:30:00Z')), false);

  const mondayNight = schedule([1], '23:00', '01:00', '2026-06-08', '2026-06-08');
  assert.equal(isActive(mondayNight, moscow('2026-06-08T20:30:00Z')), true);
  assert.equal(isActive(mondayNight, moscow('2026-06-08T21:30:00Z')), false);
  assert.equal(overlaps(mondayNight, schedule([2], '00:30', '01:30')), false);
  assert.equal(overlaps(schedule([1], '23:00', '01:00', '2026-06-08', '2026-06-09'), schedule([2], '00:30', '01:30')), true);
});

test('detects periods without a single show', () => {
  assert.equal(hasShow(schedule([1], '23:00', '01:00', '2026-06-08', '2026-06-08')), true);
  assert.equal(hasShow(schedule([2], '23:00', '01:00', '2026-06-08', '2026-06-08')), false);
  assert.equal(hasShow(schedule([2], '09:00', '10:00', '2026-06-08', '2026-06-08')), false);
  assert.equal(hasShow(schedule([1], '09:00', '10:00', '2026-06-08', '2026-06-08')), true);
  assert.equal(hasShow(schedule([3], '09:00', '10:00', '2026-06-01', '2027-06-01')), true);
  assert.equal(hasShow(schedule([3], '09:00', '10:00')), true);
});

test('treats 23:59 as the end of the day', () => {
  const evening = schedule([1], '22:00', '23:59', '2026-12-07', '2026-12-07');
  assert.equal(isActive(evening, moscow('2026-12-07T20:59:00Z')), true);
  assert.equal(isActive(evening, moscow('2026-12-07T21:00:00Z')), false);
  assert.equal(overlaps(evening, schedule([1], '23:30', '23:59')), true);
  assert.equal(overlaps(schedule([1], '09:00', '21:00'), schedule([1], '21:00', '23:59')), false);
});

test('requires an actual common weekday, date and time', () => {
  const monday = schedule([1], '08:00', '12:00', '2026-06-08', '2026-06-15');
  assert.equal(overlaps(monday, schedule([1], '09:00', '10:00', '2026-06-09', '2026-06-14')), false);
  assert.equal(overlaps(monday, schedule([1], '09:00', '10:00', '2026-06-15', '2026-06-16')), true);
  assert.equal(overlaps(monday, schedule([1], '12:00', '13:00')), false);
  assert.equal(overlaps(monday, schedule([1], '12:00', '12:00')), false);
});
