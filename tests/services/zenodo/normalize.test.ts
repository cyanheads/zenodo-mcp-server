/**
 * @fileoverview Record metadata shared by detail and file preview tools.
 * @module tests/services/zenodo/normalize
 */
import { describe, expect, it } from 'vitest';
import { normalizeRecord } from '@/services/zenodo/normalize.js';

describe('depositor metadata', () => {
  it('keeps custom rights and standalone copyright as deposited', () => {
    const record = normalizeRecord({
      id: '1',
      metadata: {
        copyright: 'All rights reserved',
        rights: [
          {
            title: { en: 'Custom terms' },
            link: 'https://example.org/rights',
            description: { de: 'Nur Forschung.\nKeine Verbreitung.' },
          },
        ],
      },
    });
    expect(record.rights).toEqual([
      {
        title: 'Custom terms',
        url: 'https://example.org/rights',
        description: 'Nur Forschung.\nKeine Verbreitung.',
      },
    ]);
    expect(record.copyright).toBe('All rights reserved');
  });

  it('preserves citation order, text and optional identifiers', () => {
    const record = normalizeRecord({
      id: '2',
      metadata: {
        references: [
          { reference: 'A. First\npart 2', scheme: 'doi', identifier: '10.1234/example' },
          { reference: 'https://example.org/methods' },
        ],
      },
    });
    expect(record.references).toEqual([
      { reference: 'A. First\npart 2', scheme: 'doi', identifier: '10.1234/example' },
      { reference: 'https://example.org/methods' },
    ]);
  });
  it('keeps the standard license URL and prefers the English title', () => {
    const record = normalizeRecord({
      id: '1',
      metadata: {
        rights: [
          {
            id: 'mit',
            title: { fr: 'Licence MIT', en: 'MIT License' },
            props: { url: 'https://opensource.org/license/mit/' },
          },
        ],
      },
    });
    expect(record.rights).toEqual([
      { id: 'mit', title: 'MIT License', url: 'https://opensource.org/license/mit/' },
    ]);
  });
});
