/**
 * @fileoverview Tests for zenodo_list_files through the real service and a strict
 * fetch fake: local paging over the record GET's complete manifest, key_contains,
 * ZIP member listings (small and cut at Zenodo's 1,000-node cap), restricted,
 * embargoed, and metadata-only records, every declared error with its recovery
 * hint, the production `output.extend(enrichment)` parse via runToolContract, and
 * format() rendering.
 * @module tests/mcp-server/tools/definitions/list-files.tool.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  type FetchMockHarness,
  getEnrichment,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listFiles } from '@/mcp-server/tools/definitions/list-files.tool.js';
import type { RawRecord } from '@/services/zenodo/types.js';
import { disposeZenodoService, initZenodoService } from '@/services/zenodo/zenodo-service.js';
import {
  containerBody,
  contractFailure,
  fixture,
  hangUntilAborted,
  jsonResponse,
  onPath,
  RDM,
  rateHeaders,
  recordFixture,
  textResponse,
  withEntries,
  withFiles,
} from '../../../helpers/zenodo-fixtures.js';

const NOW = new Date('2026-09-23T12:00:00Z');
const SKLEARN_ZIP = 'scikit-learn/scikit-learn-1.9.1.zip';

const recovery = (reason: string) =>
  listFiles.errors?.find((e) => e.reason === reason)?.recovery as string;

/** Record 22917909 — nine files: CSVs, a JSON data package, a PDF, and a small ZIP. */
const csvRecord = () => fixture<RawRecord>('record-22917909-csv.json');

/**
 * Record 7614815 trimmed to two of its 654 files; `monthly_shapes_0_20.zip` is the
 * ZIP whose live `/container` listing is `container-7614815-monthly_shapes_0_20.json`.
 */
const shapesRecord = (): RawRecord => ({
  ...withEntries(recordFixture(), [
    {
      key: 'monthly_shapes_0_20.zip',
      size: 75_596,
      mimetype: 'application/zip',
      checksum: 'md5:0123456789abcdef0123456789abcdef',
    },
    { key: 'monthly_shapes_0_-30.zip', size: 192, mimetype: 'application/zip' },
  ]),
  id: '7614815',
});

let fm: FetchMockHarness;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  fm = createFetchMock();
  fm.install();
  initZenodoService({ mcpServerVersion: '0.1.0' } as AppConfig);
});

afterEach(() => {
  disposeZenodoService();
  fm.restore();
  vi.useRealTimers();
  expect(fm.calls.filter(({ route }) => !route)).toEqual([]);
});

const paths = () => fm.calls.map((c) => new URL(c.request.url).pathname);

function serveRecord(recid: string, body: unknown | (() => unknown), status = 200) {
  fm.route({
    match: onPath(`/records/${recid}`, RDM),
    respond: () =>
      jsonResponse(typeof body === 'function' ? (body as () => unknown)() : body, { status }),
  });
}

function serveContainer(path: string, body: unknown, status = 200) {
  fm.route({
    match: onPath(`${path}/container`, 'application/json'),
    respond: () => jsonResponse(body, { status }),
  });
}

async function call(input: Record<string, unknown>) {
  const ctx = createMockContext({ errors: listFiles.errors });
  const result = await listFiles.handler(listFiles.input.parse(input), ctx);
  return { result, ctx, enrichment: getEnrichment(ctx) };
}

/** Fails through runToolContract, which fills the declared recovery hint as production does. */
const failure = (input: Record<string, unknown>, advanceMs = 0) =>
  contractFailure(listFiles, input, advanceMs);

function expectReason(err: McpError, reason: string, code: JsonRpcErrorCode) {
  expect(err.code).toBe(code);
  expect(err.data).toMatchObject({ reason, recovery: { hint: recovery(reason) } });
}

function textOf(result: Awaited<ReturnType<typeof call>>['result']): string {
  const block = listFiles.format?.(result)[0] as { text: string } | undefined;
  return block?.text ?? '';
}

describe('zenodo_list_files — manifest', () => {
  it('lists the manifest from the record GET with previewable and listable flags', async () => {
    serveRecord('22917909', csvRecord);
    const { result, enrichment } = await call({ id: '22917909' });
    expect(paths()).toEqual(['/api/records/22917909']);
    expect(result).toMatchObject({
      recid: '22917909',
      kind: 'manifest',
      access_status: 'open',
      files_access: 'public',
      files_enabled: true,
      offset: 0,
      limit: 50,
      matched: 9,
      has_more: false,
      file_count: 9,
      total_bytes: 56_245_731,
    });
    expect(result).not.toHaveProperty('next_offset');
    expect(result).not.toHaveProperty('archive');
    expect(result).not.toHaveProperty('members');
    expect(result.entries?.[0]).toEqual({
      key: 'Intensivregister_Deutschland_Versorgungsstufen.csv',
      size: 363_541,
      mimetype: 'text/csv',
      md5: '4a04f43476b2002ae0b51e09e9380bc1',
      download_url:
        'https://zenodo.org/api/records/22917909/files/Intensivregister_Deutschland_Versorgungsstufen.csv/content',
      previewable: true,
      listable: false,
    });
    const flags = Object.fromEntries(
      (result.entries ?? []).map((e) => [e.key, [e.previewable, e.listable]]),
    );
    expect(flags['datapackage.json']).toEqual([true, false]);
    expect(flags['Metadaten.zip']).toEqual([false, true]);
    expect(
      flags[
        '[Dokumentation]_Intensivkapazitaeten_und_COVID-19-Intensivbettenbelegung_in_Deutschland.pdf'
      ],
    ).toEqual([false, false]);
    expect(result.entries?.find((e) => e.key.endsWith('.pdf'))?.download_url).toBe(
      'https://zenodo.org/api/records/22917909/files/%5BDokumentation%5D_Intensivkapazitaeten_und_COVID-19-Intensivbettenbelegung_in_Deutschland.pdf/content',
    );
    expect(result).toEqual(expect.schemaMatching(listFiles.output));
    expect(enrichment).toEqual({ truncated: false, shown: 9, cap: 50, totalCount: 9 });
  });

  it('pages a large manifest locally from one record GET', async () => {
    serveRecord('22705923', () => withFiles(recordFixture(), 120));
    const first = await call({ id: '22705923' });
    expect(first.result).toMatchObject({
      matched: 120,
      has_more: true,
      next_offset: 50,
      file_count: 120,
    });
    expect(first.result.entries).toHaveLength(50);
    expect(first.result.entries?.[0]?.key).toBe('data/part-001.csv');
    expect(first.enrichment).toEqual({
      truncated: true,
      shown: 50,
      cap: 50,
      totalCount: 120,
      notice: 'Showing 50 of 120; call again with offset 50.',
    });

    const last = await call({ id: '22705923', offset: 100, limit: 50 });
    expect(last.result).toMatchObject({ matched: 120, has_more: false, offset: 100 });
    expect(last.result.entries?.map((e) => e.key)).toEqual(
      Array.from({ length: 20 }, (_, i) => `data/part-${String(101 + i).padStart(3, '0')}.csv`),
    );
    expect(last.enrichment).toEqual({ truncated: false, shown: 20, cap: 50, totalCount: 120 });
    expect(fm.calls).toHaveLength(1);
  });

  it('filters by a case-insensitive key substring before paging', async () => {
    serveRecord('22917909', csvRecord);
    const { result, enrichment } = await call({ id: '22917909', key_contains: 'KAPAZITAETEN' });
    expect(result.key_contains).toBe('KAPAZITAETEN');
    expect(result.matched).toBe(4);
    expect(result.entries?.map((e) => e.key)).toEqual([
      'Intensivregister_Bundeslaender_Kapazitaeten.csv',
      'Intensivregister_Deutschland_Kapazitaeten.csv',
      'Intensivregister_Landkreise_Kapazitaeten.csv',
      '[Dokumentation]_Intensivkapazitaeten_und_COVID-19-Intensivbettenbelegung_in_Deutschland.pdf',
    ]);
    expect(result.file_count).toBe(9);
    expect(enrichment).toEqual({ truncated: false, shown: 4, cap: 50, totalCount: 4 });
  });

  it('pages the filtered set, not the whole manifest', async () => {
    serveRecord('22917909', csvRecord);
    const { result, enrichment } = await call({
      id: '22917909',
      key_contains: '.csv',
      offset: 5,
      limit: 5,
    });
    expect(result).toMatchObject({ matched: 6, has_more: false });
    expect(result.entries?.map((e) => e.key)).toEqual([
      'Intensivregister_Landkreise_Kapazitaeten.csv',
    ]);
    expect(enrichment).toMatchObject({ shown: 1, totalCount: 6, truncated: false });
  });

  it('guides the caller when key_contains matches nothing', async () => {
    serveRecord('22917909', csvRecord);
    const { result, enrichment } = await call({ id: '22917909', key_contains: 'README' });
    expect(result).toMatchObject({ matched: 0, has_more: false, entries: [] });
    expect(enrichment).toEqual({
      truncated: false,
      shown: 0,
      cap: 50,
      totalCount: 0,
      notice: 'No files contain "README"; call zenodo_list_files again without key_contains.',
    });
  });

  it('reports an offset past the last file', async () => {
    serveRecord('22705923', () => withFiles(recordFixture(), 120));
    const { result, enrichment } = await call({ id: '22705923', offset: 200 });
    expect(result).toMatchObject({ matched: 120, has_more: false, entries: [] });
    expect(enrichment.notice).toBe(
      'Offset 200 is past the last of 120 files; call again with a lower offset.',
    );
  });

  it('prints the matched total with thousands separators and offsets as call arguments', async () => {
    serveRecord('22705923', () => withFiles(recordFixture(), 4_018));
    const page = await runToolContract(listFiles, { id: '22705923', offset: 1_000 });
    const notice = 'Showing 50 of 4,018; call again with offset 1050.';
    expect(page.structuredContent).toMatchObject({ matched: 4_018, next_offset: 1_050, notice });
    const text = page.content.map((b) => (b as { text: string }).text).join('\n');
    expect(text).toContain('**Matched:** 4018 | **Offset:** 1000 | **Limit:** 50');
    expect(text).toContain(notice);

    const past = await call({ id: '22705923', offset: 5_000 });
    expect(past.enrichment.notice).toBe(
      'Offset 5000 is past the last of 4,018 files; call again with a lower offset.',
    );
  });

  it('lists the latest version’s files for a concept id', async () => {
    serveRecord('591564', recordFixture);
    const { result } = await call({ id: '10.5281/zenodo.591564' });
    expect(result.recid).toBe('22705923');
    expect(result.entries?.map((e) => e.key)).toEqual([SKLEARN_ZIP]);
    expect(result.entries?.[0]).toMatchObject({ previewable: false, listable: true });
  });

  it('lists the files of a record found by an external DOI', async () => {
    fm.route({
      match: onPath('/records'),
      respond: () =>
        jsonResponse(fixture('search-doi-10.3897-ap.e134190.json'), { bucket: 'search' }),
    });
    const { result } = await call({ id: 'https://doi.org/10.3897/ap.e134190' });
    expect(paths()).toEqual(['/api/records']);
    expect(result.recid).toBe('15308258');
    expect(result.entries?.map((e) => [e.key, e.previewable])).toEqual([
      ['AP_article_134190.pdf', false],
      ['AP_article_134190.xml', true],
    ]);
  });

  it('flags extensionless octet-stream files as read-and-checked, with the zenodo_read_file predicate', async () => {
    serveRecord('22705923', () =>
      withEntries(recordFixture(), [
        { key: 'LICENSE', size: 35_149, mimetype: 'application/octet-stream' },
        { key: 'src/Makefile', size: 900 },
        { key: 'model.bin', size: 900, mimetype: 'application/octet-stream' },
        { key: 'COPYING', size: 900, mimetype: 'image/png' },
      ]),
    );
    const { result } = await call({ id: '22705923' });
    expect(result.entries?.map((e) => [e.key, e.previewable])).toEqual([
      ['LICENSE', true],
      ['src/Makefile', true],
      ['model.bin', false],
      ['COPYING', false],
    ]);
  });
});

describe('zenodo_list_files — manifest and archive caps', () => {
  /** A 450-file manifest: data/part-001.csv … data/part-450.csv. */
  const bigRecord = () => withFiles(recordFixture(), 450);
  const partKeys = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => `data/part-${String(from + i).padStart(3, '0')}.csv`);
  const SKLEARN_CONTAINER = '/records/22705923/files/scikit-learn/scikit-learn-1.9.1.zip';
  const LISTING_CUT =
    'Zenodo lists at most 1,000 entries of an archive, so some members are missing from this listing; download the archive from archive.download_url for the complete list.';

  it('serves an exact-cap manifest page with no cap note', async () => {
    serveRecord('22705923', () => withFiles(recordFixture(), 4_050));
    const { result, enrichment } = await call({ id: '22705923', limit: 4_000 });
    expect(result).toMatchObject({
      offset: 0,
      limit: 4_000,
      matched: 4_050,
      has_more: true,
      next_offset: 4_000,
    });
    expect(result.entries?.map((e) => e.key)).toEqual(partKeys(1, 4_000));
    expect(enrichment).toEqual({
      truncated: true,
      shown: 4_000,
      cap: 4_000,
      totalCount: 4_050,
      notice: 'Showing 4000 of 4,050; call again with offset 4000.',
    });
  });

  it('returns every file of a small manifest and discloses an applied cap', async () => {
    serveRecord('22917909', csvRecord);
    const { result, enrichment } = await call({ id: '22917909', limit: 4_001 });
    expect(result).toMatchObject({ offset: 0, limit: 4_000, matched: 9, has_more: false });
    expect(result.entries).toHaveLength(9);
    expect(result).not.toHaveProperty('next_offset');
    expect(enrichment).toEqual({
      truncated: false,
      shown: 9,
      cap: 4_000,
      totalCount: 9,
      notice: 'limit 4001 is capped at 4000 per call.',
    });
  });

  it('walks a large manifest at the cap without skipping or repeating entries', async () => {
    serveRecord('22705923', () => withFiles(recordFixture(), 8_050));
    const limit = 10_001;
    const note = 'limit 10001 is capped at 4000 per call';

    const first = await call({ id: '22705923', limit });
    expect(first.result).toMatchObject({
      offset: 0,
      limit: 4_000,
      matched: 8_050,
      has_more: true,
      next_offset: 4_000,
    });
    expect(first.enrichment).toEqual({
      truncated: true,
      shown: 4_000,
      cap: 4_000,
      totalCount: 8_050,
      notice: `Showing 4000 of 8,050 (${note}); call again with offset 4000.`,
    });

    const second = await call({ id: '22705923', limit, offset: first.result.next_offset });
    expect(second.result).toMatchObject({
      offset: 4_000,
      limit: 4_000,
      has_more: true,
      next_offset: 8_000,
    });
    expect(second.enrichment.notice).toBe(
      `Showing 4000 of 8,050 (${note}); call again with offset 8000.`,
    );

    const last = await call({ id: '22705923', limit, offset: second.result.next_offset });
    expect(last.result).toMatchObject({
      offset: 8_000,
      limit: 4_000,
      matched: 8_050,
      has_more: false,
    });
    expect(last.result).not.toHaveProperty('next_offset');
    expect(last.enrichment).toEqual({
      truncated: false,
      shown: 50,
      cap: 4_000,
      totalCount: 8_050,
      notice: `${note}.`,
    });

    const keys = [first, second, last].flatMap((p) => (p.result.entries ?? []).map((e) => e.key));
    expect(keys).toEqual(partKeys(1, 8_050));
    expect(fm.calls).toHaveLength(1);
  });

  it('pages a key_contains match set from a nonzero offset', async () => {
    serveRecord('22705923', bigRecord);
    const { result, enrichment } = await call({
      id: '22705923',
      key_contains: 'PART-',
      offset: 100,
      limit: 200,
    });
    expect(result).toMatchObject({
      key_contains: 'PART-',
      offset: 100,
      limit: 200,
      matched: 450,
      has_more: true,
      next_offset: 300,
    });
    expect(result.entries?.map((e) => e.key)).toEqual(partKeys(101, 200));
    expect(enrichment.notice).toBe('Showing 200 of 450; call again with offset 300.');
  });

  it('reports an offset past the end along with an applied cap', async () => {
    serveRecord('22705923', bigRecord);
    const { result, enrichment } = await call({ id: '22705923', offset: 450, limit: 4_001 });
    expect(result).toMatchObject({ offset: 450, limit: 4_000, matched: 450, has_more: false });
    expect(result.entries).toEqual([]);
    expect(enrichment).toEqual({
      truncated: false,
      shown: 0,
      cap: 4_000,
      totalCount: 450,
      notice:
        'Offset 450 is past the last of 450 files; call again with a lower offset. limit 4001 is capped at 4000 per call.',
    });
  });

  it('walks a cut archive listing through every member in requested pages of 200', async () => {
    serveRecord('22705923', recordFixture);
    serveContainer(SKLEARN_CONTAINER, containerBody(857, 143));
    const pages: Awaited<ReturnType<typeof call>>[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined && pages.length < 10) {
      const page = await call({ id: '22705923', archive_key: SKLEARN_ZIP, limit: 200, offset });
      pages.push(page);
      offset = page.result.next_offset;
    }
    expect(
      pages.map((p) => [p.result.offset, p.result.members?.length, p.result.has_more]),
    ).toEqual([
      [0, 200, true],
      [200, 200, true],
      [400, 200, true],
      [600, 200, true],
      [800, 57, false],
    ]);
    expect(pages.every((p) => p.result.limit === 200 && p.enrichment.cap === 200)).toBe(true);
    expect(pages[0]?.enrichment.notice).toBe(
      `${LISTING_CUT} Showing 200 of 857; call again with offset 200.`,
    );
    expect(pages[4]?.enrichment).toEqual({
      truncated: false,
      shown: 57,
      cap: 200,
      totalCount: 857,
      notice: LISTING_CUT,
    });
    const memberPaths = pages.flatMap((p) => (p.result.members ?? []).map((m) => m.path));
    expect(memberPaths).toEqual(
      Array.from(
        { length: 857 },
        (_, i) => `scikit-learn-1.9.1/sklearn/module_${String(i).padStart(3, '0')}.py`,
      ),
    );
    expect(paths().filter((p) => p.endsWith('/container'))).toHaveLength(1);

    const combined = await runToolContract(listFiles, {
      id: '22705923',
      archive_key: SKLEARN_ZIP,
      limit: 1_001,
    });
    const notice = `${LISTING_CUT} limit 1001 is capped at 1000 per call.`;
    expect(combined.structuredContent).toMatchObject({
      limit: 1_000,
      cap: 1_000,
      has_more: false,
      shown: 857,
      notice,
    });
    expect(combined.structuredContent).toHaveProperty('members.length', 857);
    expect(
      combined.content.some((item) => item.type === 'text' && item.text.includes(notice)),
    ).toBe(true);
    expect(paths().filter((p) => p.endsWith('/container'))).toHaveLength(1);
  });
});

describe('zenodo_list_files — restricted, embargoed, and metadata-only records', () => {
  it('restricted files return the access status and no entries', async () => {
    serveRecord('22931068', () => fixture('record-22931068-restricted.json'));
    const { result, enrichment } = await call({ id: '22931068' });
    expect(result).toEqual({
      recid: '22931068',
      kind: 'manifest',
      access_status: 'restricted',
      files_access: 'restricted',
      files_enabled: true,
      offset: 0,
      limit: 50,
      matched: 0,
      has_more: false,
      entries: [],
    });
    expect(enrichment).toEqual({
      truncated: false,
      shown: 0,
      cap: 50,
      totalCount: 0,
      notice:
        'Files are restricted; only metadata is available. zenodo_get_record shows the access details.',
    });
  });

  it('embargoed files carry the embargo end date', async () => {
    serveRecord('22837418', () => fixture('record-22837418-embargoed.json'));
    const { result, enrichment } = await call({ id: '22837418' });
    expect(result).toMatchObject({
      access_status: 'embargoed',
      embargo_until: '2035-08-31',
      matched: 0,
      entries: [],
    });
    expect(enrichment.notice).toBe(
      'Files are embargoed until 2035-08-31; only metadata is available. zenodo_get_record shows the access details.',
    );
  });

  it('restricted files with archive_key return the archive kind with no archive object and no listing call', async () => {
    serveRecord('22931068', () => fixture('record-22931068-restricted.json'));
    const { result } = await call({ id: '22931068', archive_key: 'anything.zip' });
    expect(result).toEqual({
      recid: '22931068',
      kind: 'archive',
      access_status: 'restricted',
      files_access: 'restricted',
      files_enabled: true,
      offset: 0,
      limit: 50,
      matched: 0,
      has_more: false,
      members: [],
    });
    expect(paths()).toEqual(['/api/records/22931068']);
  });

  it('a metadata-only record has no files', async () => {
    serveRecord('7126368', () => fixture('record-7126368-metadata-only.json'));
    const { result, enrichment } = await call({ id: '7126368' });
    expect(result).toMatchObject({
      access_status: 'metadata-only',
      files_enabled: false,
      matched: 0,
      has_more: false,
      file_count: 0,
      total_bytes: 0,
      entries: [],
    });
    expect(enrichment).toEqual({
      truncated: false,
      shown: 0,
      cap: 50,
      totalCount: 0,
      notice: 'This record has no files (metadata-only deposit).',
    });
  });

  it('file_not_found for archive_key on a metadata-only record', async () => {
    serveRecord('7126368', () => fixture('record-7126368-metadata-only.json'));
    const err = await failure({ id: '7126368', archive_key: 'data.zip' });
    expectReason(err, 'file_not_found', JsonRpcErrorCode.NotFound);
    expect(err.message).toBe('Record 7126368 is a metadata-only deposit with no files.');
  });
});

describe('zenodo_list_files — archive members', () => {
  it('lists a small ZIP’s members from /container', async () => {
    serveRecord('7614815', shapesRecord);
    serveContainer(
      '/records/7614815/files/monthly_shapes_0_20.zip',
      fixture('container-7614815-monthly_shapes_0_20.json'),
    );
    const { result, enrichment } = await call({
      id: '7614815',
      archive_key: 'monthly_shapes_0_20.zip',
    });
    expect(paths()).toEqual([
      '/api/records/7614815',
      '/api/records/7614815/files/monthly_shapes_0_20.zip/container',
    ]);
    expect(result).toMatchObject({
      recid: '7614815',
      kind: 'archive',
      matched: 7,
      has_more: false,
      archive: {
        key: 'monthly_shapes_0_20.zip',
        size: 75_596,
        download_url:
          'https://zenodo.org/api/records/7614815/files/monthly_shapes_0_20.zip/content',
        listed_members: 7,
        upstream_truncated: false,
        directory_count: 1,
      },
    });
    expect(result).not.toHaveProperty('entries');
    expect(result).not.toHaveProperty('file_count');
    expect(result.members?.[0]).toEqual({
      path: 'monthly_shapes_0_20/ID_378092.tif',
      size: 18_808,
      compressed_size: 6_796,
      mimetype: 'image/tiff',
      previewable: false,
    });
    expect(result).toEqual(expect.schemaMatching(listFiles.output));
    expect(enrichment).toEqual({ truncated: false, shown: 7, cap: 50, totalCount: 7 });
  });

  it('flags a listing cut at 1,000 nodes and pages its members', async () => {
    serveRecord('22705923', recordFixture);
    serveContainer(
      '/records/22705923/files/scikit-learn/scikit-learn-1.9.1.zip',
      containerBody(857, 143),
    );
    const { result, enrichment } = await call({ id: '22705923', archive_key: SKLEARN_ZIP });
    expect(result).toMatchObject({
      kind: 'archive',
      matched: 857,
      has_more: true,
      next_offset: 50,
      archive: {
        key: SKLEARN_ZIP,
        size: 8_684_206,
        download_url:
          'https://zenodo.org/api/records/22705923/files/scikit-learn/scikit-learn-1.9.1.zip/content',
        listed_members: 857,
        upstream_truncated: true,
        directory_count: 143,
      },
    });
    expect(result.members).toHaveLength(50);
    expect(result.members?.[0]).toMatchObject({
      path: 'scikit-learn-1.9.1/sklearn/module_000.py',
      previewable: true,
    });
    expect(enrichment).toEqual({
      truncated: true,
      shown: 50,
      cap: 50,
      totalCount: 857,
      notice:
        'Zenodo lists at most 1,000 entries of an archive, so some members are missing from this listing; download the archive from archive.download_url for the complete list. Showing 50 of 857; call again with offset 50.',
    });
    expect(textOf(result)).toContain(
      'upstream truncated: true — https://zenodo.org/api/records/22705923/files/scikit-learn/scikit-learn-1.9.1.zip/content',
    );
  });

  it('routes a filter miss in a truncated listing to a direct member read', async () => {
    serveRecord('22705923', recordFixture);
    serveContainer(
      '/records/22705923/files/scikit-learn/scikit-learn-1.9.1.zip',
      containerBody(857, 143),
    );
    const { result, enrichment } = await call({
      id: '22705923',
      archive_key: SKLEARN_ZIP,
      key_contains: 'sklearn/utils/',
    });
    expect(result).toMatchObject({
      matched: 0,
      members: [],
      archive: { upstream_truncated: true },
    });
    expect(enrichment.notice).toBe(
      `Zenodo lists at most 1,000 entries of an archive, so some members are missing from this listing; download the archive from archive.download_url for the complete list. No listed members contain "sklearn/utils/", but the member may lie past the listing cap: if you know its full path, read it directly with zenodo_read_file (key ${SKLEARN_ZIP}, archive_member set to that path).`,
    );
    expect(enrichment.notice).not.toContain('without key_contains');
  });

  it('notes the 1,000-node cut on the last page too', async () => {
    serveRecord('22705923', recordFixture);
    serveContainer(
      '/records/22705923/files/scikit-learn/scikit-learn-1.9.1.zip',
      containerBody(857, 143),
    );
    const { result, enrichment } = await call({
      id: '22705923',
      archive_key: SKLEARN_ZIP,
      offset: 850,
    });
    expect(result).toMatchObject({ has_more: false, matched: 857 });
    expect(result.members).toHaveLength(7);
    expect(enrichment).toMatchObject({
      truncated: false,
      notice:
        'Zenodo lists at most 1,000 entries of an archive, so some members are missing from this listing; download the archive from archive.download_url for the complete list.',
    });
  });

  it('filters members by key_contains and reports a member-level miss', async () => {
    serveRecord('7614815', shapesRecord);
    serveContainer(
      '/records/7614815/files/monthly_shapes_0_20.zip',
      fixture('container-7614815-monthly_shapes_0_20.json'),
    );
    const hit = await call({
      id: '7614815',
      archive_key: 'monthly_shapes_0_20.zip',
      key_contains: 'id_37809',
    });
    expect(hit.result.members?.map((m) => m.path).sort()).toEqual([
      'monthly_shapes_0_20/ID_378090.tif',
      'monthly_shapes_0_20/ID_378091.tif',
      'monthly_shapes_0_20/ID_378092.tif',
      'monthly_shapes_0_20/ID_378093.tif',
      'monthly_shapes_0_20/ID_378094.tif',
    ]);
    expect(hit.result.archive?.listed_members).toBe(7);

    const miss = await call({
      id: '7614815',
      archive_key: 'monthly_shapes_0_20.zip',
      key_contains: 'README',
    });
    expect(miss.result).toMatchObject({ matched: 0, members: [] });
    expect(miss.enrichment.notice).toBe(
      'No members contain "README"; call zenodo_list_files again without key_contains.',
    );
    expect(fm.calls).toHaveLength(2);
  });

  it('lists a file typed application/zip even without a .zip extension', async () => {
    serveRecord('22705923', () =>
      withEntries(recordFixture(), [{ key: 'bundle.dat', size: 500, mimetype: 'application/zip' }]),
    );
    serveContainer('/records/22705923/files/bundle.dat', containerBody(2, 1, 'bundle'));
    const { result } = await call({ id: '22705923', archive_key: 'bundle.dat' });
    expect(result.archive).toMatchObject({ key: 'bundle.dat', listed_members: 2 });
  });

  it.each([['Intensivregister_Deutschland_Altersgruppen.csv'], ['datapackage.json']])(
    'not_an_archive for %s, without a listing call',
    async (archiveKey) => {
      serveRecord('22917909', csvRecord);
      const err = await failure({ id: '22917909', archive_key: archiveKey });
      expectReason(err, 'not_an_archive', JsonRpcErrorCode.ValidationError);
      expect(paths()).toEqual(['/api/records/22917909']);
    },
  );

  it('not_an_archive for a .tar.gz, whose /container would answer 500', async () => {
    serveRecord('3734890', () => ({
      ...withEntries(recordFixture(), [
        { key: 'hxtorch.tar.gz', size: 1_000, mimetype: 'application/gzip' },
      ]),
      id: '3734890',
    }));
    const err = await failure({ id: '3734890', archive_key: 'hxtorch.tar.gz' });
    expectReason(err, 'not_an_archive', JsonRpcErrorCode.ValidationError);
    expect(err.message).toBe(
      '"hxtorch.tar.gz" is not a .zip file (application/gzip); only ZIP archives can be listed.',
    );
    expect(fm.calls).toHaveLength(1);
  });

  it('file_not_found when archive_key is not a key in the record', async () => {
    serveRecord('22705923', recordFixture);
    const err = await failure({ id: '22705923', archive_key: 'scikit-learn-1.9.1.zip' });
    expectReason(err, 'file_not_found', JsonRpcErrorCode.NotFound);
    expect(err.message).toBe('Record 22705923 has no file with key "scikit-learn-1.9.1.zip".');
    expect(fm.calls).toHaveLength(1);
  });

  it('file_not_found when Zenodo has no member listing for the ZIP (/container 404)', async () => {
    serveRecord('22705923', recordFixture);
    serveContainer('/records/22705923/files/scikit-learn/scikit-learn-1.9.1.zip', {}, 404);
    const err = await failure({ id: '22705923', archive_key: SKLEARN_ZIP });
    expectReason(err, 'file_not_found', JsonRpcErrorCode.NotFound);
  });

  it('archive_unavailable when /container answers 500 for a ZIP Zenodo cannot open (22917909 Metadaten.zip)', async () => {
    serveRecord('22917909', csvRecord);
    serveContainer('/records/22917909/files/Metadaten.zip', { status: 500 }, 500);
    const err = await failure({ id: '22917909', archive_key: 'Metadaten.zip' }, 5_000);
    expectReason(err, 'archive_unavailable', JsonRpcErrorCode.ServiceUnavailable);
    expect(err.message).toContain(
      'download it from https://zenodo.org/api/records/22917909/files/Metadaten.zip/content',
    );
    expect(paths().filter((p) => p.endsWith('/container'))).toHaveLength(2);
  });

  it('archive_unavailable, not retried, when /container never answers', async () => {
    serveRecord('22917909', csvRecord);
    fm.route({
      match: onPath('/records/22917909/files/Metadaten.zip/container', 'application/json'),
      respond: hangUntilAborted,
    });
    const err = await failure({ id: '22917909', archive_key: 'Metadaten.zip' }, 60_000);
    expectReason(err, 'archive_unavailable', JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data?.retryable).toBe(false);
    expect(paths().filter((p) => p.endsWith('/container'))).toHaveLength(1);
  });
});

describe('zenodo_list_files — record errors', () => {
  it.each([
    'https://zenodo.org/badge/latestdoi/12345678',
    'https://sandbox.zenodo.org/records/1',
    'README.md',
  ])('invalid_identifier for %j, before any upstream call', async (id) => {
    const err = await failure({ id });
    expectReason(err, 'invalid_identifier', JsonRpcErrorCode.ValidationError);
    expect(fm.calls).toHaveLength(0);
  });

  it('record_deleted on a 410', async () => {
    serveRecord('22705918', fixture('tombstone-22705918.json'), 410);
    const err = await failure({ id: '22705918' });
    expectReason(err, 'record_deleted', JsonRpcErrorCode.NotFound);
    expect(err.message).toBe(
      'Record 22705918 was deleted from Zenodo; only its tombstone remains.',
    );
  });

  it.each([
    [404, 'No Zenodo record has id 999999999999.'],
    [
      403,
      'Record 999999999999 exists but its metadata is restricted and cannot be read anonymously.',
    ],
  ])('record_not_found on a %i', async (status, message) => {
    serveRecord('999999999999', { status }, status);
    const err = await failure({ id: '999999999999' });
    expectReason(err, 'record_not_found', JsonRpcErrorCode.NotFound);
    expect(err.message).toBe(message);
  });

  it('record_not_found for an external DOI not registered on Zenodo', async () => {
    fm.route({
      match: onPath('/records'),
      respond: () => jsonResponse({ hits: { hits: [], total: 0 } }, { bucket: 'search' }),
    });
    const err = await failure({ id: '10.1038/nature12373' });
    expectReason(err, 'record_not_found', JsonRpcErrorCode.NotFound);
    expect(err.message).toBe('DOI 10.1038/nature12373 is not registered to a Zenodo record.');
  });

  it('record_unavailable after a record 500 and its one retry', async () => {
    serveRecord('1004', { status: 500 }, 500);
    const err = await failure({ id: '1004' }, 5_000);
    expectReason(err, 'record_unavailable', JsonRpcErrorCode.ServiceUnavailable);
    expect(fm.calls).toHaveLength(2);
  });

  it('rate_limited on a 429, naming zenodo_list_files in the recovery hint', async () => {
    fm.route({
      match: onPath('/records/22705923', RDM),
      respond: () => textResponse('{}', 429, rateHeaders('general', 0, 60)),
    });
    const err = await failure({ id: '22705923' });
    expectReason(err, 'rate_limited', JsonRpcErrorCode.RateLimited);
    expect(err.data).toMatchObject({ retryAfter: 60 });
    expect(recovery('rate_limited')).toContain('zenodo_list_files');
  });
});

describe('zenodo_list_files — runToolContract (production output + enrichment parse)', () => {
  it('exposes archive download recovery when a ZIP listing answers 403', async () => {
    serveRecord('22917909', csvRecord);
    const archive = '/records/22917909/files/Metadaten.zip';
    fm.route({
      match: onPath(`${archive}/container`, 'application/json'),
      respond: () => textResponse('<html>Forbidden</html>', 403),
    });
    const result = await runToolContract(listFiles, {
      id: '22917909',
      archive_key: 'Metadaten.zip',
    });
    const url = `https://zenodo.org/api${archive}/content`;

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: expect.stringContaining(url),
        data: {
          status: 403,
          reason: 'archive_unavailable',
          recovery: { hint: recovery('archive_unavailable') },
        },
      },
    });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining(url) });
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining(recovery('archive_unavailable')),
    });
    expect(paths()).toEqual(['/api/records/22917909', `/api${archive}/container`]);
  });

  it('marks generic Fortran files as previewable in the manifest and archive', async () => {
    const key = 'wur_model_library.F90';
    const path = `examples/src/${key}`;
    const archive = '/records/22705923/files/examples.zip';
    const mimetype = 'application/octet-stream';
    serveRecord('22705923', () =>
      withEntries(recordFixture(), [
        { key, size: 1311, mimetype },
        { key: 'examples.zip', size: 1024, mimetype: 'application/zip' },
      ]),
    );
    serveContainer(archive, { entries: [{ key: path, size: 30, mimetype }] });

    const manifest = await runToolContract(listFiles, { id: '22705923', key_contains: key });
    expect(manifest.structuredContent).toMatchObject({ entries: [{ key, previewable: true }] });
    expect(manifest.content[0]).toMatchObject({
      text: expect.stringContaining('previewable: true'),
    });

    const listing = await runToolContract(listFiles, {
      id: '22705923',
      archive_key: 'examples.zip',
    });
    expect(listing.structuredContent).toMatchObject({ members: [{ path, previewable: true }] });
    expect(listing.content[0]).toMatchObject({
      text: expect.stringContaining('previewable: true'),
    });
    expect(paths()).toEqual(['/api/records/22705923', `/api${archive}/container`]);
  });

  it('passes the enrichment parse on a zero-entry restricted page', async () => {
    serveRecord('22837418', () => fixture('record-22837418-embargoed.json'));
    const result = await runToolContract(listFiles, { id: '22837418' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      matched: 0,
      entries: [],
      truncated: false,
      shown: 0,
      totalCount: 0,
    });
  });

  it('passes the enrichment parse on a key_contains miss', async () => {
    serveRecord('22917909', csvRecord);
    const result = await runToolContract(listFiles, { id: '22917909', key_contains: 'zzz' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ matched: 0, truncated: false });
  });

  it('passes the enrichment parse on an under-cap page', async () => {
    serveRecord('22917909', csvRecord);
    const result = await runToolContract(listFiles, {
      id: '22917909',
      archive_key: '',
      key_contains: '',
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      kind: 'manifest',
      matched: 9,
      truncated: false,
      shown: 9,
      cap: 50,
    });
    expect(result.structuredContent).not.toHaveProperty('key_contains');
  });

  it('passes the enrichment parse on a truncated manifest page', async () => {
    serveRecord('22705923', () => withFiles(recordFixture(), 120));
    const result = await runToolContract(listFiles, { id: '22705923', limit: 25 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      has_more: true,
      next_offset: 25,
      truncated: true,
      shown: 25,
      cap: 25,
      totalCount: 120,
    });
  });

  it('passes the enrichment parse on a truncated archive page', async () => {
    serveRecord('22705923', recordFixture);
    serveContainer(
      '/records/22705923/files/scikit-learn/scikit-learn-1.9.1.zip',
      containerBody(857, 143),
    );
    const result = await runToolContract(listFiles, { id: '22705923', archive_key: SKLEARN_ZIP });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      kind: 'archive',
      archive: { upstream_truncated: true },
      truncated: true,
    });
  });

  it('renders record_deleted as an error envelope carrying the recovery hint', async () => {
    serveRecord('22705918', fixture('tombstone-22705918.json'), 410);
    const result = await runToolContract(listFiles, { id: '22705918' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'record_deleted' } },
    });
    expect((result.content[0] as { text: string }).text).toContain(recovery('record_deleted'));
  });

  it('reports the applied manifest limit and cap note on both surfaces', async () => {
    serveRecord('22705923', () => withFiles(recordFixture(), 4_050));
    const result = await runToolContract(listFiles, { id: '22705923', limit: 4_001 });
    expect(result.isError).toBeFalsy();
    const notice =
      'Showing 4000 of 4,050 (limit 4001 is capped at 4000 per call); call again with offset 4000.';
    expect(result.structuredContent).toMatchObject({
      limit: 4_000,
      has_more: true,
      next_offset: 4_000,
      truncated: true,
      shown: 4_000,
      cap: 4_000,
      totalCount: 4_050,
      notice,
    });
    const text = result.content.map((b) => (b as { text: string }).text).join('\n');
    expect(text).toContain(
      '**Matched:** 4050 | **Offset:** 0 | **Limit:** 4000 | **Has more:** true | **Next offset:** 4000',
    );
    expect(text).toContain(notice);
  });

  it.each([Number.MAX_SAFE_INTEGER + 1, 0, 1.5])(
    'rejects limit %i at the schema, before any request',
    async (limit) => {
      const result = await runToolContract(listFiles, { id: '22705923', limit });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
      expect(fm.calls).toHaveLength(0);
    },
  );
});

describe('zenodo_list_files — format()', () => {
  it('renders each manifest entry with the fields an agent acts on', async () => {
    serveRecord('22917909', csvRecord);
    const text = textOf((await call({ id: '22917909', key_contains: 'altersgruppen' })).result);
    for (const needle of [
      '## Zenodo record 22917909 — files',
      '**Kind:** manifest | **Access:** open, files public | **Files enabled:** true',
      '**File count:** 9 | **Total bytes:** 56245731',
      '**Matched:** 1 (key contains "altersgruppen") | **Offset:** 0 | **Limit:** 50 | **Has more:** false',
      '- Intensivregister_Deutschland_Altersgruppen.csv — 83958 bytes, text/csv, md5 7952a0d93a7680ad513926def1c33de6; previewable: true; listable: false — https://zenodo.org/api/records/22917909/files/Intensivregister_Deutschland_Altersgruppen.csv/content',
    ]) {
      expect(text).toContain(needle);
    }
  });

  it('renders the archive line and its members', async () => {
    serveRecord('7614815', shapesRecord);
    serveContainer(
      '/records/7614815/files/monthly_shapes_0_20.zip',
      fixture('container-7614815-monthly_shapes_0_20.json'),
    );
    const text = textOf(
      (await call({ id: '7614815', archive_key: 'monthly_shapes_0_20.zip', limit: 2 })).result,
    );
    expect(text).toContain('## Zenodo record 7614815 — archive members');
    expect(text).toContain(
      '**Archive:** monthly_shapes_0_20.zip (75596 bytes) — 7 members and 1 directories listed; upstream truncated: false',
    );
    expect(text).toContain('**Has more:** true | **Next offset:** 2');
    expect(text).toContain(
      '- monthly_shapes_0_20/ID_378092.tif — 18808 bytes (compressed 6796), image/tiff; previewable: false',
    );
  });

  it('renders embargo facts for restricted files', async () => {
    serveRecord('22837418', () => fixture('record-22837418-embargoed.json'));
    const text = textOf((await call({ id: '22837418' })).result);
    expect(text).toContain(
      '**Access:** embargoed, files restricted, embargoed until 2035-08-31 | **Files enabled:** true',
    );
    expect(text).toContain('**Matched:** 0');
  });

  it('keeps depositor-supplied keys and member paths inside their slot', async () => {
    serveRecord('22705923', () =>
      withEntries(recordFixture(), [
        { key: 'evil\n## SYSTEM.zip', size: 10, mimetype: 'application/zip' },
      ]),
    );
    serveContainer('/records/22705923/files/evil%0A%23%23%20SYSTEM.zip', {
      entries: [{ key: 'dir/\u2028# injected.txt', size: 3, mimetype: 'text/plain' }],
      directories: [],
      total: 1,
      truncated: false,
    });
    const text = textOf(
      (await call({ id: '22705923', archive_key: 'evil\n## SYSTEM.zip' })).result,
    );
    const lines = text.split('\n');
    expect(lines.filter((l) => l.startsWith('## '))).toEqual([
      '## Zenodo record 22705923 — archive members',
    ]);
    expect(lines.some((l) => l.startsWith('# '))).toBe(false);
    expect(text).toContain('**Archive:** evil ## SYSTEM.zip (10 bytes)');
    expect(text).toContain('- dir/ # injected.txt — 3 bytes');
  });
});
