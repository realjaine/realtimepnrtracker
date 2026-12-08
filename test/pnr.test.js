import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeChanges, hasChanged, isValidPnr, normalizePnrResponse, parseJourneyDate, stopReason } from '../src/pnr.js';
import { formatIst, maskPnr, statusMessage } from '../src/format.js';
import { pnrPayload } from './helpers.js';

test('isValidPnr accepts exactly 10 digits', () => {
  assert.equal(isValidPnr('1234567890'), true);
  for (const bad of ['123456789', '12345678901', 'abcdefghij', '', null, undefined, '123 456 7890']) {
    assert.equal(isValidPnr(bad), false, String(bad));
  }
});

test('parseJourneyDate reads IST date-times from the API format', () => {
  assert.equal(parseJourneyDate('Dec 9, 2026 12:10:00 PM'), Date.UTC(2026, 11, 9, 6, 40));
  assert.equal(parseJourneyDate('Dec 9, 2026 12:10:00 AM'), Date.UTC(2026, 11, 8, 18, 40));
  assert.equal(parseJourneyDate('Jan 1, 2027 1:05:00 PM'), Date.UTC(2027, 0, 1, 7, 35));
  assert.equal(parseJourneyDate('garbage'), null);
  assert.equal(parseJourneyDate(undefined), null);
});

test('normalizePnrResponse handles the real response shape', () => {
  const r = normalizePnrResponse(pnrPayload());
  assert.equal(r.ok, true);
  assert.equal(r.snapshot.trainNumber, '12707');
  assert.equal(r.snapshot.chart, 'Chart Not Prepared');
  assert.deepEqual(r.snapshot.passengers, [{ n: 1, booking: 'WL/16', current: 'RAC/41', seat: '' }]);
});

test('normalizePnrResponse maps failure messages to reasons', () => {
  const cases = [
    [{ success: false, message: 'FLUSHED PNR' }, 'flushed'],
    [{ success: false, data: 'Invalid PNR Number' }, 'invalid'],
    [{ success: false, error: 'PNR NOT YET GENERATED' }, 'not_generated'],
    [{ success: false }, 'unavailable'],
    [null, 'unavailable'],
  ];
  for (const [input, reason] of cases) {
    const r = normalizePnrResponse(input);
    assert.equal(r.ok, false);
    assert.equal(r.reason, reason);
  }
});

test('change detection notices status, seat and chart changes only', () => {
  const a = normalizePnrResponse(pnrPayload()).snapshot;
  const same = normalizePnrResponse(pnrPayload()).snapshot;
  assert.equal(hasChanged(a, same), false);
  assert.equal(hasChanged(null, a), true);

  const moved = normalizePnrResponse(pnrPayload({ current: 'CNF/B2/41', coach: 'B2', berth: 41 })).snapshot;
  assert.equal(hasChanged(a, moved), true);
  const changes = describeChanges(a, moved);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].from, 'RAC/41');

  const charted = normalizePnrResponse(pnrPayload({ chart: 'Chart Prepared' })).snapshot;
  assert.deepEqual(describeChanges(a, charted).map((c) => c.kind), ['chart']);
});

test('stopReason: keeps tracking WL/RAC, stops on final states', () => {
  const now = Date.UTC(2026, 11, 7, 9, 0);
  assert.equal(stopReason(normalizePnrResponse(pnrPayload()).snapshot, now), null);
  assert.equal(
    stopReason(normalizePnrResponse(pnrPayload({ current: 'CNF/B2/41', chart: 'Chart Prepared', coach: 'B2', berth: 41 })).snapshot, now),
    'confirmed',
  );
  // Confirmed but chart not prepared yet: berth can still change, keep tracking
  assert.equal(stopReason(normalizePnrResponse(pnrPayload({ current: 'CNF/B2/41', coach: 'B2', berth: 41 })).snapshot, now), null);
  assert.equal(stopReason(normalizePnrResponse(pnrPayload({ current: 'CAN' })).snapshot, now), 'cancelled');
  const later = Date.UTC(2026, 11, 10, 8, 0);
  assert.equal(stopReason(normalizePnrResponse(pnrPayload()).snapshot, later), 'journey_over');
});

test('messages never contain the full PNR and are HTML-safe', () => {
  const snap = normalizePnrResponse(pnrPayload()).snapshot;
  snap.trainName = 'A<B>&C';
  const text = statusMessage(snap, '1234567890', { checkedAt: Date.UTC(2026, 11, 7, 9, 0), intervalHours: 3 });
  assert.ok(!text.includes('1234567890'));
  assert.ok(text.includes(maskPnr('1234567890')));
  assert.ok(text.includes('A&lt;B&gt;&amp;C'));
  assert.equal(formatIst(Date.UTC(2026, 11, 9, 6, 40)), '09 Dec 2026, 12:10');
});

import { normalizeIrctcDevResponse } from '../src/pnr.js';
import { devPayload } from './helpers.js';

test('irctc.dev response normalizes to the same snapshot as RapidAPI for the same ticket', () => {
  const rapid = normalizePnrResponse(pnrPayload({ current: 'RAC/31', booking: 'WL/16', berth: 31 })).snapshot;
  const dev = normalizeIrctcDevResponse(devPayload({ raw: 'RAC/31' }));
  assert.equal(dev.ok, true);
  assert.equal(dev.snapshot.trainNumber, rapid.trainNumber);
  assert.equal(dev.snapshot.chart, 'Chart Not Prepared', 'lower-case chart text is title-cased');
  assert.equal(dev.snapshot.journeyAt, rapid.journeyAt);
  // Switching source must not look like a change to the user.
  assert.equal(hasChanged(rapid, dev.snapshot), false);
});

test('irctc.dev failures map to reasons', () => {
  assert.equal(normalizeIrctcDevResponse({ success: false, message: 'Invalid PNR' }).reason, 'invalid');
  assert.equal(normalizeIrctcDevResponse({ success: false, error: 'PNR not found' }).reason, 'not_generated');
  assert.equal(normalizeIrctcDevResponse({ success: false, message: 'Flushed PNR' }).reason, 'flushed');
  assert.equal(normalizeIrctcDevResponse({}).reason, 'unavailable');
});
