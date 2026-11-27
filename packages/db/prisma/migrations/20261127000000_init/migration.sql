-- Initial schema. Hand-written to match prisma/schema.prisma, plus the invariants Prisma's
-- schema language cannot express (CHECKs and a partial unique index) at the bottom.

CREATE TYPE "DocumentType" AS ENUM ('invoice', 'lease', 'market_report');
CREATE TYPE "VersionStatus" AS ENUM ('queued', 'extracting', 'extracted', 'failed', 'superseded');
CREATE TYPE "AttemptOutcome" AS ENUM ('running', 'succeeded', 'failed', 'abandoned', 'superseded');
CREATE TYPE "FieldType" AS ENUM ('string', 'date', 'money', 'number', 'percent');
CREATE TYPE "ReviewAction" AS ENUM ('approve', 'correct');

CREATE TABLE "documents" (
    "id" TEXT NOT NULL,
    "type" "DocumentType" NOT NULL,
    "title" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "documents_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "document_versions" (
    "id" TEXT NOT NULL,
    "document_id" TEXT NOT NULL,
    "version_number" INTEGER NOT NULL,
    "file_name" TEXT NOT NULL,
    "file_size" INTEGER NOT NULL,
    "file_sha256" TEXT NOT NULL,
    "file_bytes" BYTEA NOT NULL,
    "parsed_text" TEXT,
    "status" "VersionStatus" NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "attempt_limit" INTEGER NOT NULL DEFAULT 3,
    "claim_token" UUID,
    "lease_until" TIMESTAMP(3),
    "not_before" TIMESTAMP(3),
    "last_error" TEXT,
    "base_version_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "extracted_at" TIMESTAMP(3),
    CONSTRAINT "document_versions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "extraction_attempts" (
    "id" TEXT NOT NULL,
    "version_id" TEXT NOT NULL,
    "attempt_no" INTEGER NOT NULL,
    "claim_token" UUID NOT NULL,
    "outcome" "AttemptOutcome" NOT NULL DEFAULT 'running',
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMP(3),
    "duration_ms" INTEGER,
    "llm_provider" TEXT,
    "model" TEXT,
    "prompt_version" TEXT,
    "prompt" JSONB,
    "raw_response" JSONB,
    "input_tokens" INTEGER,
    "output_tokens" INTEGER,
    "error" TEXT,
    CONSTRAINT "extraction_attempts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "extracted_values" (
    "id" TEXT NOT NULL,
    "version_id" TEXT NOT NULL,
    "field" TEXT NOT NULL,
    "field_type" "FieldType" NOT NULL,
    "value" TEXT,
    "gap_reason" TEXT,
    "evidence" TEXT,
    "evidence_start" INTEGER,
    "evidence_end" INTEGER,
    "previous_value_id" TEXT,
    "evidence_changed" BOOLEAN,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "extracted_values_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "reviews" (
    "id" TEXT NOT NULL,
    "value_id" TEXT NOT NULL,
    "action" "ReviewAction" NOT NULL,
    "corrected_value" TEXT,
    "note" TEXT,
    "carried_from_review_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "reviews_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "document_versions_document_id_version_number_key" ON "document_versions"("document_id", "version_number");
CREATE INDEX "document_versions_status_updated_at_idx" ON "document_versions"("status", "updated_at");
CREATE UNIQUE INDEX "extraction_attempts_version_id_attempt_no_key" ON "extraction_attempts"("version_id", "attempt_no");
CREATE UNIQUE INDEX "extracted_values_version_id_field_key" ON "extracted_values"("version_id", "field");
CREATE INDEX "reviews_value_id_created_at_idx" ON "reviews"("value_id", "created_at");

ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_base_version_id_fkey" FOREIGN KEY ("base_version_id") REFERENCES "document_versions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "extraction_attempts" ADD CONSTRAINT "extraction_attempts_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "document_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "document_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_previous_value_id_fkey" FOREIGN KEY ("previous_value_id") REFERENCES "extracted_values"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_value_id_fkey" FOREIGN KEY ("value_id") REFERENCES "extracted_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_carried_from_review_id_fkey" FOREIGN KEY ("carried_from_review_id") REFERENCES "reviews"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------------------------
-- Invariants Prisma can't model. The application maintains these too; the DB makes them true.
-- ---------------------------------------------------------------------------------------------

-- A value is either a value or a gap with a reason — never both, never neither.
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_value_xor_gap"
  CHECK (("value" IS NULL) = ("gap_reason" IS NOT NULL));
-- A non-gap value always carries its evidence.
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_value_has_evidence"
  CHECK ("value" IS NULL OR "evidence" IS NOT NULL);

-- A correction must say what the correct value is.
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_correction_has_value"
  CHECK (("action" = 'correct') = ("corrected_value" IS NOT NULL));

-- A version that is extracting holds a claim token and a lease.
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_extracting_has_claim"
  CHECK ("status" <> 'extracting' OR ("claim_token" IS NOT NULL AND "lease_until" IS NOT NULL));

-- Supersede semantics, enforced: at most one in-flight (queued/extracting) version per document.
CREATE UNIQUE INDEX "document_versions_one_in_flight_per_document"
  ON "document_versions"("document_id") WHERE "status" IN ('queued', 'extracting');

-- Cheap reconciler scans: only unfinished rows are indexed.
CREATE INDEX "document_versions_unfinished_idx"
  ON "document_versions"("status", "updated_at") WHERE "status" IN ('queued', 'extracting');
