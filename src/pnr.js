// Parsing, normalizing and comparing PNR status data. Pure functions only (easy to test).

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const IST_OFFSET_MS = 330 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

export function isValidPnr(value) {
  return /^\d{10}$/.test(String(value ?? ''));
}

// "Dec 9, 2026 12:10:00 PM" (IST) -> epoch ms, or null if it can't be read.
export function parseJourneyDate(text) {
  const m = /^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?/i.exec(
    String(text ?? '').trim(),
  );
  if (!m) return null;
  const month = MONTHS[m[1].toLowerCase()];
  if (month === undefined) return null;
  let hour = m[4] ? parseInt(m[4], 10) : 0;
  const minute = m[5] ? parseInt(m[5], 10) : 0;
  const meridiem = m[7] ? m[7].toUpperCase() : null;
  if (meridiem === 'PM' && hour < 12) hour += 12;
  if (meridiem === 'AM' && hour === 12) hour = 0;
  return Date.UTC(parseInt(m[3], 10), month, parseInt(m[2], 10), hour, minute) - IST_OFFSET_MS;
}

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());

// Both data sources must produce identical text for the same ticket, otherwise switching
// source would look like a "change" to the user. "chart not prepared" -> "Chart Not Prepared".
const titleCase = (v) =>
  str(v)
    .toLowerCase()
    .replace(/\b[a-z]/g, (c) => c.toUpperCase());

function passengerCurrent(p) {
  const details = str(p.currentStatusDetails);
  if (details) return details;
  return [str(p.currentStatus), str(p.currentCoachId), str(p.currentBerthNo)].filter(Boolean).join('/');
}

function passengerBooking(p) {
  const details = str(p.bookingStatusDetails);
  if (details) return details;
  return [str(p.bookingStatus), str(p.bookingCoachId), str(p.bookingBerthNo)].filter(Boolean).join('/');
}

// Turns the RapidAPI JSON into either { ok: true, snapshot } or { ok: false, reason, message }.
// reason: 'invalid' | 'flushed' | 'not_generated' | 'unavailable'
export function normalizePnrResponse(json) {
  const data = json && typeof json === 'object' ? json.data : undefined;

  if (data && typeof data === 'object' && (data.pnrNumber || Array.isArray(data.passengerList))) {
    const passengers = (data.passengerList || []).map((p, i) => ({
      n: Number(p.passengerSerialNumber) || i + 1,
      booking: passengerBooking(p),
      current: passengerCurrent(p),
      seat: str(p.currentCoachId) ? `${str(p.currentCoachId)}/${str(p.currentBerthNo)}` : '',
    }));
    return {
      ok: true,
      snapshot: {
        trainNumber: str(data.trainNumber),
        trainName: str(data.trainName),
        from: str(data.sourceStation),
        to: str(data.destinationStation),
        boarding: str(data.boardingPoint),
        upto: str(data.reservationUpto),
        cls: str(data.journeyClass),
        journeyAt: parseJourneyDate(data.dateOfJourney),
        chart: titleCase(data.chartStatus),
        passengers,
      },
    };
  }

  return failureFrom(json);
}

// Maps an error-ish response body to { ok: false, reason }.
export function failureFrom(json) {
  const data = json && typeof json === 'object' ? json.data : undefined;
  const message = [json?.message, json?.error, typeof data === 'string' ? data : '', json?.data?.message]
    .map(str)
    .filter(Boolean)
    .join(' ');
  const lower = message.toLowerCase();
  if (lower.includes('flush')) return { ok: false, reason: 'flushed', message };
  if (lower.includes('not yet generated') || lower.includes('not found')) return { ok: false, reason: 'not_generated', message };
  if (lower.includes('invalid')) return { ok: false, reason: 'invalid', message };
  return { ok: false, reason: 'unavailable', message };
}

// irctc.dev: { success, data: { pnr, trainNumber, from:{code}, to:{code}, journeyDate, class,
//   chartStatus, passengers:[{ number, status, coach, seat, raw }] } }
export function normalizeIrctcDevResponse(json) {
  const data = json && typeof json === 'object' ? json.data : undefined;
  if (json?.success !== false && data && typeof data === 'object' && Array.isArray(data.passengers)) {
    const passengers = data.passengers.map((p, i) => ({
      n: Number(p.number) || i + 1,
      booking: '',
      current: str(p.raw) || [str(p.status), str(p.coach), str(p.seat)].filter(Boolean).join('/'),
      seat: str(p.coach) ? `${str(p.coach)}/${str(p.seat)}` : '',
    }));
    return {
      ok: true,
      snapshot: {
        trainNumber: str(data.trainNumber),
        trainName: str(data.trainName),
        from: str(data.from?.code),
        to: str(data.to?.code),
        boarding: str(data.from?.code),
        upto: str(data.to?.code),
        cls: str(data.class),
        journeyAt: parseJourneyDate(data.journeyDate || data.from?.time),
        chart: titleCase(data.chartStatus),
        passengers,
      },
    };
  }
  return failureFrom(json);
}

export function isChartPrepared(snapshot) {
  const chart = snapshot.chart.toLowerCase();
  return chart.includes('prepared') && !chart.includes('not');
}

// Signature of everything a user cares about. If it changes, we notify.
export function signature(snapshot) {
  return JSON.stringify({
    chart: snapshot.chart,
    p: snapshot.passengers.map((p) => [p.n, p.current, p.seat]),
  });
}

export function hasChanged(prev, next) {
  if (!prev) return true;
  return signature(prev) !== signature(next);
}

// Human-readable list of what changed between two snapshots.
export function describeChanges(prev, next) {
  const lines = [];
  if (!prev) return lines;
  if (prev.chart !== next.chart) lines.push({ kind: 'chart', from: prev.chart, to: next.chart });
  for (const p of next.passengers) {
    const before = prev.passengers.find((x) => x.n === p.n);
    if (!before) continue;
    if (before.current !== p.current || before.seat !== p.seat) {
      lines.push({ kind: 'passenger', n: p.n, from: before.current, to: p.current, seat: p.seat });
    }
  }
  return lines;
}

const isConfirmed = (status) => /^CNF/i.test(status);
const isCancelled = (status) => /^(CAN|CANCEL)/i.test(status);

// Returns null if tracking should continue, or a reason string if it should stop.
export function stopReason(snapshot, now) {
  if (snapshot.journeyAt && now > snapshot.journeyAt + 12 * HOUR) return 'journey_over';
  const ps = snapshot.passengers;
  if (ps.length > 0 && ps.every((p) => isCancelled(p.current))) return 'cancelled';
  if (ps.length > 0 && isChartPrepared(snapshot) && ps.every((p) => isConfirmed(p.current))) return 'confirmed';
  return null;
}
