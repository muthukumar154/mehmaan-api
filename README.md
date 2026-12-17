# Mehmaan AI — API

Conversational sales agent for hotels. NestJS 11 API with two databases:
MongoDB Atlas for application data, Supabase Postgres + pgvector for the
knowledge base.

The staff workspace and the marketing site are a separate app,
[`muthukumar154/mehmaan-web`](https://github.com/muthukumar154/mehmaan-web). It
talks to this API from the browser with the Better Auth session cookie.

## Stack

| Area | Choice |
|---|---|
| Runtime | Node 24, NestJS 11, TypeScript strict |
| App data | MongoDB Atlas via Prisma (`prisma/mongo`) |
| Knowledge base | Supabase Postgres + pgvector via Prisma (`prisma/kb`) |
| Auth | Better Auth (email/password, organization, admin) |
| Models | OpenAI primary, Gemini failover, deterministic dev model |
| Validation | Zod |
| Observability | Sentry, Langfuse Cloud |

## Requirements

- Node 24+, pnpm 11
- A MongoDB **replica set** (Atlas or a local single-node replica set). Prisma's
  MongoDB connector runs every write inside a transaction, so a standalone
  `mongod` fails with `P2031`. This is a hard requirement, not a preference.
- A Supabase project with the `vector` and `pg_trgm` extensions available.

## Setup

```bash
pnpm install
cp .env.example .env          # then fill in the connection strings
pnpm db:generate              # generate both Prisma clients
pnpm kb:apply-schema          # apply the KB DDL (pgvector, HNSW, FTS, trigram)
pnpm db:push:mongo            # sync Mongo collections and declarative indexes
pnpm db:indexes               # re-create the TTL and nested-field indexes
pnpm start:dev
```

Then start the workspace from its own checkout with `pnpm dev` (port 3001).
`CORS_ORIGIN` in this app's `.env` must list that origin, or the browser session
cookie is rejected on every request.

`GET /api/health` reports each dependency as `up`, `down` or `not_configured`.
It also reports `jobs` (pending/running/failed counts, how late the oldest due
job is, when a job last completed) and `webhooks.unroutableLast24h`. A failed job
marks `jobs.status` as `degraded` but does not flip the top-level status: Fly
should restart a dead process, not a live one with a poisoned message in its
queue.

`pnpm db:push:mongo` drops indexes Prisma cannot express (the TTL indexes on
sessions and webhook payloads). Run `pnpm db:indexes` straight after every push;
it recreates them idempotently.

## Regions and connections

The pilot targets Mumbai. MongoDB Atlas, Supabase (`ap-south-1`) and the app
host should all be in India. Measured knowledge-base round trip on the Mumbai
session pooler: ~61ms warm (a Singapore project measured ~197ms with the same
query).

Use the **session pooler** (port 5432) for a long-lived server. The transaction
pooler (6543) re-handshakes per transaction and adds roughly 200ms per query,
and it cannot run multi-statement DDL. Measure both with:

```bash
KB_URL='postgresql://...:5432/postgres' pnpm kb:ping
KB_URL='postgresql://...:6543/postgres?pgbouncer=true' pnpm kb:ping
```

MongoDB Atlas must be a replica set (it always is); a standalone local `mongod`
fails with P2031.

## Scripts

| Command | Purpose |
|---|---|
| `pnpm start:dev` | Watch-mode API, plus an ngrok tunnel when `NGROK_DOMAIN` is set (Ctrl+C stops both) |
| `pnpm start:dev:no-tunnel` | Watch-mode API only |

Both use `.env.dev` before `.env`. Give `MONGODB_URL` there a database of your own
(`…/mehmaan_dev`): servers on one database share its job queue, so a deployed
server would answer some of your test messages. Other commands (`db:*`,
`admin:*`) read `.env`; for the dev database, run the script itself, for example
`node --env-file=.env.dev -r ts-node/register -r tsconfig-paths/register scripts/db/mongo-indexes.ts`.

| Command | Purpose |
|---|---|
| `pnpm build` | Compile to `dist/` (also copies generated Prisma clients) |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm lint` / `pnpm lint:fix` | ESLint + Prettier |
| `pnpm db:generate` | Generate both Prisma clients |
| `pnpm kb:apply-schema` | Apply `prisma/kb/sql/*.sql` (guarded, re-runnable) |
| `pnpm kb:ping` | Measure knowledge-base round-trip latency |
| `pnpm spike:auth-mongo` | Phase 0 gate: Better Auth on MongoDB (in-memory replica set) |
| `pnpm spike:repositories` | Week 1 gate: repository behaviour on a replica set |
| `pnpm db:push:mongo` | Sync Mongo collections and indexes |
| `pnpm db:indexes` | Apply TTL indexes Prisma cannot express |
| `pnpm admin:promote <email> [demote]` | Grant or revoke platform-admin rights |
| `pnpm wa:set-secret <slug>` | Store a hotel's encrypted WhatsApp token + phone number id |
| `pnpm wa:check <slug>` | Confirm the stored token works against Meta |
| `pnpm wa:webhook` | Register the WhatsApp callback URL with Meta, subscribe `messages`, then probe it |
| `pnpm ig:set-secret <slug>` | Store a hotel's Instagram account id + encrypted token and subscribe the account |
| `pnpm ig:check <slug>` | Confirm the stored Instagram token, account and webhook subscription |
| `pnpm ig:webhook` | Register the Instagram callback URL with Meta and subscribe `instagram` |
| `pnpm qa:whatsapp [slug]` | End-to-end WhatsApp readiness check (skips without credentials) |
| `pnpm seed:pilot` | Seed a hotel, organization and owner login |
| `pnpm seed:pilot-kb` | Ingest the fictional Pilot Hotel knowledge base (re-runnable) |
| `pnpm eval` / `pnpm eval:smoke` / `pnpm eval:all` | Eval runner |

## Layout

```
src/
  config/         typed env schema + accessors
  prisma/         dual Prisma services, clients and Mongo repositories
  auth/           Better Auth setup, policy, guards, decorators
  hotels/         hotel endpoints, defaults, encrypted credential service
  agent/          prompt assembly, reply orchestration, public chat
  conversation/   channel-agnostic guest turn pipeline
  channels/       adapter registry, inbound/outbound/send services, splitting
  whatsapp/       WhatsApp adapter, webhook, payload parser, status callbacks
  instagram/      Instagram adapter, webhook, Graph transport, token expiry
  conversations/  staff inbox (list, detail, reply, assign, resolve)
  insights/       overview, leads, knowledge gaps, admin and public endpoints
  realtime/       in-process pub/sub + SSE for the inbox
  jobs/           outbox worker, dispatcher registry, job errors
  knowledge/      chunking, embeddings-backed ingestion, hybrid retrieval
  llm/            model client, structured output, embeddings, HTTP resilience
  health/         dependency health endpoint
  observability/  Langfuse tracing and scores
  common/         crypto, intents, phone and text helpers, Zod pipe
prisma/
  mongo/          app-data schema
  kb/             knowledge-base schema + SQL DDL
scripts/
  db/             schema apply + TTL index scripts
  admin/          promotion, Meta webhook setup, hotel credentials
  eval/           eval runner and cases
  seed/           pilot hotel seed
  spike/          one-off verification scripts
```

## Agent traces (Langfuse)

Every guest turn that runs the agent is one trace in Langfuse. Create a project
at https://jp.cloud.langfuse.com, put its keys in `.env` and restart; without
keys nothing is sent.

| Setting | Default | Meaning |
|---|---|---|
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | – | project API keys; they work only in the project's region |
| `LANGFUSE_BASE_URL` | – | `https://jp.cloud.langfuse.com` |
| `LANGFUSE_TRACING_ENVIRONMENT` | `NODE_ENV` | one project holds every environment, told apart by this tag |
| `LANGFUSE_SAMPLE_RATE` | `1` | share of turns traced |
| `LANGFUSE_JUDGE_SAMPLE_RATE` | `0.1` | share of knowledge answers graded by a model (one extra call each; `0` = off) |

```
answer-guest                 guest message → reply
├─ retrieve-knowledge        query → chunks with scores
│  └─ embed-text
├─ check-answer-cache        hit or miss
└─ orchestrate-reply         twice when a stay is re-quoted
   ├─ check-input
   ├─ classify-message       only when the rules are unsure
   ├─ fetch-live-rates       hotels with a booking system
   ├─ answer-<agent>         info, booking, escalation, smalltalk
   │  └─ generate-completion one per provider attempt; a second can be a JSON repair
   ├─ verify-answer
   └─ check-prices
```

`answer-single-prompt` replaces `orchestrate-reply` for hotels without the
orchestrator, and follows it on a fallback. Catalogue, booking-button and cached
replies have no model call. Messages sent while the bot is paused have no trace.
Dashboards and filters refer to these names: treat them as an API.

**Scores:** `handoff`, `knowledge_gap`, `fallback`, `confidence`,
`unsupported_claims`, `price_violation`; `staff_corrected` when staff write
right after a bot reply that was not a handoff (WhatsApp and Instagram);
`judge_helpful` (1–5) and `judge_grounded` on the graded sample.

**Guest data:** phone numbers, emails, card numbers, the contact's name, booking
links and API keys are masked before anything is sent (`src/common/redact.ts`).
Masking is by pattern: another name typed in a message can get through. The
hotel's own phone and email are masked too. Anyone with access to the project
can read production chats.

To add a step, wrap it in `observe()` from `src/observability/tracing.ts`. It
does nothing outside a trace and can never fail a reply.

## API (week 1)

All routes require a Better Auth session unless marked public.

| Route | Permission | Notes |
|---|---|---|
| `GET /api/health` | public | per-dependency status |
| `GET /api/me` | session | user, platform flag, visible hotels with roles |
| `GET /api/hotels` | `hotel:read` | platform admin sees all; others see their own |
| `GET /api/hotels/:slug` | `hotel:read` + hotel scope | 404 unknown, 403 not a member |

Authorization is a pure function in `src/auth/policy.ts` and is covered by the
`policy` eval case: platform admin, owner and staff each have a fixed permission
set, and membership in one hotel grants nothing in another.

## API (week 2 — knowledge base)

| Route | Permission | Notes |
|---|---|---|
| `GET /api/hotels/:slug/kb/search?q=…&limit=…` | `kb:read` + hotel scope | hybrid search; returns chunks, ranks, live notices, timings and `degraded` |
| `GET /api/hotels/:slug/kb/sources` | `kb:read` + hotel scope | latest version per external key |
| `POST /api/hotels/:slug/kb/sources` | `kb:manage` + hotel scope | ingest/replace a markdown source |
| `DELETE /api/hotels/:slug/kb/sources/:externalKey` | `kb:manage` + hotel scope | retires every version of the key |

Search runs three candidate lists in parallel — pgvector cosine, Postgres
full-text and trigram word similarity — fuses them with reciprocal rank fusion,
restores a lexical-coverage signal, then applies MMR to drop near-duplicates.
If the query embedding fails, it degrades to lexical-only and says so in
`degraded` instead of silently mixing embedding spaces.

Ingestion is versioned: a source is written inactive, then promoted in the same
transaction that retires the previous version, so retrieval never sees a
half-indexed document. Re-posting identical content is a no-op; changing the
embedding model forces a re-index because vectors from different models are not
comparable.

## API (week 3 — guest chat)

| Route | Permission | Notes |
|---|---|---|
| `POST /api/hotels/:slug/chat` | public | one guest turn; rate limited per address |

```bash
curl -s -X POST http://localhost:3000/api/hotels/pilot-hotel/chat \
  -H 'content-type: application/json' \
  -d '{"message":"What time is breakfast?","clientMessageId":"t1"}'
```

Body: `message` (1–2,000 chars), optional `sessionId`, `locale`
(`en|hi|hinglish`) and `clientMessageId`. The first response returns a generated
`sessionId`; keep it so later turns reuse the same conversation.

The inbound message is stored before the model is called, and `clientMessageId`
makes the turn idempotent: retrying with the same id returns the reply already
produced instead of calling the model again or duplicating the message. If a
provider fails, the endpoint returns 503 so the client can retry safely.

Each turn: retrieve (hotel KB + live notices) → assemble a prompt from the
hotel's persona and the conversation window → request one JSON decision →
sanitise → persist the outbound message and context → pause the bot for a human
handoff when the model asks for one. Model providers are tried in order
(`LLM_PROVIDER`, default `auto`): OpenAI, then Gemini. A deterministic scripted
model is used only when no key is configured outside production, and the service
refuses it in production.

The response includes `reply`, `intent`, `confidence`, `needsHuman`, `sources`,
`degraded` and per-stage timings. `reply` is `null` with `awaitingStaff: true`
while a conversation is paused for a human.

## API (week 4 - WhatsApp)

| Route | Permission | Notes |
|---|---|---|
| `GET /api/webhooks/whatsapp` | public | Meta subscription handshake |
| `POST /api/webhooks/whatsapp` | public + HMAC | messages and delivery statuses |
| `GET /api/hotels/:slug/conversations?status=&assignedTo=&q=&take=&skip=` | `conversation:read` + hotel scope | newest first; returns `total` |
| `GET /api/hotels/:slug/conversations/:id` | `conversation:read` + hotel scope | includes the last 100 durable messages |
| `POST /api/hotels/:slug/conversations/:id/assign` | `conversation:reply` + hotel scope | `{ "userId": "me" \| "<id>" \| null }`; null releases |
| `POST /api/hotels/:slug/conversations/:id/reply` | `conversation:reply` + hotel scope | staff message; optional `clientMessageId`; pauses the bot |
| `POST /api/hotels/:slug/conversations/:id/resolve` | `conversation:reply` + hotel scope | returns the conversation to the bot |

The webhook only authenticates, records and enqueues; it answers Meta in
milliseconds. A 2-second in-process worker then processes jobs one at a time,
oldest first, so a guest's messages stay in order even when the model is slow.
Jobs also carry an `orderingKey`: inbound turns are keyed per guest and sends per
conversation, and a newer job will not run while an older job with the same key
is pending (including while it backs off). Without that, a failed first turn
would let the second message overtake it and replay stale context. Meta retries
are absorbed by the `(provider, eventId)` unique index and by the WhatsApp
message id stored on the inbound message.

Staff replies accept an optional `clientMessageId`. A double-clicked send returns
the same message with `"duplicate": true`; the unique index
`(conversationId, role, clientMessageId)` (partial, only rows that carry an id)
is the concurrency guard, not just the lookup. Chat turns reuse one client id for
the guest message and the agent reply, which is why `role` is in the key. Phone
numbers are normalised to digits on the way in, so a formatted `from` cannot
create a second conversation for the same guest.

Delivery callbacks only move forward: `sent` → `delivered` → `read`, with
`failed` terminal. A late or replayed callback cannot regress a message, and the
send job's own bookkeeping uses the same rule.

Each inbound turn gets a 24-hour service window (`serviceWindowEndsAt`). Both
bot and staff sends are refused with HTTP 409 `{ "code": "window_closed" }`
outside it; there is no template fallback in this milestone. Text, quick replies
and list replies are answered by the model. Media is stored (type + media id,
not downloaded) and acknowledged with one "text only" line. Reactions, system
events and status callbacks are recorded without a reply.

`STOP` and its common English/Hinglish variants set the conversation to
`opted_out`; no further message is sent. Staff replies set `botPaused` and
`waiting_human`; resolve clears the handoff and re-enables the bot.

The inbox is built for a shift handover. `assignedTo` is ownership, separate
from `botPaused`: assigning a conversation does not silence the bot, but a staff
reply takes it over and assigns it to that staff member. Filter with
`assignedTo=me`, `assignedTo=unassigned` or a teammate's user id, and search
with `q=` over the guest's name or number (`+91 98765 43210` and `9876543210`
both match). Summaries carry `lastMessageText` and `lastMessageRole` so the list
needs one query, not one per row. `total` on the list response ignores
pagination, which is what a pager needs.

Setup once per hotel:

```bash
pnpm wa:set-secret pilot-hotel --phone-number-id <id> --waba-id <waba-id>
pnpm wa:check pilot-hotel
pnpm qa:whatsapp pilot-hotel
```

`wa:set-secret` prompts for the Cloud API token with hidden input and encrypts it
with `HOTEL_CONFIG_ENCRYPTION_KEY`. The app secret and verify token are global in
`.env`; only the hotel token is per-hotel.

## API (operations)

Platform administrators only; these are not hotel-scoped.

| Route | Permission | Notes |
|---|---|---|
| `GET /api/jobs?status=&type=&take=&skip=` | `platform:manage` | newest first, returns `total` |
| `GET /api/jobs/stats` | `platform:manage` | counts, queue lag, last completion |
| `GET /api/jobs/:id` | `platform:manage` | includes the full payload |
| `POST /api/jobs/:id/retry` | `platform:manage` | failed → pending, attempts reset, audited |

Only `failed` jobs can be retried. A pending or running job belongs to a worker,
so a retry returns 409 `{ "code": "not_retryable" }` rather than racing it. Retry
re-sends the same stored message; if Meta accepted a send but the response was
lost, a manual retry can duplicate that message.

## API (channels)

WhatsApp and Instagram share one pipeline. A provider webhook only authenticates,
records a `WebhookEvent` and enqueues an inbound job; the worker converts it to a
`ChannelInboundTurn`, the turn service produces a reply, and a send job is handed
to that channel's adapter. Adding a channel means implementing `ChannelAdapter`
(routing target, send, optional profile lookup), registering it with
`ChannelAdapterRegistry` and registering its job handlers — the conversation and
jobs layers stay untouched.

| Route | Permission | Notes |
|---|---|---|
| `GET /api/webhooks/instagram` | public | Meta subscription handshake (`INSTAGRAM_VERIFY_TOKEN`) |
| `POST /api/webhooks/instagram` | public + HMAC | DMs, story replies, echoes and delivery events |

Routing is by provider id, never by guesswork: WhatsApp resolves
`metadata.phone_number_id` to `hotel.channel.whatsappPhoneNumberId`, Instagram
resolves `entry[].id` to `hotel.channel.instagramAccountId`. An unregistered id,
when the server's own app signed it, is recorded as `unroutable`, acknowledged with 200 and answered with silence, so Meta
stops retrying a message that can never be delivered.

Instagram specifics:

- Signatures use the secret of the Meta app the business is on: its own, saved
  encrypted from its Channels tab, else `META_APP_SECRET`, else
  `WHATSAPP_APP_SECRET` (`MetaAppService`). One secret covers both channels because
  Instagram Unified Login lives on the same app as WhatsApp. The account id in the
  body only picks which secret to check, so one business's app can never deliver
  messages to another. The same app id suppresses our own echoes, so a reply sent from the
  phone is stored once instead of being answered again.
- Replies split at 1,000 characters (WhatsApp allows 4,096), preferring paragraph,
  sentence, then word boundaries, and never producing a sliver under a third of
  the limit. Splitting is deterministic, so a retried send resumes at the first
  part not yet delivered instead of repeating the whole reply.
- Story replies, reactions and read receipts are stored without a reply.
- Access tokens last about 60 days. A checker every 12 hours records the expiry and
  warns at 10 days or fewer; refreshing needs `business_management`, which the app
  does not request, so an expired token is re-provisioned with `pnpm ig:set-secret`.

### WhatsApp interactive replies

The assistant may answer with buttons, a list or a CTA link. The model proposes
the choices; `src/channels/interactive.ts` decides whether they can be sent, and
anything that does not fit becomes the same text reply.

| Type | Used when | Limits | If it cannot be sent |
|---|---|---|---|
| Reply buttons | 1-3 clear choices | 3 buttons, title 20 chars | text |
| List | 4-10 choices, mainly rooms | 10 rows, title 24, description 72 | text |
| CTA URL | website, directions, or the booking form | label 20, URL must be a hotel link or server-made | text with the link |

- The prompt only mentions options, CTA and the booking form when the channel
  can render them.
- The planner is pure and deterministic: it drops duplicate or over-long
  choices, validates the CTA against `contact.website`, `address.mapsUrl` and
  server-made `payload.trustedLinks`, and assigns stable ids `o1`, `o2`, ...
- `ChannelSendService` sends the planned message and stores what was offered in
  `message.payload.interactive`. A permanent Meta rejection (an invalid row)
  falls back to text; a closed 24-hour window still fails permanently because
  text would fail too.
- A tap is resolved against the message the guest replied to, never the latest
  proposal: `payload.choice` keeps the raw tap, and the model receives the
  stored `value` as the guest's text.
- The staff inbox shows the offered choices as read-only chips under the bot's
  message, and the raw tap on the guest's message.

### Booking form (`/book/<token>`)

Our own web page replaced the WhatsApp Flow. It collects dates, adults,
children (with one age per child, 0-17), rooms, name, phone, email and special
requests.

- **Book a room** (welcome button, WhatsApp/Instagram) sends a link button to
  the form straight away, with no model call. The model can also offer it by
  returning `"bookingForm": true`; the server makes the link, never the model.
- Links are 32 random bytes; only the SHA-256 is stored (`booking_links`). A
  link is reusable for 24 hours (the reply window); each submission updates the
  same enquiry.
- `GET/POST /api/public/book/:token` (public, rate limited) serves the page.
  A submission is stored as a guest message of type `form`, then saved on the
  enquiry (`guest`, `stay`, `childAges`, `specialRequests`) and the lead, and
  answered by the bot on the chat's channel. Past the 24-hour window nothing is
  sent; the chat is handed to staff (`booking_form_window_closed`).
- The website widget opens the same form in its panel and posts to
  `POST /api/hotels/:slug/chat/booking`, answered like a chat message.
- The page lives in mehmaan-web. Guests must reach it on a public URL:
  `BOOKING_PAGE_BASE_URL` (default `APP_BASE_URL`). In dev, `pnpm start:dev`
  sets `WEB_PROXY=true`, so the API forwards `/book` and the web app's assets
  to `WEB_BASE_URL` and the page works on the ngrok domain. In production,
  point `BOOKING_PAGE_BASE_URL` at the web app's own domain instead.

## API (workspace)

Everything the staff workspace needs, scoped to one hotel unless noted.

| Route | Permission | Notes |
|---|---|---|
| `PATCH /api/hotels/:slug` | `hotel:manage` | profile, contact, persona and channel toggles |
| `GET /api/hotels/:slug/channels` | `hotel:read` | channel health; never returns a token |
| `GET /api/hotels/:slug/members` | `hotel:read` | owners and staff with their roles |
| `POST /api/hotels/:slug/members` | `member:manage` | link an existing account or create one |
| `DELETE /api/hotels/:slug/members/:id` | `member:manage` | refuses `self` and `last_owner` |
| `GET /api/hotels/:slug/overview` | `conversation:read` | conversation counts, channel mix, open leads, unanswered gaps |
| `GET /api/hotels/:slug/leads?status=&q=` | `lead:read` | pipeline list |
| `PATCH /api/hotels/:slug/leads/:id` | `lead:manage` | move a lead through the pipeline |
| `GET /api/hotels/:slug/gaps` | `kb:read` | questions the assistant could not answer |
| `POST /api/hotels/:slug/gaps/:id/answer` | `kb:manage` | ingest the answer into the KB, then close the gap |
| `POST /api/hotels/:slug/gaps/:id/dismiss` | `kb:manage` | close without adding knowledge |
| `GET /api/admin/overview` | `platform:manage` | every hotel, demo requests, queue health |
| `POST /api/admin/hotels` | `platform:manage` | create a hotel with its organization |
| `GET /api/admin/demo-requests` | `platform:manage` | landing-page requests |
| `PATCH /api/admin/demo-requests/:id` | `platform:manage` | status only |
| `GET /api/public/hotels/:slug` | public | name and greeting for the embed widget |
| `POST /api/public/demo-requests` | public | rate-limited, with a `website` honeypot field |

## Realtime

`GET /api/hotels/:slug/events` is a server-sent event stream (`conversation:read` +
hotel scope, with a `ping` every 25 seconds so proxies keep it open). Events are
notifications, not payloads: the browser refetches through the ordinary
permission-checked endpoints, so the stream cannot leak a message the caller may
not read.

The bus is in-process, which is correct only while the API runs as a single
instance with the job worker beside it. A second replica would notify only its own
SSE clients; moving to more than one instance needs a shared channel (Mongo change
streams or Redis) first.

## Evals

```bash
pnpm eval:db:sync    # once per cluster, and after any Mongo schema change
pnpm eval:all
```

Evals run against a sibling database (`mehmaan_eval`, or whatever
`EVAL_MONGODB_URL` points at), never the app database. `scripts/eval/env.ts` is
preloaded with `-r` and rewrites `MONGODB_URL` before any Prisma client exists.
This matters because the suite creates real outbox jobs: run against the app
database, the dev worker drains them after the eval has deleted its hotel, and
`/api/health` then reports `degraded` with `credentials_missing` failures no
guest ever caused.

`eval:db:sync` applies the same collections, declarative indexes and raw indexes
(TTL, nested fields, the partial unique index on client message ids) to the eval
database. The suite asserts that partial index in the database rather than
trusting the schema file, so a fresh cluster needs one sync before the first
`eval:all`. The eval database is disposable: drop `mehmaan_eval` at any time and
sync again.

The knowledge base is shared with development. Evals write under their own
synthetic `hotelId` and retrieval is hotel-scoped, so a cleanup that fails cannot
leak into a real answer.

## Conventions

- MongoDB access goes through `src/prisma/mongo` repositories; controllers and
  services never call Prisma directly.
- MongoDB and Supabase never share a transaction. Cross-database work goes
  through outbox jobs with idempotency keys.
- Supabase is the knowledge-base system of record; Mongo is the app system of
  record.
- Hotel facts never live in code — they come from the KB, overrides or hotel
  config.
- Every new behaviour ships with an eval case under `scripts/eval/`.
- The deterministic model and embedder exist for development and evals only.
  They are selected when no key is configured outside production and always
  refused in production; never let fake embeddings mix with real ones.
- Guest-facing replies are a validated JSON contract, not free text: the code
  branches on `intent`, `needsHuman` and `confidence`, so they must be typed.

## Phase 0 status

- [x] Four agent profiles in `.opencode/agents/`
- [x] NestJS scaffold, strict TypeScript, ESLint/Prettier
- [x] Dual Prisma clients and connection-checked services
- [x] Typed config module (Zod), no scattered `process.env`
- [x] `/api/health` with per-dependency status
- [x] Sentry init (no-op without a DSN), Langfuse tracing (no-op without keys)
- [x] Eval runner and smoke case
- [x] Better Auth on MongoDB spike: 4/4 checks against a real replica set
      (`pnpm spike:auth-mongo`)

## Week 1 status

- [x] Mongo domain schema: conversations, messages, leads, inquiries,
      inquiry events, knowledge gaps, email outbox, webhook events, outbox jobs,
      audit logs
- [x] Idempotent index scripts: `db:push:mongo` for declarative indexes,
      `db:indexes` for TTL indexes (sessions, webhook payloads)
- [x] Repository layer behind `MongoRepositoriesModule`; no service imports Prisma
- [x] Race-safe conversation `ensure`, 20-turn inline window with archive rollover
- [x] Inquiry status history, webhook idempotency, knowledge-gap aggregation,
      email/outbox retry with idempotency keys, single-lease job claiming
- [x] AES-256-GCM envelope for hotel credentials
- [x] Session + permission guards, `@Public` / `@RequirePermission` /
      `@HotelScoped`, `/api/me`, `/api/hotels`
- [x] Repository spike: 9/9 checks against a real replica set
      (`pnpm spike:repositories`)
- [x] Crypto and policy eval cases (4/4 passing)

## Week 2 status

- [x] Heading-aware markdown chunker: heading path prefixed into each chunk,
      sentence-boundary splits, content preserved, deterministic fingerprint
- [x] Embeddings service: OpenAI `text-embedding-3-small` (1536-dim) over plain
      `fetch` with retry/backoff, plus a deterministic hashing provider for
      development and evals (`EMBEDDING_PROVIDER=auto|openai|fake`, refused in
      production)
- [x] Postgres repository: versioned sources, chunk insert with `pgvector`
      casts, vector/full-text/trigram search, embedding fetch for MMR, overrides
- [x] Ingestion: content-hash no-op, inactive source → chunks → atomic promote,
      model change forces re-index, failure discards the partial source
- [x] Retrieval: three parallel searches → RRF → lexical coverage → MMR, live
      notices, fingerprint, per-stage timings, explicit degradation
- [x] KB endpoints behind `kb:read` / `kb:manage` with hotel scoping and Zod
      validation; Mongo `kbVersion` bumped after writes as a cache hint
- [x] Fictional Pilot Hotel (Pune) corpus, 10 sources / 51 chunks,
      `pnpm seed:pilot-kb`
- [x] Eval cases `chunking`, `fusion` and `kb-retrieval`; 7/7 passing
- [x] Live API verified: 401 unauthenticated, 200 owner search with ranked
      chunks, 400 invalid body, ingest/delete round trip, 403 cross-tenant

## Week 3 status

- [x] Chat model client: OpenAI chat completions and Gemini `generateContent`
      over plain `fetch`, temperature 0, timeout + retry, primary/fallback order
- [x] Structured output: fenced-JSON extraction, Zod validation, one repair
      attempt, hard failure instead of a guessed reply
- [x] Deterministic scripted model for development and evals (lexical answer
      selection, escalation on complaints or missing knowledge), refused in
      production
- [x] Pure prompt builder: persona, timezone, locale/Hinglish instruction,
      no-invented-facts rules, price-visibility guard, JSON reply contract,
      last 8 turns
- [x] One guest turn end to end: retrieve → prompt → model → sanitise → persist
      inbound/outbound messages, context and intent; 20-turn inline window
- [x] `clientMessageId` idempotency for retries; handoff pauses the bot
- [x] Public `POST /api/hotels/:slug/chat` with Zod validation and a per-address
      rate limit
- [x] Eval cases `prompt`, `structured` and `reply-flow`; 10/10 passing
- [x] Live API verified: natural breakfast and pet answers from the pilot KB,
      conversation reuse, idempotent replay, 400 invalid body, 404 unknown hotel

## Week 4 status

- [x] Typed WhatsApp config: app secret, verify token, API version, Graph base
- [x] Encrypted per-hotel Cloud API token (`hotel_secrets`) with
      `pnpm wa:set-secret` / `pnpm wa:check`; phone_number_id on the hotel
- [x] Verified webhook: HMAC over the raw body, GET handshake, tolerant payload
      parser (text, quick replies, lists, media, statuses, ignored events)
- [x] Ack-fast ingestion: record `WebhookEvent`, enqueue `OutboxJob`, return
      200; duplicate Meta deliveries are absorbed by a unique event id
- [x] Channel-agnostic `ConversationTurnService`, shared by web chat and
      WhatsApp; web chat still passes `reply-flow`
- [x] In-process worker: 2-second poll, sequential processing, per-key FIFO,
      leases, 5 attempts with 5s/15s/60s/5m backoff, permanent failures at once
- [x] Inbound turn: conversation + lead on first message, 24h service window,
      opt-out, media line, bot-pause respected, knowledge gaps recorded
- [x] Outbound send: encrypted token, window check, WhatsApp error mapping,
      provider message id persisted, delivery status folded into the payload
- [x] Staff inbox API: list, detail, reply and resolve; reply pauses the bot,
      resolve clears the pause; cross-hotel ids 404
- [x] Inbox ownership: assign/unassign to a hotel member, filter by
      `me`/`unassigned`/teammate, search name and number, last-message previews
- [x] Operational visibility: job list/detail/retry (platform admin, audited),
      queue counts and lag plus unroutable-webhook count in `/api/health`
- [x] WhatsApp correctness: per-guest/per-conversation FIFO (`orderingKey`),
      idempotent staff replies (`clientMessageId`, role-scoped unique index),
      monotonic delivery status, digit-normalised phone numbers
- [x] Eval cases `whatsapp-webhook`, `whatsapp-flow`, `staff-inbox`,
      `operations` and `whatsapp-correctness`; 15/15 passing
- [x] Live readiness script `pnpm qa:whatsapp` (skips without credentials)

### Run the live WhatsApp loop

Meta only calls a public HTTPS URL, so `APP_BASE_URL` has to be reachable from
the internet. With a static ngrok domain, set `NGROK_DOMAIN` in `.env` and
`pnpm start:dev` starts the tunnel with the API; the callback URL never changes.
Without one, a Cloudflare quick tunnel is enough for a one-off test:

```powershell
winget install --id Cloudflare.cloudflared --accept-package-agreements --accept-source-agreements
& "$env:ProgramFiles (x86)\cloudflared\cloudflared.exe" tunnel --url http://localhost:3000
```

Put the printed `https://*.trycloudflare.com` URL in `APP_BASE_URL` (no trailing
slash), set `WHATSAPP_VERIFY_TOKEN` in `.env` and the Meta app in the hotel's
Channels tab in the admin console, then:

```powershell
pnpm wa:set-secret pilot-hotel --phone-number-id <PNID> --waba-id <WABA>
pnpm build; node dist/main.js          # restart so the new env is loaded
pnpm wa:check pilot-hotel
```

In the Meta app dashboard, WhatsApp → Configuration → Webhook: callback URL
`<APP_BASE_URL>/api/webhooks/whatsapp`, the same verify token, then subscribe to
`messages`. A test number can only message numbers on its allowlist. The quick
tunnel URL changes on every restart, so the callback must be updated each time.

Verify without a phone: `GET <APP_BASE_URL>/api/webhooks/whatsapp` with the right
`hub.verify_token` echoes `hub.challenge`; with a wrong one it returns 403.

## Channels, workspace and web app

Committed after Week 4, before booking.

- [x] Channel abstraction: `src/channels` owns inbound, outbound and send;
      WhatsApp is one adapter (`src/whatsapp`), Instagram another (`src/instagram`)
- [x] Instagram: signed webhook, Graph transport, DM/story/echo parsing,
      1,000-character splitting, per-hotel token in `hotel_secrets`, expiry
      checker every 12 hours with a 10-day warning
- [x] Hotel workspace API: settings, channel health, team members, overview,
      leads, and knowledge gaps whose answer is ingested into the KB
- [x] Admin console API: every hotel, hotel creation, demo requests, queue health
- [x] Public endpoints for the embed widget and the demo form (rate-limited,
      with a `website` honeypot)
- [x] Realtime SSE stream for the inbox, single-instance by design
- [x] Next.js workspace in the separate `mehmaan-web` repository: marketing
      site, sign-in, overview,
      live inbox, leads, knowledge base, guest questions, settings, admin
      console and the embeddable chat widget
- [x] WhatsApp interactive replies: model-proposed buttons, lists, CTA links and
      static Flows, validated by a pure planner; taps resolve against the sent
      message, Flow answers become enquiry slots, and every rejection falls back
      to text. The inbox renders the offered choices as chips.
- [x] Eval cases `workspace`, `instagram-flow`, `instagram-webhook` and
      `whatsapp-interactive`; 20/20 passing, and both apps typecheck, lint and
      build

### Run the live Instagram loop

The Instagram account must be a professional account linked to a Facebook Page,
and the Meta app needs `instagram_business_manage_messages` with Advanced Access
before anyone outside the app's testers can DM it. Then:

```powershell
pnpm ig:set-secret pilot-hotel          # picks the token's assigned account
pnpm ig:check pilot-hotel
pnpm ig:webhook --hotel <slug> --url https://<tunnel>  # callback /api/webhooks/instagram, `instagram` object
```

`ig:set-secret` also subscribes the account to the app's `messages` field, which
is a per-account step separate from the app-level subscription. Send a DM from a
tester account and follow the same `WebhookEvent → OutboxJob → Conversation →
send → status` trail as WhatsApp. A DM that produces no reply at all, with a 401
in the API log, means the app secret used for the HMAC does not belong to the app
that owns the Instagram webhook.


## Shops (retail)

A business with `industry: 'retail'` is answered by `src/retail`, never by the
hotel steps. `RetailTurnService` checks a message in this order, and only the
last step uses a model:

1. Hand over and go silent: orders, payment, complaints, bulk, "talk to shop".
2. Bargaining: the fixed price once, then hand over.
3. A known product (code, exact name, or the one being discussed): price, sizes,
   stock and size advice from the database, in English, Hinglish or Tanglish.
4. A product question without a product: ask once for the code, then hand over.
5. Anything else: the shop's knowledge base. A number the shop never wrote is
   not sent. Without an answer the question is left for the owner
   (`ownerAttention`) and the assistant stays on.

Prices and stock never come from a model. Products live in
`src/retail/products`. Ready-made product types are in `product-types.ts` (never
rename an id); each shop switches on the ones it sells and can add its own
(`ShopProductTypes`, one document per shop). Expected
replies are in `scripts/test/support/shop-messages.ts`: add real customer
messages there. `pnpm db:indexes` creates the unique index on product codes.

**Fill from photo** (`photo-details*.ts`): a vision model suggests only what is
visible. `checkedDetails` drops fabric, prices and anything that is not on the
shop's lists, so the rule above holds. 100 uses per shop and day (`AiUsage`).

**Import** (`import*.ts`): the browser reads the Excel or CSV file and sends text
cells. `products/import/check` plans it and saves nothing; `products/import`
saves 50 products at a time and checks them again. Codes are given out in the
check, so a batch sent twice doubles nothing.

## Conversational booking (enquiry-only)

The assistant captures the stay as the guest talks: dates, adults, children,
rooms and a room name when they name one. It never prices, confirms availability
or holds a room. Until a booking provider is connected, the only outcome is an
enquiry for the front desk.

- One enquiry per conversation. A guest adding "2 rooms" two messages later
  extends the same record instead of creating a second one.
- Slots merge field by field: an unusable value (a past date, `checkin` after
  `checkout`) is dropped and reported, never repaired into a guess.
- When every required slot is present the enquiry moves `collecting` ?
  `waiting_user`, and the front desk gets one email with the stay, the guest and
  the channel. The guest is not emailed: WhatsApp and Instagram expose no
  address, and collecting one in chat is out of scope before DPDP.
- Email is insert-then-send through `email_outbox` under the idempotency key
  `inquiry-ready:<inquiryId>`. A retried turn cannot notify twice, and a crashed
  send leaves a due row. A separate poll drains the table, so SMTP problems
  never delay the guest's reply.
- With no `SMTP_*` values the rows queue and nothing is sent; the conversation
  path is unaffected. Fill `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`
  and `SMTP_FROM` to turn delivery on. Set `WEB_BASE_URL` to the dashboard origin
  so the email's link opens the enquiries page rather than the API host.
- Staff see the enquiry in the web app's **Enquiries** page and can mark it
  `quoted`, `won` or `lost`. `collecting` and `waiting_user` are system states.
- `src/booking/provider.ts` is the Djubo seam. It defines `ProviderHandle` and an
  enquiry-only implementation, and it deliberately ignores a `djubo` label on the
  hotel: a type is not a credential. No Djubo token is stored yet, and `canQuote`
  stays false, so no rate can leave the bot.

The `booking` eval covers the slot rules, the lifecycle, the email wording and
the provider seam. `workspace` covers the enquiry list and status moves.
