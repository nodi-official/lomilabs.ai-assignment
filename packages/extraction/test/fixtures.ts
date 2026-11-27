import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractPdfText } from '../src/pdf';

const DIR = join(__dirname, '../../../fixtures/documents');

export async function fixtureText(file: string): Promise<string> {
  return extractPdfText(new Uint8Array(readFileSync(join(DIR, file))));
}
