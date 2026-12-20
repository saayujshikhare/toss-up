# Toss-Up

National Science Bowl practice. The student types an answer. A free AI model judges the
meaning, not the exact string, and answers in about three seconds. Only a wrong or partly
right answer opens a walkthrough chat, written in the `i-have-adhd` style: answer first,
five lines at most, one small next action. A correct answer gets a short verdict and the
next question.

## Run

```bash
bun install
bun run dev
```

Open http://127.0.0.1:4780.

## Turn on AI checks

Free.ai is on by default. It needs no key and no sign-in. The browser sends each answer to
`https://api.free.ai/v1/chat/` and gets a verdict back in about a second. The model is
`auto-fast` (Qwen 3.6 35B on Free.ai's own GPUs). You can change the id in Settings;
`auto` is the general chat model and `auto-coding` is tuned for code.

The free pool is small. With no key it is about 6,000 tokens a day, or about 8 checks. A
free Free.ai account gives 30,000 tokens a day, about 40 checks. Paste its `sk-free-...`
key in Settings. The key stays in this browser and goes straight to Free.ai.

### Or use Puter

Open Settings and click **Connect Puter** for a larger free pool. Sign in to a free Puter
account once. The checks then run on that account, at no cost to this app, and there is no
daily limit in the app. The Puter session stays in this browser.

Puter runs the model in the browser through `https://js.puter.com/v2/`. The default model
is `google/gemini-3.8-flash`. You can change it in Settings, but a bigger model can cost
your Puter account more.

### Or use an OpenRouter key

1. Open Settings and paste an OpenRouter key.
2. Or copy `.env.example` to `.env` and set `OPENROUTER_API_KEY`.

The key stays in the browser when you paste it in Settings. The server sends it to
OpenRouter. Free models cost $0. The default is `nvidia/nemotron-3.5-lightning:free`.
If it is busy the app falls back to `openrouter/free`.

OpenRouter caps free models at 50 requests a day on a new key. Add $10 of credits once to
raise the cap to 1,000 requests a day. When the cap is hit, the check stops and says why.

Puter checks first when it is connected. Without Puter and without any key, Free.ai checks
the first answers of the day. When its free pool is used up, the check stops and says why.

## Grading rules

The model gets the official answer, the accepted answers, the choices and a reference
walkthrough. It marks `correct` for equivalent wording, units and letter answers, `partial`
for a multi-part answer that is incomplete, and `incorrect` for a wrong idea. The model may
not replace the official answer. It returns one verdict and one short reason.

The AI check has a hard limit of 3.2 s. Only when the model runs past 3.2 s does the app
answer with its built-in exact check. That result carries a small "Built-in" banner
instead of a long notice. A fast error, such as a rate limit, a bad key or a dropped
connection, does not open the built-in check: the app shows the error and lets you try
again. A miss that the built-in check could not confirm is marked "Not checked" and does
not change the score.

The result card stays short. The explanation is a chat, and it opens only for `partial` or
`incorrect`. The first tutor reply is the walkthrough; the student can then ask questions.

## Question bank

102 questions: 90 from the DOE National Science Bowl sample sets (54 middle school and 36
high school), plus 12 bonus practice questions (6 middle school and 6 high school). Every
item has its official answer, accepted alternatives, a source line, and a 3 to 5 step
walkthrough. Edit `lib/questions.ts` to add or change items.

The home screen has a question type control: Mixed (toss-up and bonus), Toss-up, or
Bonus. Bonus questions use the same typed-answer check and show a small Bonus tag.

## Buzzer (live Science Bowl match)

Open `/buzzer` from the **Buzzer** link on the home page. One person hosts as the reader
and moderator. Teams join from their own tabs or devices with the 4-letter room code.

- **2 to 4 teams** per room. Each team has **1 to 4 members** (or one individual).
- **Toss-up +4 / −4.** The reader announces the subject and type, then reads the question
  and opens the buzzers. Any member can buzz.
- **5 seconds to answer.** The clock calls "Time!" on screen, then the reader still
  marks the answer correct or wrong, like a moderator. The player who buzzed is credited
  in the team stats. The 15-second buzz window and 5-second steal window close on their own.
- **Steal.** After a wrong answer, each other team gets 5 seconds to buzz and 5 seconds
  to answer. A wrong steal costs 0 points. Each team answers a toss-up at most once.
- **Bonus +10.** Only the team that answered the toss-up correctly plays the bonus:
  20 seconds, no penalty for a miss, a 5-second warning, and the same subject as the
  toss-up when the bank has one. The bonus bank has 6 items per division, so a long match
  or a repeated subject reuses a bonus item. After 20 seconds the clock calls "Time!";
  the reader still marks it.
- **Bonus off** plays toss-up only. **Divisions:** middle school, high school, or both.
- The reader screen always shows the answer key and walkthrough. Team screens show the
  answer only in the reveal, and the bonus only after a team wins the toss-up. A reload
  resumes the same room from the tab's session.
- Not simulated: interrupt and blurt penalties. The question appears on screen; the
  reader opens the buzzers and rules on answers.

Rooms live in server memory and sync over the WebSocket at `/ws`. By default the server
listens on `127.0.0.1`, so teams join from other tabs on the same computer. To let
phones or laptops on the same Wi-Fi join, start the server with `HOST=0.0.0.0`:

```bash
HOST=0.0.0.0 bun run start
```

To let teams join from anywhere, host the server on Render (see below). When `PORT` is
set, as Render does, the server listens on `0.0.0.0` at that port.

## Host on Render (free)

Render's free Web Service runs this Bun server as it is, so solo practice, AI checks and
live buzzer rooms all work. Render sets `PORT`; the server then listens on `0.0.0.0` at
that port. Locally the server still listens on `127.0.0.1:4780`.

1. Create a new empty repo on GitHub (private or public). Do not add a README, a
   `.gitignore` or a licence to it.
2. In this folder, push the code to that repo. Change `YOUR-NAME/YOUR-REPO` to your repo:

   ```bash
   git init
   git add .
   git commit -m "Toss-Up Science Bowl practice app"
   git branch -M main
   git remote add origin https://github.com/YOUR-NAME/YOUR-REPO.git
   git push -u origin main
   ```

   `.env` is ignored, so your key is not uploaded. `node_modules/`, `dist/`, `.freebuff/`
   and `.wrangler/` are ignored too.
3. Sign in at <https://dashboard.render.com> with your GitHub account. Give Render access
   to the repo if it asks.
4. Click **+ New**, then **Web Service**. Pick the repo and click **Connect**.
5. Set these fields:

   | Field | Value |
   | --- | --- |
   | Name | `toss-up` (or any name) |
   | Language | `Node` (Render adds Bun because `bun.lock` is in the repo) |
   | Build Command | `bun install` |
   | Start Command | `bun run start` |
   | Instance Type | `Free` |

   Leave `HOST` and `TOSS_UP_PORT` unset.
6. Optional: add `OPENROUTER_API_KEY` under **Environment Variables** to use a server key
   for AI checks. `/api/grade` and `/api/talk` have no sign-in and no rate limit, so
   anyone with the URL can use that key. Add one only for a private or class-only site.
   The app works without it: the browser checks answers with Free.ai or Puter.
7. Click **Deploy web service**. The log shows the server URL, then `Your service is
   live`. Open the `https://<name>.onrender.com` URL.

Each later push to `main` deploys again. The free service sleeps after 15 minutes with
no traffic and wakes in about a minute. Rooms live in server memory, so a sleep or
restart ends open rooms. The free plan gives 750 hours a month, enough for one service
all month.

## Publish to Freebuff cloud (Sites)

Freebuff Sites hosts the app on Cloudflare: a Worker script answers requests and the files
in `public/` are served as static assets. Solo practice, AI checks and saved runs work the
same way there. **Live buzzer rooms do not run on a Worker**: a Worker cannot write to a
WebSocket that another request opened, so `/ws` answers 503 on the hosted copy and the
buzzer page shows a notice. Use the local server or Render (above) for live matches.

1. Build the Worker: `bun run build` writes `dist/worker.js`. The Publish button runs
   this build, then deploys the manifest in `freebuff-site.json`.
2. Test it locally with Wrangler 4.148.0 (it needs Node.js on your PATH):
   `bun x wrangler@4.148.0 dev --local --config wrangler.local.jsonc`.
3. To deploy from the Sites tool instead of the Publish button, pass `freebuff-site.json`
   as the manifest for a preview or production environment. This project's site ID is in
   `.freebuff/site-id`.
4. To check answers with the server key, add `OPENROUTER_API_KEY` in Sites → Secrets.
   Without it, the browser still checks answers with Puter, Free.ai or a key in Settings.
   `/api/grade` and `/api/talk` have no sign-in and no rate limit: anyone who knows the
   site URL can use a server key you add. Add one only for a private or class-only site.

`.env` belongs to the local Bun server only. Do not copy it into the site files.

## Runs and drills

Every finished run is saved in this browser under `tossup.runs.v1`. The home screen lists
all saved runs with the score, your answers, the official answers, and the subjects to
drill. A run also updates the lifetime count and best score.

After a run, the summary shows a drill option for each subject with a missed or unchecked
question. The student can drill one subject or all of them in a new round. A missed
question cannot be retried in the same round.

## Files

- `server.ts` — Bun server, static files, `/ws` (live buzzer rooms)
- `lib/http.ts` — `/api/*` routes shared by the Bun server and the Worker
- `worker.ts` — Freebuff Sites entry: `/api/*` plus static assets (`bun run build`)
- `freebuff-site.json`, `wrangler.local.jsonc` — Sites deploy manifest and local Wrangler test config
- `lib/questions.ts` — question bank
- `lib/grade.ts` — local matcher and fallback feedback
- `lib/ai.ts` — OpenRouter requests
- `lib/buzzer.ts` — buzzer rooms, NSB scoring, timers and team sync
- `public/ai-core.js` — the prompts and reply parsing, shared by Puter, Free.ai and OpenRouter
- `public/app.js` — browser logic, Puter session, Free.ai and Puter checks
- `public/buzzer.html`, `public/buzzer.js`, `public/buzzer.css` — the buzzer page
- `public/` — HTML and CSS

## Credit

Questions: U.S. Department of Energy National Science Bowl sample sets,
<https://science.osti.gov/wdts/nsb/regional-competitions/resources>.
Output style: `i-have-adhd` by ayghri.
