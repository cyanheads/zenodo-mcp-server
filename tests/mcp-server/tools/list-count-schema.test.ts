/**
 * @fileoverview Strict-mode schema checks for fixed and conditional list caps.
 * @module tests/mcp-server/tools/list-count-schema.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { afterAll, expect, it, vi } from 'vitest';
import { listFiles } from '@/mcp-server/tools/definitions/list-files.tool.js';
import { listVersions } from '@/mcp-server/tools/definitions/list-versions.tool.js';
import { lookupVocabulary } from '@/mcp-server/tools/definitions/lookup-vocabulary.tool.js';
import { searchRecords } from '@/mcp-server/tools/definitions/search-records.tool.js';

vi.hoisted(() => {
  vi.stubEnv('ZENODO_CLAMP_LIMITS', 'false');
});
afterAll(() => {
  vi.unstubAllEnvs();
});

it('advertises and enforces the strict cap selected for each list', () => {
  const id = '7614815';
  expect(z.toJSONSchema(searchRecords.input)).toHaveProperty('properties.size.maximum', 25);
  expect(searchRecords.input.safeParse({ size: 25 }).success).toBe(true);
  expect(searchRecords.input.safeParse({ size: 26 }).success).toBe(false);
  expect(z.toJSONSchema(listVersions.input)).toHaveProperty('properties.size.maximum', 25);
  expect(listVersions.input.safeParse({ id, size: 25 }).success).toBe(true);
  expect(listVersions.input.safeParse({ id, size: 26 }).success).toBe(false);

  const filesSchema = z.toJSONSchema(listFiles.input);
  expect(filesSchema).toHaveProperty('properties.limit.maximum', 4_000);
  expect(filesSchema.anyOf).toEqual([
    { properties: { archive_key: { type: 'string', pattern: '^\\s*$' } } },
    { properties: { limit: { maximum: 1_000 } } },
  ]);
  expect(listFiles.input.safeParse({ id, archive_key: '  ', limit: 4_000 }).success).toBe(true);
  expect(listFiles.input.safeParse({ id, limit: 4_001 }).success).toBe(false);
  const archive = { id, archive_key: ' monthly_shapes_0_20.zip ' };
  expect(listFiles.input.safeParse({ ...archive, limit: 1_000 }).success).toBe(true);
  expect(listFiles.input.safeParse({ ...archive, limit: 1_001 }).success).toBe(false);

  const vocabularySchema = z.toJSONSchema(lookupVocabulary.input);
  expect(vocabularySchema).toHaveProperty('properties.size.maximum', 2_000);
  expect(vocabularySchema.anyOf).toEqual([
    { properties: { vocabulary: { not: { const: 'resource_types' } } } },
    { properties: { size: { maximum: 43 } } },
  ]);
  expect(lookupVocabulary.input.safeParse({ vocabulary: 'licenses', size: 2_000 }).success).toBe(
    true,
  );
  expect(lookupVocabulary.input.safeParse({ vocabulary: 'licenses', size: 2_001 }).success).toBe(
    false,
  );
  expect(lookupVocabulary.input.safeParse({ vocabulary: 'Resource Type', size: 43 }).success).toBe(
    true,
  );
  expect(lookupVocabulary.input.safeParse({ vocabulary: 'Resource Type', size: 44 }).success).toBe(
    false,
  );
});
