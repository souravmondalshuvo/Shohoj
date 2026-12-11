# Shohoj papers Worker

Auth proxy in front of a Cloudflare R2 bucket. Handles BRACU-gated upload,
download, and admin-only delete for the Past Papers & Notes library.

## Why this exists

R2 has no built-in authentication. This Worker verifies a Firebase ID token on
every request, ensures the email is `*@g.bracu.ac.bd` or the token has the
Firebase `admin: true` custom claim, and only then talks to the R2 bucket. The
browser never gets direct access to R2.

## Endpoints

| Method | Path        | Auth          | Purpose                                    |
| ------ | ----------- | ------------- | ------------------------------------------ |
| POST   | `/upload`   | BRACU user    | Stream a file (≤10 MB, PDF/PNG/JPEG/WebP/GIF) into R2 |
| GET    | `/download` | BRACU user    | Stream the file back                       |
| DELETE | `/file`     | Admin claim   | Delete the file from R2                    |

All endpoints expect:

- `Authorization: Bearer <Firebase ID token>` header
- Upload query params: `courseCode`, `filename`, and optional moderation-email context fields
- Download/delete query param: `path`

New uploads are stored under:

```text
papers/{COURSE}/{UPLOADER_UID}/{filename}
```

Download/delete still accept legacy `papers/{COURSE}/{filename}` paths so older
files remain accessible while new Firestore metadata is owner-scoped.

### The Java sandbox (`GET /quest-sandbox/`)

Three static files, public and unauthenticated, that have nothing to do with
papers: the page Shohoj Quest's Java engine runs in.

| Path | What it is |
| --- | --- |
| `/quest-sandbox/` | A page with one script. The game embeds it in a hidden, sandboxed frame |
| `/quest-sandbox/frame.js` | Starts the engine's worker and hands the game a channel to it |
| `/quest-sandbox/worker.js` | The engine's worker. Loads CheerpJ from its CDN |

They are served from here **because this is not the site's origin**. The engine
is third-party code that cannot carry an integrity hash, and on the site's own
origin it could reach the student's signed-in session. Here it can reach
nothing: this origin stores nothing, and the Worker's API takes a bearer token,
never a cookie.

- The page's `frame-ancestors` is the `ALLOWED_ORIGINS` list, so only the site
  can embed it. An origin added there for CORS can embed the sandbox too.
- `worker.js` is served with a policy that lets the engine load and reach
  `cjrtnc.leaningtech.com` and nothing else, this Worker's API included.
- No student code reaches this Worker. It serves the files; the code goes from
  the game to the frame inside the browser.

If the Worker is down, quests that run Java cannot start. Everything is in
`questSandbox.js`; the reasoning and its limits are in
[docs/SECURITY.md](../docs/SECURITY.md).

## One-time setup

```bash
cd worker
npm install
npx wrangler login           # opens a browser to authorize Cloudflare
```

In the Cloudflare dashboard:

1. Go to **R2** → **Create bucket** → name it `shohoj-papers`
2. (No need to make it public — the Worker proxies access)

## Deploy

```bash
cd worker
npx wrangler deploy
```

Wrangler will print the deployed URL, something like
`https://shohoj-papers.YOUR-SUBDOMAIN.workers.dev`. Copy it.

In this repo, `.github/workflows/deploy-worker.yml` also deploys the Worker on
pushes that touch `worker/**`, after `npm run test:worker` passes.

## Seat-drop email alerts (cron)

The Worker's `scheduled()` handler powers "email me when a watched seat opens,
even with Shohoj closed". On each tick it fetches the CONNECT feed once, reads
every `seatAlertWatches/{uid}` doc, edge-detects watched sections flipping
full→open against per-user state in `seatAlertState/{uid}`, and emails via
Resend. One feed fetch serves all users.

To enable it:

1. Add the cron trigger to your `wrangler.toml` (see `wrangler.example.toml`):
   ```toml
   [triggers]
   crons = ["*/2 * * * *"]
   ```
2. Redeploy: `npx wrangler deploy`.

It reuses `SERVICE_ACCOUNT_JSON` (Firestore reads/writes) and `RESEND_API_KEY`,
and additionally requires a verified **`EMAIL_FROM`** (see below). Watches are
written by the signed-in client to `seatAlertWatches/{uid}` (see
`firestore.rules`); the Worker's `seatAlertState` collection is closed to all
clients. Tail live runs with `npx wrangler tail`.

### Cron observability

Each run logs a single privacy-safe line — counts only, never UIDs or emails:

```text
seat-alert cron: users=12 watches=9 transitions=2 emailed=2 failed=0
```

If the email channel is not configured it logs a loud operational error instead
and sends nothing:

```text
seat-alert cron: email channel not configured — EMAIL_FROM is not set; skipped (no emails sent)
```

## Email delivery setup (required for alerts)

Both seat-alert and admin-upload emails go through Resend and need a verified
sender. **The Worker never falls back to a default sender.** A missing
`EMAIL_FROM`, or one set to the Resend test sender (`onboarding@resend.dev`,
which only delivers to the Resend account owner), is treated as *not configured*:
the Worker skips the send and logs an operational error rather than silently
dropping mail. So alerts do **not** deliver until the steps below are done.

1. **Verify a domain in Resend.** Resend dashboard → **Domains** → **Add
   Domain** → enter a domain you control (e.g. `shohoj.app`).
2. **Add the DNS records Resend shows you** at your DNS provider:
   - **SPF** — a `TXT` record (`v=spf1 include:...`) authorizing Resend to send.
   - **DKIM** — the `CNAME`/`TXT` record(s) Resend generates for signing.
   - (Optional but recommended) **DMARC** — a `_dmarc` `TXT` record.
   Wait for Resend to show the domain as **Verified** (DNS can take minutes–hours).
3. **Set the secrets / vars:**
   ```bash
   cd worker
   wrangler secret put RESEND_API_KEY        # Resend API key (secret)
   ```
   Then set `EMAIL_FROM` to a sender on the verified domain. Either uncomment and
   edit it in `wrangler.toml` (it is not secret):
   ```toml
   EMAIL_FROM = "Shohoj Alerts <alerts@your-verified-domain.example>"
   ```
   or set it as a secret if you prefer (`wrangler secret put EMAIL_FROM`).
4. **Redeploy:** `npx wrangler deploy`.

### Test the email path

- **Unit:** `npm run test:worker` exercises the sender-config guard and the full
  cron fan-out (drop → email, first-run seeding, disabled user, multi-user
  partial delivery, Resend failure, missing config) with mocked Resend/Firestore.
- **End-to-end (manual, after deploy):** sign in on the live site, add a *full*
  section to your Seat Status watchlist and enable email alerts, then either wait
  for that section to open or use a Resend test send from the dashboard to your
  own address to confirm SPF/DKIM pass (no spam-folder placement). Tail the
  Worker (`npx wrangler tail`) and confirm `emailed=1 failed=0` for the run.

### Production-delivery verification checklist

- [ ] Resend domain shows **Verified** (SPF + DKIM green).
- [ ] `EMAIL_FROM` uses that domain (not `onboarding@resend.dev`).
- [ ] `wrangler tail` shows `seat-alert cron: ... emailed=N failed=0`, not the
      "not configured" line.
- [ ] A real test recipient received the mail in the inbox (not spam).

## Wire it into the app

For local development, set `PAPERS_WORKER_URL` in `.env.local` and run
`npm run config:local`. The generated `js/config/runtime-config.js` sets:

```html
<script>
  window._shohoj_papers_worker_url = 'https://shohoj-papers.YOUR-SUBDOMAIN.workers.dev';
</script>
```

In production, the same value is injected from the `PAPERS_WORKER_URL` GitHub
Actions secret during the CD build.

## Env vars

Edit `wrangler.toml` if these change:

| Var                   | What it does                                           |
| --------------------- | ------------------------------------------------------ |
| `FIREBASE_PROJECT_ID` | Firebase project ID — used to validate token audience  |
| `ALLOWED_ORIGINS`     | Comma-separated CORS origins. **Production lists the live site only.** Localhost origins for `wrangler dev` come from `.dev.vars` (see "Local dev"). |
| `ADMIN_EMAIL`         | Upload-notification email recipient (admin)            |
| `ADMIN_MODERATION_URL` | Optional link included in upload-notification emails  |
| `EMAIL_FROM`          | **Verified-domain** sender for seat-alert + upload emails (see "Email delivery setup"). Required for any email to send; never falls back to a default. |

Admin authorization is not configured with an env var. It is enforced from the
Firebase ID token's `admin: true` custom claim.

Secrets:

```bash
wrangler secret put RESEND_API_KEY
```

## Assistant model providers

`POST /api/assistant` runs a tool loop over the student's own data. Three
providers can serve it, each gated by its own secret, tried in this order:

```bash
wrangler secret put GEMINI_API_KEY      # Google — FREE tier, answers first
wrangler secret put ANTHROPIC_API_KEY   # Claude — paid, catches failures
wrangler secret put OPENAI_API_KEY      # OpenAI — paid, last resort
```

**The free tier is the intended way to run this.** Shohoj is a free student
project funded by one person, so a per-token bill is the difference between
shipping the assistant and leaving it switched off. `GEMINI_API_KEY` alone runs
the whole feature at zero cost and needs no billing enabled on the Google
account. The paid providers are a net under it, not the default.

| Secrets set | Behaviour |
| ----------- | --------- |
| None | `/api/assistant` returns 503, `GET /ready` reports `assistant: false`, and both front-ends hide their launcher rather than offer a button that cannot answer |
| `GEMINI_API_KEY` only | Free tier serves every turn. When its shared quota is spent, students get a failure until it resets |
| One paid key only | That provider serves every turn |
| Free + paid | Gemini answers; on a 5xx, 429 (shared quota spent), timeout, network error or bad key, the **same turn** is retried on the next provider |

Free-tier rate limits are **per project, shared by every student** — not per
user. At peak (registration week) some turns will be refused; that is what the
paid fallback is for, if you choose to fund one. Check the current limits in
your Google AI Studio dashboard.

Fallback is whole-turn, never mid-tool-loop — the APIs express tool calling
differently, and translating a half-finished tool conversation between them
under failure conditions is not worth the bugs. It fires only on infrastructure
failure: a model that answers, refuses, or declines is a real result, and a
throwing tool executor is our own bug that would fail identically on the other
provider.

Each fallback logs `assistant_provider_fallback` with the provider and reason
(no transcript, no uid). If that event is frequent, the primary provider is
unhealthy even though students are still getting answers.

`GET /ready` reports `assistant` (any provider configured) and
`assistantFallback` (both configured). It is unauthenticated, so it reports
booleans only and never names a vendor.

### Monthly spend ceiling

The assistant runs on **one person's API key** while serving a whole campus, so
the risk that matters is not a bad answer — it is an unbounded bill. The per-uid
rate limit caps how fast one student can ask; `ASSISTANT_MONTHLY_BUDGET_USD`
(default `5`) caps what everyone together can spend in a calendar month.

- Estimated spend accumulates in Firestore at `assistantBudget/{YYYY-MM}` — no
  new binding, because the service account is already wired here.
- Each answered turn adds `tokens x price`, using the **higher** of any
  conflicting published price. Overestimating trips the ceiling early and costs
  a few unanswered questions; underestimating overshoots the number you set,
  which is the thing this exists to prevent. Your provider dashboard remains the
  source of truth for what was actually spent.
- Reaching the ceiling returns 503 `assistant_budget_exhausted` until the month
  rolls over. Setting it to `0` switches the assistant off without touching keys.
- If the ledger cannot be read, the endpoint **fails closed** — same policy as
  the paid rate limiter. No ledger, no spending.

`GET /ready` deliberately does *not* consult the ledger: it is called on every
page load by the launcher gate, and a Firestore read per page load is a poor
trade for hiding a button. An exhausted month therefore shows up when a student
actually asks, as the drawer's "temporarily unavailable" message.

Raise or lower the ceiling in `wrangler.toml` and redeploy:

```bash
npx wrangler deploy
```

If the email channel is not fully configured (`RESEND_API_KEY` missing, or
`EMAIL_FROM` missing / set to the Resend test sender), uploads and the cron
still run — but the emails are skipped and an operational error is logged. Email
delivery never silently uses a default sender.

After changing any of these, redeploy with `npx wrangler deploy`.

## Local dev

```bash
cp .dev.vars.example .dev.vars   # once: localhost CORS origins (+ SERVICE_ACCOUNT_JSON)
npx wrangler dev
```

Runs the Worker on `http://127.0.0.1:8787` with a local R2 stub.

`wrangler.toml` deliberately lists only the production origin in
`ALLOWED_ORIGINS` (#1043). `wrangler dev` reads `.dev.vars` (gitignored) on top
of `[vars]`, and that is where the localhost origins live. Without it, every
browser call from a local page answers `403 Forbidden origin`. A page on
localhost can no longer call the **deployed** Worker either: point
`PAPERS_WORKER_URL` at `wrangler dev` for local work against the Worker.

## Admin session checks

Routes that use the `admin` claim (`DELETE /file`, and `GET /download` when
reading another campus's paper or someone else's unapproved upload) also
require, on top of a valid token (#1043, `adminSession.js`):

- **A recent sign-in.** `auth_time` must be within 30 minutes. Otherwise the
  route answers `401 { code: "reauth_required" }`, and the admin dashboard
  prompts a re-sign-in.
- **A live account.** Identity Toolkit `accounts:lookup` must show the account
  exists, is not disabled, and that the token's `auth_time` is not before
  `validSince`, which moves when sessions are revoked. Otherwise the answer is
  `401 { code: "account_revoked" }`. Lookups are cached for 60 s per uid.

The lookup uses `SERVICE_ACCOUNT_JSON` with the `identitytoolkit` OAuth scope.
The service account needs permission to read Firebase Auth users
(`firebaseauth.users.get`, held by the Firebase Admin SDK service agent role
that `firebase-adminsdk-*` keys carry). If the lookup fails for any reason, the
admin action is refused with `503 { code: "admin_check_unavailable" }`. It
fails **closed** on purpose. Student routes never run this check.

- **Bounded.** The service-account token exchange and `accounts:lookup` each
  give up after 8 s (`googleCallSignal()` in `adminSession.js`). A timeout is
  a lookup failure, so the answer is the same fail-closed 503.
- **Not cached.** A download that used admin power answers
  `Cache-Control: private, no-store`, so the browser cannot reopen it later
  without the Worker re-running the check. Student downloads keep
  `private, max-age=300`.
- **Demotion is immediate.** `npm run set:admin -- <uid> --revoke` removes the
  claim **and** revokes the user's refresh tokens. That moves `validSince`
  forward, so tokens issued before the demotion, which still say
  `admin: true`, are refused within the 60 s cache.
- **Clients:** the legacy dashboard, the Papers tab and the shell Papers route
  turn `reauth_required` into a re-sign-in popup, then retry once. The other
  two codes are shown as a message.

**Known limitation.** These checks cover Worker routes only. Admin actions
that write straight to Firestore (approve a paper, delete a review, dismiss a
report) are authorised by Firestore rules, which see the `admin` claim but not
`validSince`. A revoked or demoted admin's unexpired ID token (at most an hour
old) can still make those writes until it expires. Closing that means moving
those writes behind a Worker route.
