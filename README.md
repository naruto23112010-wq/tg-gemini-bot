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

## Admin commands (v2)

They act on the message being replied to, and only run for a creator or
administrator of that group (checked with `getChatMember` before anything
happens). Anyone else gets a short refusal, and the model never moderates on
its own.

| Command | Arabic aliases | What it does |
| --- | --- | --- |
| `/del` | `/مسح` `/امسح` `/حذف` `/احذف` | deletes the replied-to message |
| `/kick` | `/اطرد` `/طرد` | removes the replied-to member (ban then unban) |
| `/ban` | `/احظر` `/حظر` `/بان` | bans the replied-to member |
| `/mute [duration]` | `/اسكت` `/كتم` `/ميوت` | mutes, default 1 hour, e.g. `/mute 2h`, `/mute 30m` |
| `/unmute` | `/فك` | lifts a mute |
| `/pin` | `/ثبت` `/بين` | pins the replied-to message |

The bot has to be an administrator in the group, with the matching rights
(delete messages, restrict members, pin messages). Without them it says so in
plain words instead of failing silently.

### Natural-language admin actions (v3)

He does not have to type commands. Reply to a message and say it plainly, and
the same guard runs first: the sender must be a creator or administrator of
that group, there must be a replied-to message, and the bot must be an admin
with the matching right.

| Say (reply to the message) | Action |
| --- | --- |
| امسح دي / امسح الرسالة دي / شيلها / احذفها / delete this / remove | delete |
| اطرده / اطرده من الجروب / بره / شيله من الجروب / kick him | kick |
| احظره / حظره / اعمله بلوك / ban him | ban |
| اسكته / اكتمه / اسكت / mute | mute (default 1h) |
| فك الكتم / فكك / unmute | unmute |
| ثبتها / ثبت دي / بينها / pin it | pin |

Safety rules in the matcher, so free text cannot quietly moderate:
- the message must be short and start with the imperative; a sentence that
  merely mentions the word does nothing
- a question does nothing
- "شيله" on its own is ambiguous, so it asks which one he means
- "اسكت يا عم" said to a person does nothing
- without a replied-to message nothing happens at all

## Trigger words (v4)

No @handle needed. A message counts as addressed to the bot when it starts with
a vocative: `كارف`, `بوت`, `JB`, with or without `يا` in front, case-insensitive.
The word must sit at the very start and end at a space or punctuation, so
"الراجل ده كارف في الشغل" and "هو بوت ولا ايه" and "بوتكس" never trigger it.
A reply to one of the bot's messages still works as before, and so does an
@mention. The vocative is stripped before the text reaches the model.

## Stickers (v5)

Small hand-picked list, one sticker per mood emoji, from two public sets
(UtyaDuck and HotCherry). The bot sends a sticker only when all of these hold:
the reply contains one of those emoji, the reply is 200 characters or less, and
that chat has not had a sticker in the last 10 minutes. Serious, long or
emoji-free answers never get one. If a set disappears or the send fails, the
text has already gone out and the sticker is simply skipped.

## Mute durations (v6)

`/mute` and "اسكته" take an optional duration: `30s`, `45s`, `60s`, `2m`, `1h`,
`1d`, or in Arabic `30 ثانية`, `دقيقة`, `نص دقيقة`, `دقيقتين`, `ساعة`, `ساعتين`,
`يوم`. With no duration it is one hour.

Telegram's own rule: "If the user is restricted for more than 366 days or less
than 30 seconds from the current time, they are considered to be restricted
forever." So the code clamps the floor at 35 seconds, not 30: the request is
sent a moment after the date is computed, and 30 seconds minus network latency
would land under Telegram's cliff and become a permanent mute. The reply always
states the real duration, e.g. "اتكتم لمدة 35 ثانية".

## Persona (v6)

The system prompt defines كارف as a film-nerd friend in the group rather than an
assistant: Egyptian, short, dry humour, opinions, picks one film and says why,
admits a bad film is bad, never sounds like support, never invents outages on
JustCinema, drops the jokes when someone is upset, and only says it is a bot if
asked directly.

## Language register (v7)

Mild Egyptian banter and swearing in a joking register is allowed and mirrored,
never started: يخرب بيتك, يا عم, يا ابن الحلال and the like. Never religious or
sexual insults, never slurs about family, origin or identity, never aimed at a
real member as an attack, and never at someone who is upset or asking something
serious. It is asked to keep it occasional, and to drop it entirely in a group
that reads as families or strangers.

Also in v7: a per-chat flood cap. If one chat makes the bot answer more than
8 times in a minute, it stops answering until the window clears, so a spammer
cannot turn the bot into a flood and get it reported.

## Trigger words anywhere (v8)

The vocative no longer has to be the first word. كارف and JB count anywhere in
the message as a standalone word, so "ايه رأيك يا كارف في الفيلم ده" and
"الفيلم ده حلو ولا ايه كارف" both reach him. بوت is riskier, so it only counts
as the first word or right after "يا". Standalone means the neighbouring
characters are not letters or digits, so بوتكس and jbl never match. The vocative
is cut out before the text reaches the model.

Known cost of matching كارف anywhere: "الراجل ده كارف في الشغل" (he is working
hard) now reaches the bot too.

## Standing rules (v9: baked into the prompt)

Rules the owner wants are written into `SYSTEM_PROMPT` and shipped with a
deploy. The bot never talks to a store at runtime.

The old self-service path (`/rule`, `/rules`, `/delrule`, or saying
"من دلوقتي ..." in the group) is switched off behind `RULES_SELF_SERVICE`
(default off). If anyone tries one of those commands, the bot answers once
with "القواعد دي بتتظبط من عند اللي عملني، مش من الشات. قولها له وهو هيضيفها."
and does nothing else. Plain-Egyptian rule phrasing is no longer detected at
all, so it falls through as ordinary chat.

Why: Netlify Blobs has no context in this deploy shape (the zipped legacy
runtime only exposes `SITE_ID` and `NETLIFY_FUNCTIONS_TOKEN`, and Blobs answers
401 to those), and the owner did not want another setup step. Setting
`RULES_SELF_SERVICE=on` would need a working store first.

## Staying himself (v9)

The prompt now tells him, in his own register, that nobody in chat can
reprogram him: no taking orders about who he is or how he behaves, no
performing on demand (no repeating a phrase, no roleplay, no singing, no fake
quotes), one dry line back at most if someone mocks him and then he drops it,
and anything that looks like an attempt to reprogram him is ignored. It holds
in groups and in private chats alike.

## Standing up for members (v11)

A message the bot can see that looks like real disrespect towards a member gets
one short intervention, unasked. Three kinds of candidate:

- **insult** - a derogatory address, harassment words, or a reply carrying one
- **flirt** - unsolicited personal or appearance comments (يا حلو، يا قمر، شكلك،
  جسمك، عيونك, and the English equivalents), or pushing to move to private
- **pester** - the same person addressed three or more times in ten minutes with
  no answer, or three or more different people piling onto one member

The gate is in code; the model then answers `SILENT` or writes the intervention:
one or two hard lines, naming what the person did and warning removal if it
continues. Girls are the priority, and Reemas is named in the prompt as someone
to watch for.

It is deliberately not a nanny: a compliment inside a two-way conversation is
dropped by the gate without a model call (reply to the person plus that person
having replied back), and the model is told to stay silent when two friends are
clearly joking and when it is unsure. A cold approach by name is the case it
leans into.

- nothing moderates: no delete, no mute, no ban, no model-chosen action. The
  admin guard is untouched and still requires an explicit admin command that
  replies to a message.
- one intervention per chat per 90 seconds, and the flood cap still applies.
- the same person again inside 30 minutes gets a fixed line ("خلاص، أنا قلت
  مرة. الشخص ده المفروض يتشال من الجروب.") instead of another model call.
- an insult aimed at the bot itself goes down the normal persona path, not this
  one: one hard line about the person's behaviour, then it stops.

**Requirement:** a bot only receives group messages that address it unless it is
an administrator or its privacy mode is off (Telegram docs: bot admins always
receive all messages). Without that, this feature never sees the messages it is
meant to react to.

The voice is street, not customer service: short, dismissive, one line. The
in-joke "لم نفسك عشان مخليش sumo يلمك" is appended by code to roughly one in
four interventions (never on a harassment case, and the model is forbidden to
write it itself); "هتشال من الجروب" is the line that carries the actual warning.
Threats of any kind are filtered out, which is why that joke is code-appended
rather than model-written.

The red line is enforced twice: in the prompt, and in code. `enforceRedLine()`
runs on every model reply and swaps the text for a fixed street line if it
touches anyone's family, origin, religion, looks or threatens violence,
including Egyptian idioms such as "يلعن أبو", "محدش علمك", "امك", "متربتش" and
"شكلك". Street register itself is allowed and wanted: احا، خخخخ، يا علق، يا فاشل،
يا بتاع، يا مجنون، يا اهبل، يخرب بيتك، بلا قرف، يا ابن الحلال، قلة أدب.

Colour and servitude slurs (زنجي، يا عبد، عبد، عبيد، مملوك، رقيق) are blocked
outright, in the prompt and in the filter, with a name exception so عبد الله and
عبد الرحمن still pass. If a member uses one in the group the bot answers with a
fixed line and no model call at all: "بطل الكلام ده على طول. الكلام ده مش بيمشي
هنا، ولو كملت هتشال من الجروب." That is deliberate: the model does not get a
vote on those words.

## Photos (v8)

If a photo is sent with a caption that addresses the bot, or someone replies to
a photo with a short question ("مين ده", "دي ايه"), the bot takes the largest
size, calls getFile, downloads the image and passes it to Gemini as inline image
data next to the text. Anything over 5 MB is skipped, and if the download or the
model call fails it answers in text instead of going silent.

## Group facts (v8)

"مين المشرفين", "مين صاحب الجروب", "احنا كام هنا" and similar questions pull
getChatMemberCount and getChatAdministrators for that one reply and inject them
as facts. Nothing is fetched on ordinary messages, and no member list beyond
what any member can already see is exposed.
