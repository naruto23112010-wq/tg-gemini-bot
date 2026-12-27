# tg-gemini-bot

Telegram bot that answers in a group (and in DMs) using the Gemini API, running
as a Vercel serverless function. No dependencies, no build step, free tier.

## How it behaves

- **Private chat:** answers every text message.
- **Group / supergroup:** answers only when it is `@mentioned`, when someone
  replies to one of its messages, or on `/start` and `/help`. It never answers
  every message in the group.
- Ignores messages from other bots.
- Replies in the language and dialect the person wrote in, short and casual.
- Keeps the last few messages of each chat as context (in memory, bounded).
- On a Gemini quota error (HTTP 429) it replies once with a short "busy" line
  instead of failing silently.
- The webhook registers itself: the first time the site is opened, the function
  calls `setWebhook` with its own Vercel URL.

## Environment variables

| Name | Required | What it is |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | yes | token from @BotFather |
| `GEMINI_API_KEY` | yes | key from https://aistudio.google.com/apikey |
| `GEMINI_MODEL` | no | defaults to `gemini-3.5-flash-lite` |
| `WEBHOOK_SECRET` | no | if set, Telegram must send it back in `X-Telegram-Bot-Api-Secret-Token` |

Model fallback order if the default is unavailable:
`gemini-3.5-flash-lite` then `gemini-3.1-flash-lite` then `gemini-3.8-flash`.

## Deploy

1. Import this repo at https://vercel.com/new (framework preset: Other).
2. Add the environment variables above before the first deploy.
3. Deploy, then open the production URL once. You should see
   "البوت شغال / Bot is running" and the webhook is set automatically.
4. In Telegram, add the bot to the group and give it a message with `@yourbot`.

Manual webhook check:

    curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getWebhookInfo"

## Files

- `api/webhook.js` - the whole bot: Telegram update handling, Gemini call,
  per-chat context, self-registering webhook, status page on GET /.
- `vercel.json` - routes / to the function, 30s max duration.

## Netlify deployment (current host)

The bot also runs on Netlify Functions, which is the deployed variant:

- `netlify/functions/webhook.js` - the Netlify function, endpoint
  `/.netlify/functions/webhook` (self-registers the webhook on the first GET).
  Written as a legacy handler so the same file works in a repo-connected build
  and in a manual API deploy.
- `public/index.html` - static status page at `/`.
- `netlify.toml` - publish dir and functions directory, no build command.

Env vars on Netlify, same names: `TELEGRAM_BOT_TOKEN`, `GEMINI_API_KEY`
(optional `GEMINI_MODEL`, `WEBHOOK_SECRET`). Set them in
Site configuration -> Environment variables, mark them as secret values,
then Deploys -> Trigger deploy.

The Vercel variant (`api/webhook.js` + `vercel.json`) is kept as-is and still
works if a Vercel project is ever created for this repo.
