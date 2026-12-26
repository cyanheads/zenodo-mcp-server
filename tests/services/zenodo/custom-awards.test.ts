/**
 * @fileoverview Funding-entry checks against trimmed custom grant spellings.
 * @module tests/services/zenodo/custom-awards.test
 */

import { describe, expect, it } from 'vitest';
import { verifyCustomAwards } from '@/services/zenodo/custom-awards.js';
import { customAwardKey, parseAwardRef } from '@/services/zenodo/identifiers.js';
import { hitsBody } from '../../helpers/zenodo-fixtures.js';

describe('custom awards', () => {
  it.each([
    ['021nxhr62', '1450528', 'OCE-1450528', 'OTHER-1450528'],
    ['021nxhr62', '1450528', 'OCE, 1450528', 'OCE, 1450528 and 1326927'],
    ['021nxhr62', '2152140', 'NSF DGE-2152140', 'DGE-945 2152140'],
    ['021nxhr62', '2344525', 'CBET-2344525', 'CBET/1234567/2344525'],
    ['021nxhr62', '2503332', 'CHE‐2503332', 'CHE-2503332/2317652'],
    ['021nxhr62', '2210161', 'Grant No. PHY 2210161', 'Grant No. PHY 2210161-A'],
    ['021nxhr62', '2245494', 'LEAP HI 2245494', 'LEAP HI 2245494 and 1450528'],
    ['021nxhr62', '2245494', 'LEAP-HI: 2245494', 'LEAP-HI 2245494-01'],
    ['021nxhr62', '2046454', '2046454 CAREER', '2046454 CAREER 0123456'],
    ['021nxhr62', '2046454', 'CAREER 2046454', '2046454 OTHER'],
    ['01cwqze88', '2046454', '2046454', '2046454 CAREER'],
    ['00k4n6c32', '101192462', 'grant 101192462', 'OCE-101192462'],
    ['03rjhjc18', 'NE/Y002415/1', 'NE/Y002415/1', 'NE-Y002415-1'],
    ['01cwqze88', '5R01HL061624-05', '5R01HL061624-05', '5R01HL061624-03'],
    ['01cwqze88', '1450528', '1450528', 'OCE-1450528'],
  ])('verifies %s::%s against %s', (funder, number, accepted, rejected) => {
    const rows = [accepted, rejected].map((value, i) => ({
      id: String(i + 1),
      metadata: { funding: [{ funder: { id: funder }, award: { number: value } }] },
    }));
    expect(verifyCustomAwards(hitsBody(rows), { funder, number })).toEqual({
      checked: 2,
      recordIds: ['1'],
      total: 2,
    });
  });

  it.each([5000, 20000, 80000])('rejects interrupted numbers after %i separators', (length) => {
    const number = `OCE${'-'.repeat(length)}\n1450528`;
    expect(customAwardKey(parseAwardRef(`021nxhr62::${number}`))).toBeUndefined();
    const entry = { funder: { id: '021nxhr62' }, award: { number } };
    const page = hitsBody([{ id: '1', metadata: { funding: [entry] } }]);
    expect(verifyCustomAwards(page, { funder: '021nxhr62', number: '1450528' })?.recordIds).toEqual(
      [],
    );
  });

  it('rejects a nonnumeric record ID before query composition', () => {
    const page = hitsBody([{ id: '1" OR *', metadata: { funding: [] } }]);
    expect(verifyCustomAwards(page, { funder: '021nxhr62', number: '1450528' })).toBeUndefined();
  });
});
