// Minimal Telegram Bot API client.

// Returns { ok: true } | { ok: false, blocked: boolean }.
// blocked = the user blocked the bot or deleted the chat, so we should stop messaging them.
export async function sendMessage(env, chatId, html) {
  const base = env.TELEGRAM_API_BASE || 'https://api.telegram.org';
  try {
    const res = await fetch(`${base}/bot${env.BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: html,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) return { ok: true };
    let description = '';
    try {
      description = (await res.json()).description ?? '';
    } catch {
      /* ignore */
    }
    return { ok: false, blocked: res.status === 403 || /chat not found/i.test(description) };
  } catch {
    return { ok: false, blocked: false };
  }
}
