import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  ClaimLostError,
  claimVersion,
  completeExtraction,
  failExtraction,
  finishLostAttempt,
  heartbeat,
  storeParsedText,
  type AttemptLog,
  type Claim,
  type Db,
} from '@lomi/db';
import {
  extractPdfText,
  isEvidenceUnchanged,
  runExtraction,
  type ExtractionPrompt,
  type LlmClient,
  type LlmResponse,
} from '@lomi/extraction';
import { WORKER_CONFIG, type WorkerConfig } from './config';
import { DB, LLM } from './tokens';

export type ProcessOutcome = 'skipped' | 'extracted' | 'requeued' | 'failed' | 'lost';

/**
 * One extraction attempt for one version. Everything that matters is written to Postgres;
 * this method can be killed at any line and the reconciler will recover the version.
 */
@Injectable()
export class ExtractionService {
  private readonly logger = new Logger(ExtractionService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(LLM) private readonly llm: LlmClient,
    @Inject(WORKER_CONFIG) private readonly cfg: WorkerConfig,
  ) {}

  async process(versionId: string): Promise<ProcessOutcome> {
    const claim = await claimVersion(this.db, versionId, this.cfg.LEASE_MS);
    if (!claim) {
      // Duplicate job, already done, superseded, or backing off: nothing to do.
      this.logger.debug(`version ${versionId} not claimable; skipping`);
      return 'skipped';
    }
    this.logger.log(`extracting version ${versionId} (attempt ${claim.attemptNo})`);

    const beat = setInterval(() => {
      heartbeat(this.db, claim, this.cfg.LEASE_MS)
        .then((held) => {
          if (!held)
            this.logger.warn(
              `lost claim on ${versionId} (superseded or reaped); result will be discarded`,
            );
        })
        .catch((err) =>
          this.logger.warn(`heartbeat failed for ${versionId}: ${(err as Error).message}`),
        );
    }, this.cfg.HEARTBEAT_MS);

    const started = Date.now();
    let log: AttemptLog = { llmProvider: this.llm.name };
    try {
      let text = claim.parsedText;
      if (text === null) {
        text = await extractPdfText(claim.fileBytes);
        await storeParsedText(this.db, claim, text);
      }
      const result = await runExtraction(this.llm, claim.documentType, text);
      log = this.logFrom(result.prompt, result.responses, started, result.promptVersion);
      const summary = await completeExtraction(this.db, {
        claim,
        values: result.values,
        log,
        isEvidenceUnchanged,
      });
      this.logger.log(
        `extracted ${versionId}: ${result.values.filter((v) => v.value === null).length} gap(s), ` +
          `${summary.carriedOver} carried over, ${summary.changed} changed`,
      );
      return 'extracted';
    } catch (err) {
      return this.handleFailure(claim, err, { ...log, ...this.logFromError(err, started) });
    } finally {
      clearInterval(beat);
    }
  }

  private async handleFailure(
    claim: Claim,
    err: unknown,
    log: AttemptLog,
  ): Promise<ProcessOutcome> {
    if (err instanceof ClaimLostError) {
      await finishLostAttempt(this.db, claim, log);
      this.logger.warn(`discarded result for ${claim.versionId}: claim lost before commit`);
      return 'lost';
    }
    const message = (err as Error).message ?? String(err);
    const transient = (err as { transient?: unknown }).transient === true;
    const outcome = await failExtraction(this.db, {
      claim,
      error: message,
      transient,
      backoffMs: this.cfg.RETRY_BACKOFF_MS,
      log,
    });
    this.logger.warn(
      `attempt ${claim.attemptNo} on ${claim.versionId} failed (${transient ? 'transient' : 'permanent'}) → ${outcome}: ${message}`,
    );
    return outcome;
  }

  private logFrom(
    prompt: ExtractionPrompt | undefined,
    responses: LlmResponse[] | undefined,
    started: number,
    promptVersion?: string,
  ): AttemptLog {
    const last = responses?.[responses.length - 1];
    return {
      llmProvider: this.llm.name,
      model: last?.model ?? null,
      promptVersion,
      prompt,
      rawResponse: responses?.map((r) => r.raw),
      inputTokens: sum(responses, 'inputTokens'),
      outputTokens: sum(responses, 'outputTokens'),
      durationMs: Date.now() - started,
    };
  }

  private logFromError(err: unknown, started: number): AttemptLog {
    const e = err as { prompt?: ExtractionPrompt; responses?: LlmResponse[] };
    if (e?.prompt || e?.responses) return this.logFrom(e.prompt, e.responses, started);
    return { durationMs: Date.now() - started };
  }
}

function sum(
  responses: LlmResponse[] | undefined,
  key: 'inputTokens' | 'outputTokens',
): number | null {
  if (!responses?.length || responses.some((r) => r[key] === null)) return null;
  return responses.reduce((acc, r) => acc + (r[key] ?? 0), 0);
}
