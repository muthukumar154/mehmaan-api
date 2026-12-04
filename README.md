# Mehmaan AI — API

Conversational sales agent for hotels. NestJS 11 API with two databases:
MongoDB Atlas for application data, Supabase Postgres + pgvector for the
knowledge base.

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
pnpm start:dev
```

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
| `pnpm qa:whatsapp [slug]` | End-to-end WhatsApp readiness check (skips without credentials) |
| `pnpm seed:pilot` | Seed a hotel, organization and owner login |
| `pnpm seed:pilot-kb` | Ingest the fictional Pilot Hotel knowledge base (re-runnable) |
| `pnpm eval` / `pnpm eval:smoke` / `pnpm eval:all` | Eval runner |

## Layout

```
src/
  config/         typed env schema + accessors
  prisma/         dual Prisma services and clients
  auth/           Better Auth setup, policy, guards, decorators
  hotels/         hotel read endpoints + encrypted credential service
  agent/          prompt assembly, reply orchestration, public chat
  conversation/   channel-agnostic guest turn pipeline
  whatsapp/       webhook, payload parser, transport, inbound/send jobs
  conversations/  staff inbox (list, detail, reply, resolve)
  jobs/           outbox worker, dispatcher registry, job errors
  knowledge/      chunking, embeddings-backed ingestion, hybrid retrieval
  llm/            model client, structured output, embeddings, HTTP resilience
  health/         dependency health endpoint
  observability/  Langfuse client
  common/         crypto, intents, text helpers, Zod pipe
prisma/
  mongo/          app-data schema
  kb/             knowledge-base schema + SQL DDL
scripts/
  db/             schema apply + TTL index scripts
  admin/          platform-admin promotion
  eval/           eval runner and cases
  seed/           pilot hotel seed
  spike/          one-off verification scripts
.opencode/agents/ backend, frontend, database, tester profiles
```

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
- [x] Sentry init (no-op without a DSN), Langfuse Cloud client (no-op without keys)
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
slash), set `WHATSAPP_APP_SECRET` and `WHATSAPP_VERIFY_TOKEN` in `.env`, then:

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

