export class PdfParseError extends Error {
  readonly transient = false;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PdfParseError';
  }
}

/**
 * Extract the text layer of a PDF. unpdf (a pdf.js build) is ESM-only, hence the dynamic import
 * (kept as a real `import()` because tsconfig uses module=Node16).
 * Scanned PDFs without a text layer are rejected rather than sent to the LLM empty.
 */
export async function extractPdfText(bytes: Uint8Array): Promise<string> {
  let text: string;
  try {
    const { getDocumentProxy, extractText } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const result = await extractText(pdf, { mergePages: false });
    text = (result.text as string[]).join('\n\f\n');
  } catch (err) {
    throw new PdfParseError(`could not parse PDF: ${(err as Error).message}`, { cause: err });
  }
  if (text.replace(/\s/g, '').length === 0) {
    throw new PdfParseError(
      'PDF has no extractable text layer (scanned image?) — OCR is not supported',
    );
  }
  return text;
}
