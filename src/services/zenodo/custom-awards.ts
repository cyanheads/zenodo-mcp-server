/**
 * @fileoverview Verify custom grants against individual Zenodo funding entries.
 * @module services/zenodo/custom-awards
 */

import { z } from '@cyanheads/mcp-ts-core';
import { type CustomAwardKey, EUROPEAN_COMMISSION_ROR } from './identifiers.js';

const CandidatePage = z.object({
  hits: z.object({
    total: z.int().nonnegative(),
    hits: z.array(
      z.object({
        id: z.string().regex(/^[0-9]+$/),
        metadata: z.object({
          funding: z.array(
            z.object({
              funder: z.object({ id: z.string().optional() }).optional(),
              award: z
                .object({ id: z.string().nullish(), number: z.string().optional() })
                .optional(),
            }),
          ),
        }),
      }),
    ),
  }),
});

/**
 * NSF depositors can include a division or program alongside a seven-digit award.
 * Match the whole value because a second number can identify a subaward.
 */
const NSF_NUMBER =
  /^(?:Grant No\. +)?#?(?:NSF[ -])?(?:AGS|AST|CAREER|CBET|CHE|CNS|DBI|DEB|DGE|DMR|DMS|DUE|EAR|ECCS|EEC|EES|IOS|LEAP[ \p{Pd}]+HI|MCB|NSF|OCE|OIA|PHY|SES)[ :,/#\p{Pd}]+([0-9]{7})$/iu;

function matchesNumber(funder: string, expected: string, number: string): boolean {
  const value = number.trim();
  if (value === expected) return true;
  if (funder === '021nxhr62') {
    return (NSF_NUMBER.exec(value) ?? /^([0-9]{7}) +CAREER$/i.exec(value))?.[1] === expected;
  }
  if (funder === EUROPEAN_COMMISSION_ROR) {
    return /^grant +([0-9]+)$/i.exec(value)?.[1] === expected;
  }
  return false;
}

/** Verified record IDs and the amount of the candidate set Zenodo served. */
export interface CustomAwards {
  checked: number;
  recordIds: string[];
  total: number;
}

/** A malformed candidate page cannot establish the absence of a matching award. */
export function verifyCustomAwards(raw: unknown, key: CustomAwardKey): CustomAwards | undefined {
  const parsed = CandidatePage.safeParse(raw);
  if (!parsed.success) return;
  const { hits, total } = parsed.data.hits;
  if (hits.length > total) return;
  const recordIds = hits
    .filter(({ metadata }) =>
      metadata.funding.some(
        ({ funder, award }) =>
          funder?.id === key.funder &&
          award?.id == null &&
          award?.number !== undefined &&
          matchesNumber(key.funder, key.number, award.number),
      ),
    )
    .map(({ id }) => id);
  return { recordIds, checked: hits.length, total };
}
