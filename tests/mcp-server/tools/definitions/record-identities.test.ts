/**
 * @fileoverview Record identity contracts through the four record tools and real service.
 * @module tests/mcp-server/tools/definitions/record-identities.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  createFetchMock,
  createMockContext,
  type FetchMockHarness,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { getRecord } from '@/mcp-server/tools/definitions/get-record.tool.js';
import { listFiles } from '@/mcp-server/tools/definitions/list-files.tool.js';
import { listVersions } from '@/mcp-server/tools/definitions/list-versions.tool.js';
import { readFile } from '@/mcp-server/tools/definitions/read-file.tool.js';
import { disposeZenodoService, initZenodoService } from '@/services/zenodo/zenodo-service.js';
import {
  fixture,
  fixtureText,
  hangUntilAborted,
  jsonResponse,
  onPath,
  RDM,
  recordFixture,
  textResponse,
} from '../../../helpers/zenodo-fixtures.js';

let fetchMock: FetchMockHarness;

beforeEach(() => {
  fetchMock = createFetchMock();
  fetchMock.install();
  initZenodoService({ mcpServerVersion: '0.2.1' } as AppConfig);
});

afterEach(() => {
  disposeZenodoService();
  fetchMock.restore();
});

it('keeps the numeric version-list lookup on the versions endpoint', async () => {
  fetchMock.route({
    match: onPath('/records/22705923/versions'),
    respond: () => jsonResponse(fixture('versions-22705923-p1s3.json')),
  });
  const result = await runToolContract(listVersions, { id: '22705923', size: 3 });
  expect(result.structuredContent).toMatchObject({ found: true, latest_recid: '22705923' });
  expect(fetchMock.calls).toHaveLength(1);
});

it('rejects a false Zenodo DOI across all four tools even with the numeric record cached', async () => {
  fetchMock.route({
    match: onPath('/records/5904106'),
    respond: () => jsonResponse(fixture('record-5904106-long-notes.json')),
  });
  const warm = await runToolContract(getRecord, { id: '5904106' });
  expect(warm.structuredContent).toMatchObject({
    found: true,
    record: { doi: '10.5061/dryad.05qfttf2q' },
  });
  const id = '10.5281/ZENODO.5904106';
  const record = await runToolContract(getRecord, { id: `https://doi.org/${id}` });
  expect(record.structuredContent).toMatchObject({ found: false, miss_kind: 'not_on_zenodo' });
  expect(record.content[0]).toMatchObject({ text: expect.stringContaining('not_on_zenodo') });
  const versions = await runToolContract(listVersions, { id });
  expect(versions.structuredContent).toMatchObject({
    found: false,
    miss_kind: 'not_on_zenodo',
    versions: [],
  });
  expect(versions.content[0]).toMatchObject({ text: expect.stringContaining('not_on_zenodo') });
  const files = await runToolContract(listFiles, { id });
  const file = await runToolContract(readFile, {
    id,
    key: 'DOC_Data_from_Giesbrecht_et_al_2022.csv',
  });
  for (const result of [files, file]) {
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'record_not_found', recovery: { hint: expect.any(String) } } },
    });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('not registered') });
  }
  expect(fetchMock.calls).toHaveLength(1);
});

it('drills into the latest release for both aliases and retains exact-version links', async () => {
  fetchMock.route({
    match: onPath('/records/20510517/versions/latest'),
    respond: () => textResponse(null, 301, { location: '/api/records/22705923' }),
  });
  fetchMock.route({
    match: onPath('/records/22705923', RDM),
    respond: () => jsonResponse(recordFixture()),
  });
  fetchMock.route({
    match: onPath('/records/22705923/versions'),
    respond: () => jsonResponse(fixture('versions-22705923-p1s3.json')),
  });
  fetchMock.route({
    match: onPath('/records/22705923', 'application/x-bibtex'),
    respond: () => textResponse(fixtureText('citation-22705923.bib')),
  });
  fetchMock.route({
    match: onPath('/records/20510517'),
    respond: () =>
      jsonResponse({
        ...recordFixture(),
        id: '20510517',
        pids: { doi: { identifier: '10.5281/zenodo.20510517' } },
      }),
  });
  const html = 'https://zenodo.org/records/20510517/latest';
  const api = 'https://zenodo.org/api/records/20510517/versions/latest';
  const record = await runToolContract(getRecord, { id: html, citation_style: 'bibtex' });
  expect(record.structuredContent).toMatchObject({
    found: true,
    record: { recid: '22705923', doi: '10.5281/zenodo.22705923' },
    citation: expect.stringContaining('doi          = {10.5281/zenodo.22705923}'),
  });
  expect(record.content[0]).toMatchObject({
    text: expect.stringContaining('**Record:** 22705923'),
  });
  const files = await runToolContract(listFiles, { id: api });
  expect(files.structuredContent).toMatchObject({
    recid: '22705923',
    entries: [{ key: 'scikit-learn/scikit-learn-1.9.1.zip' }],
  });
  expect(files.content[0]).toMatchObject({
    text: expect.stringContaining('/records/22705923/files/'),
  });
  const file = await runToolContract(readFile, {
    id: html,
    key: 'scikit-learn/scikit-learn-1.9.1.zip',
  });
  expect(file.structuredContent).toMatchObject({ recid: '22705923', status: 'not_text' });
  expect(file.content[0]).toMatchObject({ text: expect.stringContaining('/records/22705923') });
  const versions = await runToolContract(listVersions, { id: api, size: 3 });
  expect(versions.structuredContent).toMatchObject({ found: true, latest_recid: '22705923' });
  const exact = await runToolContract(getRecord, { id: 'https://zenodo.org/records/20510517' });
  expect(exact.structuredContent).toMatchObject({ record: { recid: '20510517' } });
  expect(fetchMock.calls.map(({ request }) => new URL(request.url).pathname)).toEqual([
    '/api/records/20510517/versions/latest',
    '/api/records/22705923',
    '/api/records/22705923',
    '/api/records/22705923/versions',
    '/api/records/20510517',
  ]);
});

it.each([null, 'https://example.org/api/records/22705923'])(
  'does not serve the source release with an unavailable latest pointer (%s)',
  async (location) => {
    fetchMock.route({
      match: onPath('/records/20510517/versions/latest'),
      respond: () =>
        location === null
          ? jsonResponse({}, { status: 404 })
          : textResponse(null, 301, { location }),
    });
    const id = 'https://zenodo.org/records/20510517/latest';
    const { structuredContent, content } = await runToolContract(getRecord, { id });
    const message = 'Zenodo did not return a latest version for record 20510517.';
    expect(structuredContent).toMatchObject({
      found: false,
      miss_kind: 'not_found',
      guidance: expect.stringContaining(message),
    });
    expect(content[0]).toMatchObject({ text: expect.stringContaining(message) });
    const files = await runToolContract(listFiles, { id });
    expect(files.structuredContent).toMatchObject({
      error: { message, data: { reason: 'record_not_found' } },
    });
    expect(files.content[0]).toMatchObject({ text: expect.stringContaining(message) });
    expect(fetchMock.calls.map(({ request }) => request.url)).toEqual([
      'https://zenodo.org/api/records/20510517/versions/latest',
      'https://zenodo.org/api/records/20510517/versions/latest',
    ]);
  },
);

it('cancels the latest lookup before fetching a record', async () => {
  const controller = new AbortController();
  const { promise: started, resolve } = Promise.withResolvers<void>();
  fetchMock.route({
    match: onPath('/records/20510517/versions/latest'),
    respond: (request) => {
      const response = hangUntilAborted(request);
      resolve();
      return response;
    },
  });
  const ctx = createMockContext({ signal: controller.signal, errors: getRecord.errors });
  const pending = getRecord.handler(
    getRecord.input.parse({ id: 'https://zenodo.org/records/20510517/latest' }),
    ctx,
  );
  const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  await started;
  controller.abort();
  await rejected;
  expect(fetchMock.calls).toHaveLength(1);
});
