/**
 * @fileoverview Rights metadata shared by the record and file preview tools.
 * @module mcp-server/tools/record-rights
 */
import { z } from '@cyanheads/mcp-ts-core';
import { inline, quoteBlock } from './render.js';

/** A standard license or the depositor's custom terms. */
export const RightSchema = z
  .object({
    id: z.string().optional().describe('License id (custom rights may lack one).'),
    title: z.string().describe('License or rights title.'),
    url: z.string().optional().describe('License or custom rights URL, when supplied.'),
    description: z
      .string()
      .optional()
      .describe('Rights terms when supplied, in English if available.'),
  })
  .describe('One license or rights statement.');

function renderRight(right: z.infer<typeof RightSchema>): string {
  const label = `${inline(right.title)}${right.id ? ` (${inline(right.id)})` : ''}${right.url ? ` ${inline(right.url)}` : ''}`;
  return right.description ? `${label}\n${quoteBlock(right.description, 'Terms:')}` : label;
}

/** Keeps terms beside their rights statement and separates blocks with quoted terms. */
export function renderRights(rights: z.infer<typeof RightSchema>[]) {
  const hasTerms = rights.some((right) => right.description);
  return { text: rights.map(renderRight).join(hasTerms ? '\n\n' : '; '), hasTerms };
}
