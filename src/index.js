import { handleUpdate } from './bot.js';
import { runCron } from './cron.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Telegram webhook. Telegram sends our secret in this header, so random visitors can't fake updates.
    if (url.pathname === '/telegram' && request.method === 'POST') {
      if (!env.WEBHOOK_SECRET || request.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET) {
        return new Response('forbidden', { status: 403 });
      }
      let update;
      try {
        update = await request.json();
      } catch {
        return new Response('bad request', { status: 400 });
      }
      // Answer Telegram immediately; do the work in the background.
      ctx.waitUntil(
        handleUpdate(update, env).catch((e) => console.error('update failed:', e && e.message ? e.message : 'unknown')),
      );
      return new Response('ok');
    }

    if (url.pathname === '/health') return Response.json({ ok: true });

    // Everything else: the landing page in /public
    return env.ASSETS.fetch(request);
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      runCron(env).catch((e) => console.error('cron failed:', e && e.message ? e.message : 'unknown')),
    );
  },
};
