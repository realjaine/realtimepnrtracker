// Hourly job: check every PNR that is due, notify only on change.
//
// Free-tier limits this is written around (Workers Free): ~50 subrequests and ~50 D1 queries
// per invocation. So: one D1 batch per PNR, and a cap on PNRs and Telegram sends per run.
// Anything left over stays "due" and is picked up by the next hourly run.
import {
  cacheGetFresh,
  dueSubs,
  deleteChatStmt,
  deletePnrStmt,
  deleteSubStmt,
  getUsage,
  num,
  purgeStmts,
  touchCheckedStmt,
  updateAfterCheckStmt,
} from './db.js';
import { changeMessage, statusMessage, stoppedMessage } from './format.js';
import { describeChanges, hasChanged, stopReason } from './pnr.js';
import { lookupPnr } from './status.js';
import { sendMessage } from './telegram.js';

const CACHE_MS = 10 * 60 * 1000;
const SUBREQUEST_BUDGET = 45; // stay under the 50 limit

const invalidText = {
  invalid: 'This PNR is no longer valid, so I stopped tracking it.',
  flushed: 'This PNR has been flushed (journey over), so I stopped tracking it and deleted it.',
};

export async function runCron(env, now = Date.now()) {
  const db = env.DB;
  const summary = { due: 0, apiCalls: 0, sent: 0 };

  await db.batch(purgeStmts(db, now));
  const due = await dueSubs(db, now);
  summary.due = due.length;
  if (due.length === 0) return summary;

  const usage = await getUsage(db, now);
  const cacheMap = await cacheGetFresh(db, now - CACHE_MS);

  // Group by PNR so 50 users tracking one PNR cost one API call. `due` is already ordered by soonest journey.
  const groups = new Map();
  for (const sub of due) {
    if (!groups.has(sub.pnr)) groups.set(sub.pnr, []);
    groups.get(sub.pnr).push(sub);
  }

  const maxPnrs = num(env.MAX_PNRS_PER_RUN, 15);
  let subrequests = 0;
  let processed = 0;

  for (const [pnr, subs] of groups) {
    if (processed >= maxPnrs || subrequests >= SUBREQUEST_BUDGET) break;
    processed += 1;

    const { result, statements, usedApi } = await lookupPnr(env, pnr, {
      now,
      maxAgeMs: CACHE_MS,
      usage,
      cached: cacheMap.get(pnr),
    });
    if (usedApi) {
      subrequests += 1;
      summary.apiCalls += 1;
    }

    // Out of data budget: stop calling the API this run; users keep their place for the next run.
    if (!result.ok && result.reason === 'budget') {
      if (statements.length) await db.batch(statements);
      break;
    }

    // Temporary trouble (or PNR not generated yet): try again next run, don't touch subscriptions.
    if (!result.ok && ['unavailable', 'config', 'not_generated'].includes(result.reason)) {
      if (statements.length) await db.batch(statements);
      continue;
    }

    // PNR is dead: tell everyone and delete it.
    if (!result.ok) {
      for (const sub of subs) {
        if (subrequests >= SUBREQUEST_BUDGET) break;
        subrequests += 1;
        await sendMessage(env, sub.chat_id, invalidText[result.reason] ?? invalidText.invalid);
      }
      statements.push(deletePnrStmt(db, pnr));
      await db.batch(statements);
      continue;
    }

    const snapshot = result.snapshot;
    const stop = stopReason(snapshot, now);

    for (const sub of subs) {
      if (subrequests >= SUBREQUEST_BUDGET) break;

      let prev = null;
      try {
        prev = sub.last_snapshot ? JSON.parse(sub.last_snapshot) : null;
      } catch {
        prev = null;
      }

      const changed = hasChanged(prev, snapshot);
      let text = null;
      if (stop) text = stoppedMessage(stop, snapshot, pnr);
      else if (changed) {
        text = prev
          ? changeMessage(snapshot, pnr, describeChanges(prev, snapshot), result.fetchedAt)
          : statusMessage(snapshot, pnr, { checkedAt: result.fetchedAt });
      }

      if (text) {
        subrequests += 1;
        const sent = await sendMessage(env, sub.chat_id, text);
        if (sent.ok) summary.sent += 1;
        if (!sent.ok && sent.blocked) {
          statements.push(deleteChatStmt(db, sub.chat_id)); // user blocked the bot: stop for good
          continue;
        }
        if (!sent.ok) continue; // network hiccup: leave it due so we retry next run
      }

      if (stop) statements.push(deleteSubStmt(db, sub.id));
      else if (changed) statements.push(updateAfterCheckStmt(db, sub.id, now, snapshot));
      else statements.push(touchCheckedStmt(db, sub.id, now));
    }

    if (statements.length) await db.batch(statements);
  }

  return summary;
}
