import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIELD_DEFINITIONS } from '../src/fields';

describe('FIELD_DEFINITIONS', () => {
  it('matches fixtures/expected-fields.json exactly', () => {
    const fixture = JSON.parse(
      readFileSync(join(__dirname, '../../../fixtures/expected-fields.json'), 'utf8'),
    );
    expect(FIELD_DEFINITIONS).toEqual(fixture);
  });
});
