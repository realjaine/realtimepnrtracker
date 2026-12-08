// Telegram message text (HTML parse mode). Never put a full PNR into a message: mask it.

export const escapeHtml = (s) =>
  String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');

export const maskPnr = (pnr) => `••••••${String(pnr).slice(-4)}`;

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// epoch ms -> "09 Dec 2026, 12:10" in IST
export function formatIst(ms) {
  if (!ms) return 'unknown date';
  const d = new Date(ms + 330 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getUTCDate())} ${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

function header(snapshot, pnr) {
  const train = [snapshot.trainNumber, snapshot.trainName].filter(Boolean).join(' ');
  const route = [snapshot.from, snapshot.to].filter(Boolean).join(' → ');
  const meta = [route, snapshot.cls, formatIst(snapshot.journeyAt)].filter(Boolean).join(' · ');
  return `🚆 <b>${escapeHtml(train || 'Train')}</b>\n${escapeHtml(meta)}\nPNR ${maskPnr(pnr)}`;
}

function passengerLine(p) {
  const seat = p.seat && !p.current.includes(p.seat) ? ` (${escapeHtml(p.seat)})` : '';
  const booked = p.booking && p.booking !== p.current ? `${escapeHtml(p.booking)} → ` : '';
  return `P${p.n}: ${booked}<b>${escapeHtml(p.current || 'unknown')}</b>${seat}`;
}

export function statusMessage(snapshot, pnr, { checkedAt, intervalHours } = {}) {
  const lines = [header(snapshot, pnr), '', ...snapshot.passengers.map(passengerLine)];
  lines.push(`Chart: ${escapeHtml(snapshot.chart || 'unknown')}`);
  if (checkedAt) lines.push(`<i>Checked ${formatIst(checkedAt)} IST</i>`);
  if (intervalHours) lines.push(`I'll check every ${intervalHours}h and message you only when something changes.`);
  return lines.join('\n');
}

export function changeMessage(snapshot, pnr, changes, checkedAt) {
  const lines = [`🔔 <b>Status update</b>`, header(snapshot, pnr), ''];
  for (const c of changes) {
    if (c.kind === 'chart') lines.push(`Chart: ${escapeHtml(c.from)} → <b>${escapeHtml(c.to)}</b>`);
    else lines.push(`P${c.n}: ${escapeHtml(c.from || '—')} → <b>${escapeHtml(c.to || '—')}</b>`);
  }
  lines.push(`<i>Checked ${formatIst(checkedAt)} IST</i>`);
  return lines.join('\n');
}

export function stoppedMessage(reason, snapshot, pnr) {
  const head = header(snapshot, pnr);
  if (reason === 'confirmed') return `✅ <b>All seats confirmed and chart prepared.</b>\n${head}\n\nI've stopped tracking this PNR. Have a safe journey!`;
  if (reason === 'cancelled') return `🛑 <b>This ticket shows as cancelled.</b>\n${head}\n\nI've stopped tracking it.`;
  return `🏁 <b>Journey date has passed.</b>\n${head}\n\nI've stopped tracking this PNR and deleted it.`;
}

export const HELP_TEXT = [
  '<b>Realtime PNR Tracker</b>',
  'I watch your Indian Railways PNR and message you when your waitlist / RAC / chart status changes.',
  '',
  '<b>Commands</b>',
  '/track <code>PNR</code> — start tracking (every 3h)',
  '/track <code>PNR</code> <code>hours</code> — choose 1, 2, 3, 6 or 12 hours',
  '/status <code>PNR</code> — current status of a tracked PNR',
  '/list — your tracked PNRs',
  '/interval <code>PNR</code> <code>hours</code> — change how often I check',
  '/stop <code>PNR</code> — stop tracking (or /stop all)',
  '/privacy — what I store',
  '',
  'You can also just send me a 10-digit PNR.',
].join('\n');

export const PRIVACY_TEXT = [
  '<b>What I store</b>',
  '• Your Telegram chat ID, the PNR, your chosen interval, and the last status I saw.',
  '• I never store passenger names (the data source does not give them to me).',
  '• Everything for a PNR is deleted when you /stop it, or 12 hours after the journey date.',
  '• I am not affiliated with IRCTC or Indian Railways. Status comes from a third-party data source and can be delayed — always confirm on the official IRCTC site or app before travelling.',
].join('\n');
