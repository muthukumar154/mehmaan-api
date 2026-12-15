# Real-chat test set

Measure reply quality on real guest conversations instead of guessing.

## 1. Export cases (read-only)

```bash
pnpm qa:export-cases --hotel <slug> --days 30 --limit 200 --sample 0.3
```

Each case is one past agent reply: the guest message, up to 6 turns before it,
what the bot said, and the first staff message after it within 24 hours (the
human reference answer). Cases are tagged:

| Tag | Meaning |
|---|---|
| `handoff` | the bot handed the guest to staff |
| `knowledge_gap` | the question was logged as a knowledge gap |
| `unsupported_claim` | the grounding check removed a claim |
| `price_fixed` | the price check changed the reply |
| `fallback` | the orchestrator failed and the single prompt answered |
| `follow_up` | the guest message was a follow-up ("kitna hai?") |
| `staff_corrected` | staff wrote after a bot reply that was not a handoff |

All tagged cases are kept, plus `--sample` of the untagged ones.

Phone numbers, emails, card-like numbers and the contact's name are replaced
with `<PHONE>`, `<EMAIL>`, `<CARD>` and `<NAME>`. Files go to
`scripts/qa/cases/` (git-ignored). Keep them on this machine; the one exception is
`pnpm qa:replay --langfuse` (below), which uploads the redacted cases to Langfuse.

### Format (one JSON object per line)

```json
{
  "id": "…", "hotelSlug": "…", "channel": "whatsapp", "createdAt": "ISO",
  "history": [{ "role": "guest|agent|staff", "text": "…", "createdAt": "ISO" }],
  "message": "the guest message being answered",
  "botReply": "what the bot said then",
  "bot": { "intent": "…", "needsHuman": false, "confidence": 0.8, "route": "info",
           "modelCalls": 2, "unsupported": 0, "factCheck": "none", "degraded": [] },
  "staffReply": "what staff said, or null",
  "tags": ["follow_up"]
}
```

`history`, `message` and `staffReply` are all another assistant needs, so the
same file can be replayed against it for a head-to-head.

## 2. Replay and score (real model calls)

```bash
pnpm qa:replay --file scripts/qa/cases/<file>.jsonl \
  --modes legacy,orchestrator --follow-up on,off --limit 50 --judge
```

- Runs the production retrieval and reply code for each case and variant.
- **Writes nothing to the database, sends nothing and calls no booking system**
  (the orchestrator runs without enquiries or live quotes).
- Prints the maximum number of model calls first. Above 200 it stops unless you
  add `--yes`.
- `--judge` adds one grading call per reply: correct against the staff answer,
  grounded in the material, helpful from 1 to 5.

- `--langfuse` uploads the redacted cases as a dataset (`qa/<hotel>/<file>`) and
  each variant as one run with its scores, to compare side by side. Needs the
  Langfuse keys. Langfuse tags these traces `sdk-experiment`, so they stay apart
  from guest chats. The dataset stays there until you delete it.

The report (`scripts/qa/reports/*.md` and `.json`) has one row per variant
(answer rate, correct, grounded, helpful, calls, latency), a per-tag breakdown
(so `follow_up` shows follow-up on versus off directly) and the 10 worst replies.
