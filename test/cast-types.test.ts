import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { TrinoType } from '../src/types.js';
import { canCastType } from '../src/sql/casts.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/trino-484-cast-types.json', import.meta.url), 'utf8')) as {
  readonly referenceVersion: string;
  readonly types: readonly TrinoType[];
  readonly allowed: Readonly<Record<string, readonly TrinoType[]>>;
};

test(`Trino ${fixture.referenceVersion} explicit cast compatibility`, () => {
  for (const source of fixture.types) {
    for (const target of fixture.types) {
      assert.equal(canCastType(source, target), fixture.allowed[source]?.includes(target), `${source} to ${target}`);
    }
  }
});
