# AI Job Helper

"Describe your problem" → a structured **draft** for the Post Job form:
suggested trade, title, cleaned description, urgency, and optional
clarifying questions, plus fair-price guidance from real settled jobs.

**The helper never posts.** It creates no job and writes nothing to the
database. The user always edits/confirms in the Post Job form, and only
the normal `POST /api/jobs` creates a job. The budget field is filled
only if the user explicitly taps "Use median as my budget" (the median
of real settled jobs — see below); otherwise the user sets their own.

Entry points: the helper card on Post Job, and "Describe your problem"
on Home (opens Post Job with the helper sheet; sign-in required as for
posting).

## API

- `GET /api/job-helper/status` (auth) — whether a server AI provider is
  configured, whether BYOK is allowed, supported languages/trades.
  Never returns any key.
- `POST /api/job-helper/draft` (auth, not suspended)
  - Body: `{ "description": "…", "city": "Abuja"?, "language": "ha"? }`
    (`language` is an optional hint; detection still runs).
  - Description 10–2000 chars, city ≤ 80 chars.
  - Rate limit: per user **and** per IP, default 20/hour
    (`AI_JOB_HELPER_RATE_LIMIT_PER_HOUR`), in-process per instance.
  - Response `data`: `draft {trade, trade_confidence, alternatives,
    title, description, urgency, urgency_detected, city,
    clarifying_questions, language}`, `price_guidance`, `source`
    (`ai` | `rule_based`), `source_label`, `ai {configured, used,
    provider, byok_used, fallback_reason, fallback_note}`,
    `language {code, confidence, source}`, `warnings`,
    `requires_confirmation: true`, `never_auto_posts: true`.

## Sources — always labelled honestly

- **AI draft** — a configured provider produced the draft.
- **Smart suggestion (no AI)** — the rule-based keyword fallback. Used
  when no provider is configured **and** when a configured provider
  fails or returns unusable output (`ai.fallback_reason` says which).
  Provider failure never produces fake AI output.

### Rule-based fallback

Multilingual keyword lists per canonical trade (the same 25 trades as
the frontend taxonomy), covering English, Hausa, Yoruba, Igbo and
Nigerian Pidgin. Matching folds diacritics/tone marks (ẹ→e, ị→i, ɓ→b…),
so text works with or without them. Longer phrases score higher;
confidence is `high`/`medium`/`low`/`none` from score and margin, and
no match returns `trade: null` with a warning rather than guessing.
Title is the user's first clause and the description is the user's own
(scrubbed) words — nothing is invented. Clarifying questions are a
small localized set in the detected language. Urgency
(`Today`/`This Week`/`Flexible`, the form's values) is detected from
multilingual markers; when none is found it defaults to `Flexible`
with `urgency_detected: false`.

Language detection is a stopword/script heuristic (including
ɓ/ɗ/ƙ → Hausa, ẹ/ṣ → Yoruba, ị/ụ → Igbo markers) and reports its
confidence (`high`/`medium`/`low`) and source (`heuristic`,
`user_hint`, `default_guess`) honestly.

### AI providers (fail-closed)

Server configuration (all three required, otherwise fallback):

```
AI_JOB_HELPER_PROVIDER=openai|gemini
AI_JOB_HELPER_API_KEY=…        # server-only; never logged or returned
AI_JOB_HELPER_MODEL=…          # required — no default model is assumed;
                               # verify the current name with the provider
AI_JOB_HELPER_API_URL=…        # optional OpenAI-compatible base URL,
                               # server-set only
```

The prompt instructs JSON-only output, trade from the canonical list,
the user's own language, no invented facts, and **no price/budget** —
and any price-like field in provider output is dropped during
sanitization regardless. Trade aliases normalize to canonical trades;
title/description/questions are length-capped and contact-scrubbed
again. Provider errors log provider name + HTTP status/category only.

### BYOK (bring your own key)

A user may send their own key per request:

```
x-artiva-ai-provider: openai|gemini
x-artiva-ai-key: <their key>
x-artiva-ai-model: <model>     # optional if AI_JOB_HELPER_MODEL is set
```

Privacy contract:

- HTTPS required (enforced outside local dev/test; terminate TLS at
  your proxy/host so `x-forwarded-proto` is trustworthy).
- The key is used for that one provider call only. It is **never
  stored** (no database, no browser storage — the frontend keeps it in
  component state with a "Forget key" button), **never logged**, and
  never returned in any response.
- A BYOK caller cannot choose the endpoint URL (allowlisted providers
  only), so keys cannot be redirected to arbitrary servers.
- The provider receives only the **contact-scrubbed** description,
  city, and detected language — no account identifiers.
- Owner kill switch: `AI_JOB_HELPER_ALLOW_BYOK=false` (BYOK requests
  then fall back honestly with `fallback_reason: byok_disabled`).
- The user's key is subject to their provider's terms/pricing; Artiva
  never sees their provider bill. Users should use a restricted/
  low-limit key and rotate it if they ever paste it anywhere else.

## Fair-price guidance — real settled jobs only

Computed from jobs that **completed and whose escrow settled**
(`RELEASED`, or dispute `SPLIT_SETTLED`) for the suggested trade:

- Amount = locked agreed job value (quote-mode jobs count only with a
  locked accepted price; a quote target is not an agreed price).
- **Excluded:** cancelled, refunded, disputed-refund, still-held,
  open-dispute, and other-trade jobs.
- Shows median + interquartile range (Q1–Q3, linear-interpolation
  percentiles), sample size, and the sample period (earliest–latest
  completion date). Amounts in kobo + naira.
- City scope when the city sample is ≥ 5; otherwise it widens to
  trade-only across all areas and says so (`widened_from_city`, city
  sample size shown).
- **Below a sample of 5 no range is shown** (`available: false`,
  `reason: insufficient_data`, sample size shown). No price is ever
  invented or estimated from other sources.
- `source_breakdown` counts catalogue fixed-price vs matched vs quote
  jobs; when mixed, the note says so. `settlement_mix` counts released
  vs split-settled. Guidance is labelled "not a quote".

The query is bounded (2,000 completed jobs, `truncated: true` if hit).

## PII / contact scrubbing

Phone numbers (Nigerian + international formats), emails, and links
(including wa.me/t.me) are removed from the draft — before any provider
call and again on provider output — with a `CONTACT_DETAILS_REMOVED`
warning telling the user to keep communication inside Artiva.

## Configuration summary

| Env | Default | Meaning |
|---|---|---|
| `AI_JOB_HELPER_PROVIDER` | — | `openai` or `gemini`; unset = fallback |
| `AI_JOB_HELPER_API_KEY` | — | server provider key (secret) |
| `AI_JOB_HELPER_MODEL` | — | model name (required for AI) |
| `AI_JOB_HELPER_API_URL` | OpenAI API | OpenAI-compatible base URL |
| `AI_JOB_HELPER_ALLOW_BYOK` | `true` | set `false` to disable BYOK |
| `AI_JOB_HELPER_RATE_LIMIT_PER_HOUR` | `20` | per user and per IP |

## Tests

`backend/test/aiJobHelper.test.js`: rule fallback per language,
unknown-trade honesty, input caps, contact scrubbing, price-stat math,
sample thresholds/city widening/exclusions/mixed sources/period,
mocked provider success (price fields dropped) and failure/invalid
fallback, BYOK not stored/logged/returned (asserted against response,
console logs, and the database), BYOK disabled, rate limit, and
"helper creates no job" throughout. No live provider calls in tests.

Not verified live: real OpenAI/Gemini calls (no key configured by
design), native-speaker review of the new ha/yo/ig/pcm strings
(docs/I18N.md), and price guidance against production data volume.
