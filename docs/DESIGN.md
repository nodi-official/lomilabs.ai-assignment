# Design note — Lomi document review

Status: **pre-implementation design, approved before coding.** Kept for the record; the README
describes what was built and wins where they differ. Notable changes during implementation:
PDF bytes live in Postgres (`bytea`) instead of a volume; `attempt_limit` lets a manual retry grant
a fresh budget; the _reviewable_ version is the latest extracted one (so v1 stays reviewable while
v2 extracts, and those reviews carry over); backoff is applied by the reconciler via `not_before`.

## 1. Core principle

**Postgres is the only source of truth. Redis is a doorbell.**
A BullMQ job only says "go look at version X". Everything a user can see — version status,
attempts, errors, prompts/responses, values, reviews — lives in Postgres. Every job can be lost
(FLUSHALL), duplicated (retry, reconciler, impatient user) or killed mid-flight, and the system
must still converge. That is achieved with three mechanisms:

1. **Postgres row = outbox.** A version row in status `queued` _is_ the pending work. Enqueueing
   to Redis is best-effort after the DB commit.
2. **Conditional claim + fencing token.** A worker may only work a version it atomically moved
   `queued → extracting`, and may only commit results if it still holds that claim.
3. **Reconciler.** On worker startup and every 30 s, re-enqueue anything Postgres says is
   unfinished and that Redis may have forgotten.

## 2. Schema

```
Document
  id            text PK            -- manifest id for seeds ("doc-invoice-001"), uuid for uploads
  type          enum(invoice, lease, market_report)
  title         text
  createdAt

DocumentVersion
  id            uuid PK
  documentId    FK → Document
  versionNumber int                -- UNIQUE(documentId, versionNumber)
  filePath      text               -- on a docker volume (object storage when deployed)
  fileSha256    text
  parsedText    text NULL          -- stored once parsed; evidence for vN always checked against vN
  status        enum(queued, extracting, extracted, failed, superseded)
  attempts      int default 0
  claimToken    uuid NULL          -- fencing token of the worker currently holding it
  leaseUntil    timestamptz NULL   -- heartbeat-extended while extracting
  lastError     text NULL
  baseVersionId FK NULL            -- which extracted version carry-over was computed against
  createdAt, extractedAt

ExtractionAttempt                  -- one row per try; debuggability + visible job history
  id, versionId FK, attemptNo, claimToken
  startedAt, finishedAt
  outcome       enum(running, succeeded, failed, abandoned, superseded)
  model, prompt text, rawResponse jsonb, error text, durationMs, inputTokens, outputTokens

ExtractedValue                     -- immutable LLM output (after validation)
  id uuid PK
  versionId     FK                 -- UNIQUE(versionId, field)  ← duplicate-run guard
  field, fieldType
  value         text NULL          -- normalized (ISO date, decimal string, …); NULL = gap
  gapReason     text NULL          -- required when value is NULL
  evidence      text NULL          -- verbatim quote as returned by the LLM
  evidenceStart, evidenceEnd int NULL  -- offsets into version.parsedText (for highlighting)
  previousValueId FK NULL          -- same field in baseVersion (shown when it changed)
  evidenceChanged bool NULL        -- NULL on first version

Review                             -- append-only; latest row per value is the current state
  id uuid PK
  valueId       FK
  action        enum(approve, correct)
  correctedValue text NULL         -- required when action = correct
  note          text NULL
  carriedFromReviewId FK NULL      -- set when produced by carry-over
  createdAt
```

**Corrections are annotations, not replacements.** `ExtractedValue.value` is never mutated: it is
what the LLM said, with its evidence. The effective value is `latestReview.correctedValue ?? value`.
This keeps provenance (what the model said vs what a human decided), makes the LLM's error rate
measurable, and makes carry-over trivial (copy a review row). The API returns both `extracted` and
`effective`; the UI shows a correction as the extracted value struck through beside the correction.

**Review state of a value** (derived, never stored):
`pending` (no review) · `approved` · `corrected` · `carried_over` (latest review has
`carriedFromReviewId`). Gaps are pending until a reviewer approves ("confirmed absent") or
corrects them (supplies the value). Re-reviewing a value appends a new row.

**Older versions are read-only.** Once a newer version is `extracted`, reviews on the older
version return 409; it remains fully queryable (values, reviews, text, attempts).

## 3. Extraction flow

```
POST /documents (multipart: type, file)
  tx: insert Document + Version(v1, queued)          → commit
  best-effort: queue.add('extract', {versionId}, {jobId: `${versionId}:${attempts}`})
  202 { document, version, status: 'queued' }        -- never waits for parsing or the LLM
```

If Redis is down the upload still succeeds; the reconciler enqueues it later.

**Worker job:**

1. **Claim**: `UPDATE version SET status='extracting', claimToken=$t, leaseUntil=now()+90s,
attempts=attempts+1 WHERE id=$v AND status='queued' RETURNING *`.
   0 rows ⇒ someone else has it / it's done / superseded ⇒ ack and exit. _(duplicate-job guard)_
2. Insert `ExtractionAttempt(running)`. Heartbeat extends `leaseUntil` every 30 s.
3. Parse PDF → store `parsedText` (if not already stored). Call LLM. Validate (section 4).
4. **Commit** in one transaction, fenced:
   `UPDATE version SET status='extracted' ... WHERE id=$v AND status='extracting' AND claimToken=$t`.
   If 0 rows ⇒ we lost the claim (lease expired and reclaimed, or superseded) ⇒ rollback, attempt
   `abandoned`/`superseded`. Otherwise insert all values (+ `UNIQUE(versionId, field)` as a
   second line of defence), carry-over reviews, attempt `succeeded`. All-or-nothing per version.
5. **Errors**: transient (LLM 429/5xx/timeout) → back to `queued` with backoff while
   `attempts < 3`; permanent (unparseable PDF, invalid LLM output after 1 repair try) or attempts
   exhausted → `failed` + `lastError`. `POST /documents/:id/retry` moves `failed → queued`.
   BullMQ's own retry is _not_ used for business retries — its state would vanish on FLUSHALL.

**Reconciler** (in worker, startup + every 30 s, `FOR UPDATE SKIP LOCKED` batches):

- `queued` older than 10 s → (re)enqueue. BullMQ dedupes by jobId, so this is safe to spam.
- `extracting` with `leaseUntil < now()` (worker killed) → `queued` (or `failed` if attempts
  exhausted), attempt marked `abandoned`, enqueue.

**What this buys against the required scenarios**

| Scenario                                       | Outcome                                                                             |
| ---------------------------------------------- | ----------------------------------------------------------------------------------- |
| `docker compose restart` / kill worker mid-LLM | lease expires ≤ 90 s → requeued → completes; attempt history shows `abandoned`      |
| `FLUSHALL` + restart                           | rows still `queued`/`extracting` → reconciler re-enqueues; values/reviews untouched |
| Same version extracted twice                   | claim gate + fencing token + unique constraint                                      |
| LLM / parse error                              | `failed` with `lastError`, Retry button                                             |
| Postgres down                                  | worker job errors, nothing committed; reconciler picks up when it's back            |

## 4. Evidence validation (hallucination defence)

The LLM is called with tool-use / JSON schema, temperature 0, and asked per field for
`{ found, value, evidence, reason }`, where `evidence` is the **full line/sentence including the
label** (e.g. `Due Date: 2025-10-14`, not `2025-10-14`) and `value` is normalized per type
(date → `YYYY-MM-DD`, money → `5230.29` + currency, percent → `4.2`, number → `24`).

For each field, in order — any failure turns it into a gap with that reason:

1. Not found → gap, reason from the LLM.
2. Value fails its type's Zod schema → gap `"value not in expected <type> format"`.
3. **Verbatim check**: `normalize(evidence)` must be a substring of `normalize(parsedText)` of
   _this_ version. `normalize` = NFKC, curly quotes/dashes → ASCII, collapse all whitespace runs
   to one space, trim. Case and punctuation are **not** normalized. (Whitespace must be forgiven:
   PDF text extraction emits arbitrary line breaks/spacing; nothing else is.) Offsets are mapped
   back to the raw text for highlighting.
4. **Value ⊂ evidence** (cheap second check): for money/percent/number, the digits of the value
   must appear in the evidence (`5230.29` vs `$5,230.29`). Dates/strings skip this (e.g.
   `March 1, 2025` → `2025-03-01`).

Gaps are stored as rows (`value NULL`, `gapReason`), never dropped. Expected on the fixtures:
`median_household_income` is a gap on the market report.

## 5. Re-extraction and carry-over — what "unchanged" means

When version N is extracted, `base` = the latest **extracted** version before N (superseded or
failed versions are skipped). For each field:

> **Evidence unchanged ⇔ the base value's evidence (normalized) still appears verbatim in version
> N's text, AND the extracted value is equal (or both are gaps).**

- Unchanged + base value has a review → copy the review to the new value with
  `carriedFromReviewId` → state `carried_over`.
- Unchanged + base value was never reviewed → `pending` (nothing to carry).
- Changed → `pending`, `previousValueId` set, UI shows previous value + its latest review.

Why this definition:

- **Position-independent.** We never diff documents or compare offsets, so inserted paragraphs,
  reflowed lines or reordered sections don't matter.
- **Immune to LLM quoting nondeterminism.** We don't compare the two quotes to each other (run 2
  may quote `INV-2025-0847` where run 1 quoted `Invoice Number: INV-2025-0847`); we check whether
  the _passage the reviewer actually approved_ still exists in the new text.
- **Value equality guards the other direction**: the old line still exists but the model now reads
  a different value from elsewhere → pending.
- Quotes must include their label (section 4), so a bare `2025-09-14` that reappears in an
  unrelated sentence can't falsely vouch for a changed field.

Checked against the fixtures (invoice v1 → v2): `Due Date: 2025-10-14` and
`Total Due: $5,230.29` are gone → **due_date, total_amount pending**; `Invoice Number: …`,
`Issue Date: 2025-09-14`, `MERIDIAN OFFICE SUPPLIES LLC` still present → **3 carried over**.
Exactly the two changed fields. This is a unit test.

Bias: when in doubt, pending. A false "changed" costs a reviewer a click; a false "unchanged"
silently trusts an unreviewed value.

## 6. New version while the previous one is still extracting → **supersede**

`POST /documents/:id/versions` in one transaction: insert vN+1 (`queued`) and set any older
`queued`/`extracting` version of that document to `superseded`. The in-flight worker's fenced
commit then fails, its results are discarded and its attempt is marked `superseded`. vN+1's
carry-over base is the latest _extracted_ version.

Why not the alternatives: **reject** pushes a retry loop onto the client for a race they can't
see; **queue** spends LLM money and reviewer attention on a version that's already obsolete.
The client's newest document is the one that matters. Superseded versions stay queryable and are
clearly labelled.

Also: uploading a file whose SHA-256 equals the current version's returns the existing version
(200) instead of creating a duplicate — impatient double-submits are a no-op.

## 7. API

| Method | Path                         | Notes                                                                |
| ------ | ---------------------------- | -------------------------------------------------------------------- |
| POST   | `/documents`                 | multipart `type`, `file` (+ optional `title`) → 202                  |
| POST   | `/documents/:id/versions`    | multipart `file` → 202; supersedes in-flight                         |
| GET    | `/documents`                 | list: status, current version, progress counts                       |
| GET    | `/documents/:id`             | current version, status, values (+ evidence, review state, previous) |
| GET    | `/documents/:id/versions/:n` | any version, read-only, incl. parsedText                             |
| GET    | `/documents/:id/progress`    | `{pending, approved, corrected, carriedOver, total}`                 |
| POST   | `/documents/:id/retry`       | `failed → queued`                                                    |
| POST   | `/values/:id/review`         | `{action:'approve', note?}` or `{action:'correct', value, note?}`    |

"Current version" = highest version number. Document status = current version's status.

## 8. UI

- **List**: title, type, version, status badge, "3 need review" progress bar, upload buttons.
- **Detail**: two panes — values left, document text right with the selected quote highlighted.
  Values sorted by attention: changed-pending → pending → gaps → corrected/approved → carried over.
  A header summary ("2 values changed in v2 need review") answers the 5-second test.
  Each card: field, value, verbatim quote, badges (`carried over from v1`, `changed`, `gap`),
  previous value + previous review when changed, Approve / Correct (value + optional note).
  Version switcher shows older versions read-only. Failed → error + Retry.
- **Freshness**: TanStack Query polls every 2 s _only while_ the document is `queued`/`extracting`;
  otherwise data refreshes on focus and after mutations. Status changes a handful of times per
  document lifetime and reviewers act on one screen — SSE/WebSockets would add infra for nothing.

## 9. Monorepo

```
apps/api         NestJS HTTP API — never calls the LLM
apps/worker      NestJS standalone app — BullMQ consumer + reconciler
apps/web         React + Vite + TanStack Query + Tailwind
packages/db          Prisma schema, migrations, seed, client
packages/contracts   Zod DTOs + field definitions (from fixtures/expected-fields.json)
packages/extraction  pure: pdf→text, prompt, LLM adapters (anthropic, fake), validation, carry-over
packages/config      tsconfig + eslint presets
```

Boundaries: `extraction` has no Nest/DB/network dependencies except behind an LLM adapter
interface → fast, exhaustive unit tests. `db` is the only package that knows Prisma. `web`
depends only on `contracts`.
Turbo tasks: `build` (`dependsOn: ^build`, cached outputs), `test`, `lint`, `typecheck`
(`dependsOn: ^build`), `db:generate` before build.

Compose: `postgres`, `redis` (healthchecks) → `migrate` (one-shot: `prisma migrate deploy` +
idempotent seed of v1 from `fixtures/`) → `api`, `worker`, `web`. LLM key via `.env`;
`LLM_PROVIDER=fake` runs the whole stack without a key (deterministic answers for the fixtures).

## 10. Tests (what's most likely to break)

- **Unit (extraction)**: normalize/verbatim check incl. whitespace/linebreak cases and a
  hallucinated quote; value⊂evidence; type validation; carry-over on invoice v1→v2 = exactly
  {due_date, total_amount} pending; LLM requoting doesn't cause false changes.
- **Integration (Testcontainers PG + Redis, fake LLM)**: upload returns before extraction;
  duplicate jobs → one set of values; killed worker (expired lease) → requeued → completes;
  FLUSHALL → reconciler completes queued/extracting; new version mid-extraction → old superseded,
  stale commit rejected; LLM error → `failed` → retry → `extracted`; review on old version → 409.

## 11. Cut for time (planned)

Auth/reviewer identity (a free-text reviewer name at most), OCR / scanned PDFs, multi-page
chunking, Playwright e2e, object storage locally, pagination, cost dashboards.

## 12. At 10,000 documents

Paginated list + indexes on `(status)`, `(documentId, versionNumber)`; denormalized progress
counters updated in the review transaction; files in GCS/S3; worker horizontal scaling with a
BullMQ rate limiter per LLM provider; reconciler stays cheap via `SKIP LOCKED` batches + partial
index on unfinished statuses; long documents chunked with per-chunk evidence; prompt caching /
batch API for cost; move `parsedText` and raw LLM responses to object storage or a separate table.
