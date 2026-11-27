import { containsVerbatim } from './text';

export interface PriorValue {
  value: string | null;
  evidence: string | null;
}

export interface NextValue {
  value: string | null;
}

/**
 * Is a field's evidence unchanged between the base version and the new one?
 *
 *   unchanged ⇔ the base value's evidence (normalized) still appears verbatim in the NEW version's
 *               text, AND the newly extracted value equals the base value.
 *
 * - Position-independent: never diffs documents or compares offsets, so inserted paragraphs and
 *   re-flowed lines don't matter.
 * - Robust to LLM quoting nondeterminism: we don't compare quote-to-quote (run 2 may quote a
 *   shorter/longer span); we ask whether the passage the reviewer actually approved still exists.
 * - Value equality covers the reverse case: the old line still exists but the model now reads the
 *   field from somewhere else.
 * - Both gaps ⇒ unchanged (an acknowledged "not in document" stays acknowledged). One side gap ⇒ changed.
 *
 * When in doubt the answer is "changed": a false "changed" costs one click, a false "unchanged"
 * silently trusts an unreviewed value.
 */
export function isEvidenceUnchanged(prior: PriorValue, next: NextValue, nextText: string): boolean {
  if (prior.value === null && next.value === null) return true;
  if (prior.value === null || next.value === null) return false;
  if (!prior.evidence) return false;
  return prior.value === next.value && containsVerbatim(nextText, prior.evidence);
}
