// Run once after deploying. Points Telegram at your Worker and sets the bot's menu + description.
//
// PowerShell:
//   $env:BOT_TOKEN="..."; $env:WEBHOOK_SECRET="..."; $env:WORKER_URL="https://realtimepnrtracker.<subdomain>.workers.dev"
//   npm run set-webhook
const { BOT_TOKEN, WEBHOOK_SECRET, WORKER_URL } = process.env;

if (!BOT_TOKEN || !WEBHOOK_SECRET || !WORKER_URL) {
  console.error('Set BOT_TOKEN, WEBHOOK_SECRET and WORKER_URL first (see the comment at the top of this file).');
  process.exit(1);
}

async function call(method, body) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  console.log(method, json.ok ? 'OK' : `FAILED: ${json.description}`);
  return json.ok;
}

const ok = await call('setWebhook', {
  url: `${WORKER_URL.replace(/\/$/, '')}/telegram`,
  secret_token: WEBHOOK_SECRET,
  allowed_updates: ['message'],
  drop_pending_updates: true,
});

await call('setMyCommands', {
  commands: [
    { command: 'track', description: 'Track a PNR: /track 1234567890 [hours]' },
    { command: 'status', description: 'Current status of a tracked PNR' },
    { command: 'list', description: 'Your tracked PNRs' },
    { command: 'interval', description: 'Change check interval' },
    { command: 'stop', description: 'Stop tracking a PNR (or all)' },
    { command: 'privacy', description: 'What I store' },
    { command: 'help', description: 'How this works' },
  ],
});

await call('setMyShortDescription', {
  short_description: 'Free Indian Railways PNR tracker. Get a Telegram alert when your waitlist/RAC status changes.',
});
await call('setMyDescription', {
  description:
    'Send me your 10-digit PNR and I will message you whenever your waitlist, RAC or chart status changes. Free and open source. Not affiliated with IRCTC.',
});

process.exit(ok ? 0 : 1);
