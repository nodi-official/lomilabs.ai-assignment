# Lomi document review

PDFs go in, an LLM extracts typed values **with verbatim evidence**, a human approves or corrects
each value beside its source passage, and when a revised PDF arrives only the values whose evidence
changed go back to the reviewer.

> Original assignment brief: [`docs/ASSIGNMENT.md`](docs/ASSIGNMENT.md). Pre-implementation design
> note: [`docs/DESIGN.md`](docs/DESIGN.md) (this README wins where they differ).

## Run it

```sh
cp .env.example .env          # put your ANTHROPIC_API_KEY in it (or set LLM_PROVIDER=fake)
docker compose up --build
```

|           |                                          |
| --------- | ---------------------------------------- |
| Review UI | http://localhost:8080                    |
| API       | http://localhost:3000 (`GET /documents`) |

`docker compose up` starts Postgres and Redis, runs migrations, seeds **version 1** of the three
fixture documents, then starts the API, worker and UI. The seed writes `queued` rows to Postgres
only — the worker's reconciler discovers them, which is the same path that recovers from a Redis flush.

**What to click first**

1. The list shows three documents extracting, then `extracted` with "5/5/6 to review".
2. Open **Market report** — note `median_household_income` is a **gap** with the model's reason
   (the document doesn't state it). Click a value: its quote is highlighted in the parsed text on the right.
3. Open **Invoice**, approve all five values (correct one if you like).
4. **Upload new version** → `fixtures/documents/invoice-001.v2.pdf`. While it extracts, v1 stays
   reviewable. Afterwards the banner reads _"2 values need review · 2 changed since v1 · 3 carried
   over unchanged"_: `due_date` and `total_amount` are on top with their v1 value and review beside
   them; the other three keep their approval, marked _carried over from v1_. v1 stays browsable (read-only).

**Failure drills** (the ones the brief says you'll run)

```sh
# Kill the worker mid-extraction: the version is recovered when its lease expires (~30 s here)
docker compose kill worker && docker compose up -d worker

# Restart everything mid-extraction
docker compose restart

# Lose all of Redis
docker compose exec redis redis-cli FLUSHALL && docker compose restart
```

To widen the "mid-extraction" window without burning tokens: `LLM_PROVIDER=fake FAKE_LLM_DELAY_MS=20000 docker compose up -d worker`.
Every attempt (including abandoned ones) is listed under _Extraction history_ on the document page,
and the full prompt + raw LLM response is at `GET /documents/:id/versions/:n/attempts` ("LLM log" link).

### Develop / test without Docker

Needs Node 22, pnpm 10, and a disposable Postgres + Redis for integration tests.

```sh
pnpm install
pnpm turbo run build lint typecheck test            # unit tests: no services needed
TEST_DATABASE_URL=postgresql://… TEST_REDIS_URL=redis://localhost:6379/1 \
  pnpm turbo run test:integration --concurrency=1   # wipes those databases
```

`pnpm dev` runs api + worker + Vite (`:5173`, proxying `/api`) against `DATABASE_URL` / `REDIS_URL`.
CI (`.github/workflows/ci.yml`) runs all of the above against service containers.

## Deploy on Vercel

`vercel.json` deploys the repo as one Vercel project:

| Piece              | Vercel primitive                                                                  | Public?         | Notes                                                                                                                                            |
| ------------------ | --------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `web` (`apps/web`) | Service, Vite static build                                                        | `/` (catch-all) | SPA fallback to `index.html`; calls the API same-origin at `/api`.                                                                               |
| `api` (`apps/api`) | Service, NestJS → one Vercel Function                                             | `/api/*`        | The API accepts its routes with or without the `/api` prefix (nginx strips it locally; Vercel forwards it unchanged), so they stay `/documents`. |
| `worker`           | **Daemon** (container from the root `Dockerfile`, whose last stage is the worker) | no              | A BullMQ consumer pulls its own work, so it can't be a request-driven service. Daemons run in **production deployments only** (beta).            |

No service bindings: no service calls another over HTTP. The browser reaches the API through the
public `/api` route; the API and worker talk only through Postgres and Redis.

Set in the Vercel project (all environments that should work):
`DATABASE_URL` (Postgres, e.g. Neon/Supabase from the Marketplace), `REDIS_URL` (a Redis that supports
BullMQ's Lua scripts and blocking commands), `ANTHROPIC_API_KEY`, optionally `ANTHROPIC_MODEL`,
`LLM_PROVIDER`. Production builds of `api` run `prisma migrate deploy` + the idempotent seed.

Serverless-specific details (each found by building with `vercel build` and running the traced function):
explicit `@Inject(...)` tokens because Vercel's compiler drops decorator metadata; a static
`ExpressAdapter` import because Nest otherwise `require`s it dynamically and tracing misses it;
`includeFiles` for Prisma's `query_compiler_bg.wasm`, which the client reads from disk. Request
bodies are capped at 4.5 MB by Vercel Functions (fine for the one-page fixtures).

## Monorepo layout

pnpm workspaces + Turborepo. `build`, `typecheck`, `lint`, `test`, `test:integration` are Turbo
tasks that depend on `^build` (and Prisma `db:generate`), so `turbo run test` in a clean checkout
builds exactly the packages the tests need, cached.

```
apps/
  api/        NestJS HTTP API. Writes rows, rings the queue doorbell. Never calls the LLM.
  worker/     NestJS standalone app: BullMQ consumer + reconciler. The only thing that calls the LLM.
  web/        React + Vite + TanStack Query + Tailwind review UI (nginx in Docker).
packages/
  contracts/  Field definitions, value formats/parsing, API request schemas (Zod) + response types.
              Shared by api, worker and web — one parser validates LLM output AND reviewer corrections.
  extraction/ Pure logic, no DB/framework: PDF→text, prompt, LLM adapters (Anthropic, fake),
              evidence validation, the carry-over rule. Exhaustively unit-tested on the fixtures.
  db/         Prisma schema + SQL migrations + seed, and every state transition (claim, complete,
              fail, reap, supersede, review) as fenced conditional updates.
  jobs/       The Redis contract: queue name, payload, deterministic job ids.
  config/     Shared tsconfig + ESLint presets.
```

Why these boundaries: the code most likely to be wrong (verbatim matching, normalization, "did this
change?") lives in `extraction` with no I/O, so it's tested fast and directly. All correctness under
concurrency lives in `db/transitions.ts`, one file you can audit. `api` and `worker` are thin
adapters over those two. The worker is a separate deployable so it can be killed, restarted and
scaled independently of the API (and so a kill drill never takes the UI down).

## Schema

```
documents ─< document_versions ─< extracted_values ─< reviews
                    │    └─< extraction_attempts        │      └─ carried_from_review_id → reviews
                    └─ base_version_id → document_versions
                         extracted_values.previous_value_id → extracted_values (same field, base version)
```

- **`document_versions`** — one per uploaded PDF (bytes in `bytea`; parsed text stored once parsed,
  so evidence for vN is always checked and highlighted against vN's own text, forever). Its `status`
  _is_ the work queue. Holds `claim_token` + `lease_until` while extracting, `attempts` /
  `attempt_limit`, `last_error`. Never deleted.
- **`extraction_attempts`** — one row per try: outcome (`running/succeeded/failed/abandoned/superseded`),
  model, prompt, raw response, tokens, error. The visible job history.
- **`extracted_values`** — immutable validated LLM output. Either a value with evidence + offsets, or
  a gap with a reason (a CHECK constraint makes "neither"/"both" impossible). `UNIQUE(version_id, field)`.
  On re-extraction: `previous_value_id` + `evidence_changed`.
- **`reviews`** — append-only; the latest row is the value's state. Carried-over reviews point at the
  review they were copied from.

**Corrections are annotations, not replacements.** The LLM's value is never overwritten; the
effective value is `latest correction ?? extracted value`. That keeps provenance (what the model
said vs what a human decided), makes model accuracy measurable, and makes carry-over a row copy. The
API returns both `value` and `effectiveValue`; the UI shows the extracted value struck through beside
the correction. Review state is derived: `pending | approved | corrected | carried_over`.

Invariants enforced by Postgres, not just code: value-xor-gap, value-has-evidence,
correction-has-value, extracting-has-claim, and **at most one in-flight version per document**
(partial unique index — the supersede policy can't be violated even by a bug).

## How extraction is coordinated

**Postgres is the only source of truth; Redis is a doorbell.** A BullMQ job carries only a version
id. Everything a user can see lives in Postgres. Jobs may be lost (FLUSHALL), duplicated (retries,
reconciler, impatient users) or killed mid-flight; three mechanisms make that harmless:

1. **The row is the outbox.** Upload = insert `queued` version and commit, _then_ best-effort enqueue
   (1 s timeout, offline queue disabled). If Redis is down the upload still returns 202 instantly.
2. **Claim + fencing token.** The worker takes a version with
   `UPDATE … SET status='extracting', claim_token=$t, lease_until=now()+lease WHERE id=$v AND status='queued'`.
   Zero rows ⇒ duplicate/done/superseded ⇒ no-op. Heartbeats extend the lease. The commit — values,
   carry-over and the status flip, in one transaction — is again conditional on
   `status='extracting' AND claim_token=$t`, so a worker whose lease was reaped or whose version was
   superseded cannot write anything.
3. **Reconciler** (in every worker, at startup and every few seconds): versions `extracting` with an
   expired lease → back to `queued` (or `failed` if the attempt budget is spent); every due `queued`
   version → enqueued with a deterministic job id (`<version>-a<attempts>`), so re-enqueueing is idempotent.

| Scenario                                                         | What happens                                                                                                                |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Worker killed / `docker compose restart` mid-LLM-call            | Lease expires → reaper requeues → completes. History shows `abandoned`, then `succeeded`.                                   |
| `FLUSHALL` (+ restart)                                           | Nothing in Postgres changes. Reconciler rebuilds the queue from `queued` rows; leases of in-flight work expire and requeue. |
| Same version extracted twice                                     | Claim gate, fencing token, and `UNIQUE(version_id, field)` as the last line.                                                |
| LLM 429/5xx/timeout                                              | Back to `queued` with exponential backoff, up to 3 attempts, then `failed`.                                                 |
| Unparseable PDF, model ignores the schema twice, missing API key | `failed` immediately with the reason. **Retry** gives a fresh attempt budget.                                               |
| Redis down                                                       | Uploads/reviews keep working; extraction resumes when it's back.                                                            |
| Postgres down                                                    | Nothing is committed; jobs fail, leases expire, the reconciler re-drives once it's back.                                    |

BullMQ's own retries are off — business retries are tracked in Postgres, so they survive a flush.
All writes for one document (new version, completion with carry-over, review) serialize on a
`SELECT … FOR UPDATE` of the document row, so a review landing on v1 while v2 commits is either
carried over or rejected — never lost.

## Extraction and the hallucination defence

Prompt: forced tool call with a JSON schema; for each field `{found, value, evidence, reason}`.
Evidence must be the **full line/sentence including its label** ("Due Date: 2025-10-14", not
"2025-10-14"), copied character-for-character; values are normalized (ISO dates, plain decimals);
"never infer or compute". Temperature 0. Every value then goes through:

1. not found → **gap** with the model's reason;
2. value must parse as its type (same parser that validates reviewer corrections) → else gap;
3. **evidence must appear verbatim in this version's parsed text** → else gap
   ("Quoted evidence does not appear verbatim… : <quote>");
4. for money/number/percent, the number must actually be written in its own evidence → else gap.

"Verbatim" forgives exactly one thing — layout: NFKC, typographic quotes/dashes → ASCII,
whitespace runs collapsed. Case, punctuation and digits must match. Offsets are mapped back to the
raw text for highlighting. A malformed tool payload is retried once; then the attempt fails.

## Re-extraction: what "unchanged" means

> A field's evidence is **unchanged** iff the base version's evidence (normalized) still appears
> verbatim in the **new** version's text **and** the newly extracted value equals the old one.
> (Both gaps ⇒ unchanged; gap ↔ value ⇒ changed.)

The base is the latest _extracted_ earlier version. Unchanged + reviewed → the review is copied
(`carried_over`); changed → `pending` with the previous value and its review shown beside it.

- **Position-independent**: no document diff, no offsets — inserted paragraphs and re-flowed text
  don't matter.
- **Robust to LLM nondeterminism**: we never compare quote to quote (run 2 may quote a different
  span); we ask whether _the passage the reviewer approved_ still exists.
- **Value equality** catches the reverse: the old line survives but the model reads the field elsewhere.
- **Labelled quotes** stop a bare `2025-09-14`, repeated in v2's new "supersedes the version issued on
  2025-09-14" sentence, from vouching for anything.
- **Biased to "changed"**: a false "changed" costs a click; a false "unchanged" silently trusts an
  unreviewed value.

On the fixtures this yields exactly `due_date` and `total_amount` (unit-tested on the real PDFs, and
end-to-end through the HTTP API).

## Decisions the brief left open

| Decision                                 | Choice                                                                                                              | Why                                                                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Correction model                         | Annotation beside the immutable LLM value                                                                           | Provenance, measurable model accuracy, trivial carry-over.                                                                                                                     |
| New version while previous is extracting | **Supersede**: older in-flight version → `superseded`; its worker's fenced commit fails and its result is discarded | Reject pushes a retry loop onto the client for a race they can't see; queueing spends LLM money and reviewer time on an obsolete document. Enforced by a partial unique index. |
| Which version is reviewable              | The latest **extracted** one; older extracted versions are read-only history (409)                                  | While v2 extracts, reviewers keep working on v1 — and those reviews carry over.                                                                                                |
| Identical re-upload                      | No-op (same SHA-256 as current version)                                                                             | Impatient double-submits.                                                                                                                                                      |
| Store parsed text or re-parse            | Store per version                                                                                                   | Evidence for vN must keep matching vN's text after vN+1 exists, independent of parser upgrades.                                                                                |
| PDF storage                              | `bytea` in Postgres                                                                                                 | One-page fixtures; no shared volume between containers (Cloud Run has none). Object storage at scale.                                                                          |
| UI freshness                             | Poll every 2 s **only** while something is queued/extracting; refetch on focus/mutation otherwise                   | A document changes status a handful of times; SSE/WebSockets would add infra (sticky connections, fan-out from the worker) for no user-visible gain.                           |
| Retries                                  | Transient → automatic with backoff (3 attempts); permanent → `failed` + Retry button                                | Failure is a state; nothing is retried forever.                                                                                                                                |
| ORM                                      | Prisma (Rust-free `engineType = "client"` over `pg`) + hand-written SQL migrations                                  | No native query engine in images; SQL migrations carry the CHECKs and partial indexes Prisma can't model. Integration tests build their DB from the same SQL files.            |

## Tests

Most likely to break → most tested.

- `packages/extraction` (unit, real fixture PDFs): verbatim matching incl. re-flowed/typographic text
  and fabricated quotes, value-in-evidence, type parsing, gap handling, malformed output repair,
  **invoice v1→v2 changes exactly {due_date, total_amount}**, LLM requoting, whole-text shifts.
- `packages/db` (integration, Postgres): exclusive claims under 8-way concurrency, stale worker fenced
  out after its lease was reaped, supersede + DB-enforced single in-flight version, transient/permanent
  failure + retry budget, carry-over including corrections, review racing a completion, CHECK constraints.
- `apps/worker` (integration, **spawns the real worker process**): SIGKILL mid-extraction recovers,
  FLUSHALL + restart completes queued and mid-flight work without touching values/reviews, 5 duplicate
  jobs across 2 workers → one attempt, failures end `failed`, transient retries stop at the budget.
- `apps/api` (integration, HTTP): 202 + doorbell, **202 even with Redis unreachable**, validation, gaps,
  approve/correct/422, progress, the full v1→v2 flow, 409 on history, supersede, retry, 404s.
- `apps/web` (unit): attention ordering and the headline sentence.

## What I cut, and what I'd do next

Cut deliberately: auth and reviewer identity (reviews have no author yet), OCR for scanned PDFs
(rejected with a clear error), multi-page chunking, browser e2e tests, pagination, slim per-app
Docker images (`turbo prune` + `pnpm deploy`).

Next: reviewer identity + audit view; an evaluation set and a CI job that scores the prompt against
labelled documents (the attempts table already stores everything needed); abort the in-flight LLM
call as soon as a heartbeat reports the claim lost; Playwright smoke test of the re-review flow; a
schema-drift check in CI (`prisma migrate diff`, allow-listing the hand-written partial index/CHECKs).

## At 10,000 documents

- **List/progress**: paginate; denormalize progress counters onto the version, updated in the review
  transaction; indexes on `(document_id, status, version_number)`.
- **Throughput**: scale workers horizontally (the claim gate already makes N workers safe); add a
  BullMQ rate limiter per LLM provider/key; use the provider's batch API for backfills and prompt
  caching for the static instructions.
- **Reconciler**: already O(unfinished rows) via a partial index; batch with `FOR UPDATE SKIP LOCKED`
  and run it in one elected worker (or a cron) instead of every replica.
- **Storage**: PDFs to GCS/S3; parsed text and raw LLM responses to object storage or a separate table.
- **Documents**: longer documents need chunking with per-chunk evidence and page anchors; OCR.
- **Ops**: metrics on queue depth, attempt outcomes, gap rate per field and correction rate per field
  (the last two tell you where the prompt is weak).
