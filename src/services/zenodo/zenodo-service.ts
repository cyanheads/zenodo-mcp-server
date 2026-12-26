/**
 * @fileoverview Zenodo REST API service: records, DOI resolution, versions,
 * citations, file content and ZIP listings, and the reference vocabularies. Every
 * call goes through the paced, retried fetch boundary in `http.ts`; results are
 * cached process-wide (Zenodo data is public).
 * @module services/zenodo/zenodo-service
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import { TtlLruCache } from './cache.js';
import { type CustomAwards, verifyCustomAwards } from './custom-awards.js';
import {
  CONTENT_ATTEMPT_MS,
  discardBody,
  JSON_ATTEMPT_MS,
  LADDER_DEADLINE_MS,
  readCapped,
  readJson,
  readText,
  ZenodoHttp,
  type ZenodoRequest,
} from './http.js';
import {
  customAwardKey,
  downloadUrl,
  encodeKeySegments,
  type FunderRef,
  foldDoiCase,
  hasDotSegment,
  type RecordRef,
} from './identifiers.js';
import {
  normalizeAward,
  normalizeCommunity,
  normalizeContainer,
  normalizeFacets,
  normalizeFunder,
  normalizeLicense,
  normalizeRecord,
  normalizeSearchHit,
  normalizeTombstone,
  normalizeVersionHit,
  opt,
} from './normalize.js';
import {
  type BuiltSearch,
  buildSearch,
  escapeVocabularyQuery,
  quoteValue,
  type SearchFilters,
} from './query-builder.js';
import { SearchResponseSchema } from './search-page.js';
import type {
  CitationStyle,
  CommunityEntry,
  ContainerLookup,
  ContentRead,
  FunderEntry,
  RawAward,
  RawCommunity,
  RawContainer,
  RawFunder,
  RawLicense,
  RawRecord,
  RawSearchResponse,
  RawTombstone,
  RecordLookup,
  RemoteVocabulary,
  SearchPage,
  VersionsLookup,
  VocabularyPage,
  ZenodoRecord,
} from './types.js';

const RDM = 'application/vnd.inveniordm.v1+json';
const JSON_ACCEPT = 'application/json';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A verified communities page size and the OpenSearch result window. */
const COMMUNITY_TITLE_PAGE_SIZE = 250;
const COMMUNITY_RESULT_WINDOW = 10_000;

const CommunityTitlePageSchema = z.object({
  hits: z.array(
    z.object({
      id: z.string().min(1),
      slug: z.string().min(1),
      metadata: z.object({ title: z.string().trim().min(1) }),
    }),
  ),
  total: z.int().min(0),
});
const CommunityTitleResponseSchema = z.object({ hits: CommunityTitlePageSchema });
type CommunityTitlePage = z.output<typeof CommunityTitlePageSchema>;

type CommunityTitleMatch =
  | { kind: 'exact'; community: Pick<CommunityEntry, 'slug' | 'uuid'> }
  | { kind: 'ambiguous' | 'incomplete' | 'missing' };

function isUpstreamUnavailable(error: unknown): error is McpError {
  return (
    error instanceof McpError &&
    (error.code === JsonRpcErrorCode.ServiceUnavailable || error.code === JsonRpcErrorCode.Timeout)
  );
}

/** InvenioRDM indexes at most 256 characters in the exact DOI keyword field. */
const DOI_KEYWORD_LIMIT = 256;

/** Lucene matches regexes against the entire keyword. Quote punctuation and fold ASCII DOI letters. */
function exactDoiQuery(doi: string): string | undefined {
  if (doi.length > DOI_KEYWORD_LIMIT || /[^\x21-\x7e]/u.test(doi)) return undefined;
  let pattern = '';
  for (const ch of doi.toLowerCase()) {
    if (ch >= 'a' && ch <= 'z') pattern += `[${ch}${ch.toUpperCase()}]`;
    else if (ch >= '0' && ch <= '9') pattern += ch;
    else pattern += `\\${ch}`;
  }
  // OpenSearch's default index.max_regex_length is 1,000.
  return pattern.length <= 1000 ? `pids.doi.identifier.keyword:/${pattern}/` : undefined;
}

const CITATION_ACCEPT: Record<CitationStyle, string> = {
  bibtex: 'application/x-bibtex',
  'csl-json': 'application/vnd.citationstyles.csl+json',
  apa: 'text/x-bibliography',
  'chicago-author-date': 'text/x-bibliography',
  'harvard-cite-them-right': 'text/x-bibliography',
  ieee: 'text/x-bibliography',
  'modern-language-association': 'text/x-bibliography',
  nature: 'text/x-bibliography',
};

const VOCABULARY_PATHS: Record<RemoteVocabulary, string> = {
  communities: '/communities',
  funders: '/funders',
  awards: '/awards',
  licenses: '/vocabularies/licenses',
};

/**
 * Request path of a file endpoint: `/records/{recid}/files/{key}` plus any further
 * segments, each key or member path percent-encoded. A `.` or `..` segment is
 * refused, since the URL parser would resolve it to another zenodo.org endpoint.
 */
function filePath(recid: string, key: string, ...rest: string[]): string {
  for (const part of [key, ...rest]) {
    if (hasDotSegment(part)) {
      throw validationError(
        'A file key or archive member path with a "." or ".." segment names no file on Zenodo.',
      );
    }
  }
  return `/records/${recid}/files/${[key, ...rest].map(encodeKeySegments).join('/')}`;
}

/** One anonymous search page bounds both candidate work and the final ID clause. */
const AWARD_CANDIDATE_SIZE = 25;

/** A search page and its exact query. Coverage applies only to custom awards. */
export type SearchResult = SearchPage & {
  q?: string;
  customCoverage?: 'unavailable' | Pick<CustomAwards, 'checked' | 'total'>;
};

/** Outcome of resolving a non-Zenodo DOI through search. */
export type DoiResolution = { record: ZenodoRecord; status: 'found' } | { status: 'not_on_zenodo' };

/** A resolved record, a recid lookup outcome, or an unmatched DOI. */
type RecordResolution =
  (RecordLookup & { recid: string; latestOf?: string }) | { status: 'not_on_zenodo'; doi: string };

/** Zenodo REST API client with process-local caching. */
export class ZenodoService {
  readonly #cache = new TtlLruCache({ maxBytes: 64 * 1024 * 1024, maxEntryBytes: 4 * 1024 * 1024 });
  readonly #http: ZenodoHttp;

  constructor(options: { accessToken?: string | undefined; userAgent: string }) {
    this.#http = new ZenodoHttp(options);
  }

  /** Releases the pacers' timers and queued waiters. */
  dispose(): void {
    this.#http.dispose();
    this.#cache.clear();
  }

  /** Record search (search bucket). Only allowlisted params reach the URL. */
  async searchRecords(filters: SearchFilters, ctx: Context): Promise<SearchResult> {
    const deadlineAtMs = Date.now() + LADDER_DEADLINE_MS;
    // Secure the exact page before optional work can spend the last rate-limit slot.
    const exact = await this.#searchPage(buildSearch(filters), ctx, deadlineAtMs);
    const key = filters.award && customAwardKey(filters.award);
    if (!key) return exact;

    const candidates = buildSearch(
      { ...filters, page: 1, size: AWARD_CANDIDATE_SIZE, sort: 'newest' },
      key,
    );
    const cacheKey = `custom-awards/${JSON.stringify(candidates.params)}`;
    try {
      let verified = this.#cache.get<CustomAwards>(cacheKey);
      if (!verified) {
        const raw = await this.#http.request(
          this.#jsonRequest(
            '/records',
            RDM,
            'search',
            'search',
            [200],
            'customAwards',
            candidates.params,
          ),
          (res) => readJson<unknown>(res),
          ctx,
          deadlineAtMs,
        );
        verified = verifyCustomAwards(raw, key);
        if (!verified) return { ...exact, customCoverage: 'unavailable' };
        this.#cache.set(cacheKey, verified, MINUTE);
      }
      const { recordIds, checked, total } = verified;
      const page = recordIds.length
        ? await this.#searchPage(buildSearch(filters, { recordIds }), ctx, deadlineAtMs, exact)
        : exact;
      return checked < total ? { ...page, customCoverage: { checked, total } } : page;
    } catch (error) {
      ctx.signal.throwIfAborted();
      // The caller's original query succeeded. Only the server-built searches are optional.
      if (
        !isUpstreamUnavailable(error) &&
        !(
          error instanceof McpError &&
          (error.code === JsonRpcErrorCode.RateLimited || error.data?.status !== undefined)
        )
      )
        throw error;
      return { ...exact, customCoverage: 'unavailable' };
    }
  }

  async #searchPage(
    built: BuiltSearch,
    ctx: Context,
    deadlineAtMs: number,
    exact?: SearchResult,
  ): Promise<SearchResult> {
    const cacheKey = `search/${JSON.stringify(built.params)}`;
    const cached = this.#cache.get<SearchResult>(cacheKey);
    // Adding an OR clause cannot shrink the original page or its total.
    const coversExact = (total: number, shown: number) =>
      !exact || (total >= exact.total && shown >= exact.hits.length);
    if (cached && coversExact(cached.total, cached.hits.length)) return cached;

    const response = await this.#http.request(
      this.#jsonRequest('/records', RDM, 'search', 'search', [200], 'searchRecords', built.params),
      (res) => readJson<unknown>(res),
      ctx,
      deadlineAtMs,
    );
    const parsed = SearchResponseSchema.safeParse(response);
    if (!parsed.success || !coversExact(parsed.data.hits.total, parsed.data.hits.hits.length)) {
      throw serviceUnavailable('Zenodo returned an incomplete search page.');
    }
    const raw = parsed.data;
    const result: SearchResult = {
      total: raw.hits.total,
      hits: raw.hits.hits.map(normalizeSearchHit),
      facets: normalizeFacets(raw.aggregations),
      ...(built.q ? { q: built.q } : {}),
    };
    this.#cache.set(cacheKey, result, MINUTE);
    return result;
  }

  /**
   * Record GET (follows a concept id's 302 to the latest version). A 404, 403, or
   * 410 is a result, not an error.
   */
  async getRecord(recid: string, ctx: Context): Promise<RecordLookup> {
    const cached = this.#cachedRecord(recid);
    if (cached) return { status: 'found', record: cached };

    const lookup = await this.#http.request(
      this.#jsonRequest(
        `/records/${recid}`,
        RDM,
        'general',
        'record',
        [200, 403, 404, 410],
        'getRecord',
      ),
      async (res): Promise<RecordLookup> => {
        if (res.status === 200) {
          return { status: 'found', record: normalizeRecord(await readJson<RawRecord>(res)) };
        }
        if (res.status === 410) {
          const body = await readJson<{ tombstone?: RawTombstone }>(res).catch(
            () => ({}) as { tombstone?: RawTombstone },
          );
          return { status: 'deleted', tombstone: normalizeTombstone(body.tombstone) };
        }
        await discardBody(res);
        return { status: res.status === 403 ? 'restricted' : 'not_found' };
      },
      ctx,
    );
    if (lookup.status === 'found') this.#storeRecord(lookup.record, recid);
    return lookup;
  }

  /** Resolves a parsed reference without trusting a DOI's numeric suffix or fetching its URL. */
  async resolveRecord(ref: RecordRef, ctx: Context): Promise<RecordResolution> {
    if (ref.kind === 'external_doi') {
      const result = await this.resolveDoi(ref.doi, ref.strippedDoi, ctx);
      return result.status === 'found'
        ? { ...result, recid: result.record.recid }
        : { status: 'not_on_zenodo', doi: ref.strippedDoi ?? ref.doi };
    }
    if (ref.kind === 'latest') {
      const recid = await this.latestRecid(ref.recid, ctx);
      if (!recid) return { status: 'not_found', recid: ref.recid, latestOf: ref.recid };
      const lookup = await this.getRecord(recid, ctx);
      return lookup.status === 'not_found'
        ? { ...lookup, recid, latestOf: ref.recid }
        : { ...lookup, recid };
    }

    const { recid } = ref;
    const lookup = await this.getRecord(recid, ctx);
    if (ref.doi && lookup.status === 'found') {
      const wanted = foldDoiCase(ref.doi);
      const { doi, concept_doi: conceptDoi } = lookup.record;
      if (![doi, conceptDoi].some((candidate) => candidate && foldDoiCase(candidate) === wanted)) {
        return { status: 'not_on_zenodo', doi: ref.doi };
      }
    }
    return { ...lookup, recid };
  }

  /**
   * Resolves a DOI through record search with `all_versions=true` (a superseded
   * version's DOI misses without it). When the as-given DOI misses and a form with
   * trailing punctuation stripped exists, that form is tried once. A hit is cached
   * as `doi/{doi}` → recid next to the record, so the drill-down tools reuse it
   * instead of spending the search budget again.
   */
  async resolveDoi(
    doi: string,
    strippedDoi: string | undefined,
    ctx: Context,
  ): Promise<DoiResolution> {
    const deadlineAtMs = Date.now() + LADDER_DEADLINE_MS;
    for (const candidate of strippedDoi ? [doi, strippedDoi] : [doi]) {
      const cacheKey = `doi/${foldDoiCase(candidate)}`;
      const cachedRecid = this.#cache.get<string>(cacheKey);
      const cached = cachedRecid && this.#cache.get<ZenodoRecord>(`record/${cachedRecid}`);
      if (cached) return { status: 'found', record: cached };

      const hit = await this.#findDoi(candidate, ctx, deadlineAtMs);
      if (hit) {
        const record = normalizeRecord(hit);
        this.#storeRecord(record, record.recid);
        this.#cache.set(cacheKey, record.recid, 5 * MINUTE);
        return { status: 'found', record };
      }
    }
    return { status: 'not_on_zenodo' };
  }

  async #findDoi(doi: string, ctx: Context, deadlineAtMs: number): Promise<RawRecord | undefined> {
    const wanted = foldDoiCase(doi);
    const phrase = `doi:${quoteValue(doi)}`;
    let q = phrase;
    let page = 1;
    // Each hit includes its entire manifest. Keep ordinary lookups to a small page.
    const size = 2;
    while (true) {
      const params: [string, string][] = [
        ['q', q],
        ['all_versions', 'true'],
        ['size', String(size)],
      ];
      if (page > 1) params.push(['page', String(page)]);
      const raw = await this.#http.request(
        this.#jsonRequest('/records', RDM, 'search', 'doi_lookup', [200], 'resolveDoi', params),
        (res) => readJson<RawSearchResponse>(res),
        ctx,
        deadlineAtMs,
      );
      const hits = raw.hits?.hits ?? [];
      const hit = hits.find(
        ({ pids }) => pids?.doi?.identifier && foldDoiCase(pids.doi.identifier) === wanted,
      );
      if (hit || q !== phrase || !hits.length || page * size >= (raw.hits?.total ?? 0)) return hit;
      // A keyword lookup bypasses relevance ranking. Values the keyword field
      // cannot index or case-fold must be checked on the remaining phrase pages.
      const exact = page === 1 ? exactDoiQuery(doi) : undefined;
      if (exact) q = exact;
      else page++;
    }
  }

  /**
   * Latest version's recid for any recid in a series (`/versions/latest`, Location
   * only). Its failures stay untyped: the record itself already resolved, so
   * `record_unavailable` would misdescribe them.
   */
  async latestRecid(recid: string, ctx: Context): Promise<string | undefined> {
    const cacheKey = `latest/${recid}`;
    const cached = this.#cache.get<string>(cacheKey);
    if (cached) return cached;
    const latest = await this.#http.request(
      {
        ...this.#jsonRequest(
          `/records/${recid}/versions/latest`,
          RDM,
          'general',
          'other',
          [301, 302, 404],
          'latestRecid',
        ),
        redirect: 'manual',
      },
      async (res) => {
        await discardBody(res);
        const location = res.headers.get('location');
        if (res.status === 404 || !location) return;
        const target = URL.parse(location, 'https://zenodo.org');
        if (target?.origin !== 'https://zenodo.org') return;
        return /^\/(?:api\/)?records\/(\d+)\/?$/.exec(target.pathname)?.[1];
      },
      ctx,
    );
    if (latest) this.#cache.set(cacheKey, latest, 5 * MINUTE);
    return latest;
  }

  /**
   * One page of a version series, newest first. A 404 (a concept id), 403, or 410
   * means the id names no listable series; the caller classifies it with the record GET.
   */
  listVersions(recid: string, page: number, size: number, ctx: Context): Promise<VersionsLookup> {
    return this.#http.request(
      this.#jsonRequest(
        `/records/${recid}/versions`,
        RDM,
        'general',
        'versions',
        [200, 403, 404, 410],
        'listVersions',
        [
          ['page', String(page)],
          ['size', String(size)],
          ['sort', 'version'],
        ],
      ),
      async (res): Promise<VersionsLookup> => {
        if (res.status !== 200) {
          await discardBody(res);
          return { status: 'not_found' };
        }
        const raw = await readJson<RawSearchResponse>(res);
        const hits = raw.hits?.hits ?? [];
        const parent = hits[0]?.parent;
        return {
          status: 'ok',
          total: raw.hits?.total ?? 0,
          hits: hits.map(normalizeVersionHit),
          ...opt('concept_recid', parent?.id),
          ...opt('concept_doi', parent?.pids?.doi?.identifier),
        };
      },
      ctx,
    );
  }

  /**
   * A formatted citation for a version recid. Always call with the resolved
   * version: a concept recid's redirect drops `?style=`.
   */
  getCitation(recid: string, style: CitationStyle, ctx: Context): Promise<string> {
    const accept = CITATION_ACCEPT[style];
    const query: [string, string][] = accept === 'text/x-bibliography' ? [['style', style]] : [];
    return this.#http.request(
      this.#jsonRequest(
        `/records/${recid}`,
        accept,
        'general',
        'other',
        [200],
        'getCitation',
        query,
      ),
      async (res) => (await readText(res)).trim(),
      ctx,
    );
  }

  /**
   * Member listing of a ZIP file (`/container`). A refused or unreadable listing
   * surfaces as `archive_unavailable`, including HTTP 403 on public ZIPs.
   */
  async getContainer(recid: string, key: string, ctx: Context): Promise<ContainerLookup> {
    const cacheKey = `container/${recid}/${key}`;
    const cached = this.#cache.get<ContainerLookup>(cacheKey);
    if (cached) return cached;
    const lookup = await this.#http.request(
      {
        ...this.#jsonRequest(
          filePath(recid, key, 'container'),
          JSON_ACCEPT,
          'general',
          'archive',
          [200, 404],
          'getContainer',
        ),
        downloadUrl: downloadUrl(recid, key),
      },
      async (res): Promise<ContainerLookup> => {
        if (res.status === 404) {
          await discardBody(res);
          return { status: 'not_found' };
        }
        return { status: 'ok', listing: normalizeContainer(await readJson<RawContainer>(res)) };
      },
      ctx,
    );
    if (lookup.status === 'ok') this.#cache.set(cacheKey, lookup, 10 * MINUTE);
    return lookup;
  }

  /** Byte-range read of a top-level file. A 200 (range ignored) is streamed and cut at the cap. */
  readContent(
    recid: string,
    key: string,
    offsetBytes: number,
    maxBytes: number,
    ctx: Context,
  ): Promise<ContentRead> {
    return this.#http.request(
      {
        ...this.#jsonRequest(
          filePath(recid, key, 'content'),
          JSON_ACCEPT,
          'general',
          'other',
          [200, 206, 403, 404, 416],
          'readContent',
        ),
        attemptMs: CONTENT_ATTEMPT_MS,
        range: `bytes=${offsetBytes}-${offsetBytes + maxBytes - 1}`,
      },
      async (res): Promise<ContentRead> => {
        const miss = await contentMiss(res);
        if (miss) return miss;
        if (res.status === 206) {
          const total = Number(/\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '')?.[1]);
          const { bytes, more } = await readCapped(res, maxBytes);
          const fileSize = Number.isFinite(total) ? total : undefined;
          return {
            status: 'ok',
            bytes,
            moreRemains: fileSize !== undefined ? offsetBytes + bytes.length < fileSize : more,
            ...(fileSize !== undefined ? { fileSize } : {}),
          };
        }
        const { bytes, more } = await readCapped(res, maxBytes, offsetBytes);
        return { status: 'ok', bytes, moreRemains: more };
      },
      ctx,
    );
  }

  /** Reads the head of a ZIP member. The member endpoint ignores Range, so the stream is cancelled at the cap. */
  readMember(
    recid: string,
    key: string,
    member: string,
    maxBytes: number,
    ctx: Context,
  ): Promise<ContentRead> {
    return this.#http.request(
      {
        ...this.#jsonRequest(
          filePath(recid, key, 'container', member),
          JSON_ACCEPT,
          'general',
          'archive',
          [200, 403, 404],
          'readMember',
        ),
        attemptMs: CONTENT_ATTEMPT_MS,
        downloadUrl: downloadUrl(recid, key),
      },
      async (res): Promise<ContentRead> => {
        const miss = await contentMiss(res);
        if (miss) return miss;
        const { bytes, more } = await readCapped(res, maxBytes);
        return { status: 'ok', bytes, moreRemains: more };
      },
      ctx,
    );
  }

  /**
   * Resolves a community slug or UUID to its entry. Slugs are case-sensitive, so a
   * 404 is retried once lowercased when that differs. Misses are cached.
   */
  async getCommunity(slugOrId: string, ctx: Context): Promise<CommunityEntry | undefined> {
    const found = await this.#fetchCommunity(slugOrId, ctx);
    if (found) return found;
    const lower = slugOrId.toLowerCase();
    return lower === slugOrId ? undefined : this.#fetchCommunity(lower, ctx);
  }

  /** Confirms a unique exact title over every candidate Zenodo makes reachable. */
  async findCommunityByTitle(title: string, ctx: Context): Promise<CommunityTitleMatch> {
    const expected = title.trim().toLowerCase();
    const clause = `metadata.title:${quoteValue(title)}`;
    const seen = new Set<string>();
    let total: number | undefined;
    let match: Pick<CommunityEntry, 'slug' | 'uuid'> | undefined;
    for (let page = 1; ; page++) {
      ctx.signal.throwIfAborted();
      const result = await this.#fetchCommunityTitlePage(clause, page, ctx);
      if (!result) return { kind: 'incomplete' };
      total ??= result.total;
      if (
        total > COMMUNITY_RESULT_WINDOW ||
        result.total !== total ||
        result.hits.length !== Math.min(COMMUNITY_TITLE_PAGE_SIZE, total - seen.size)
      )
        return { kind: 'incomplete' };

      for (const entry of result.hits) {
        if (seen.has(entry.id)) return { kind: 'incomplete' };
        seen.add(entry.id);
        if (entry.metadata.title.toLowerCase() !== expected) continue;
        if (match) return { kind: 'ambiguous' };
        match = { slug: entry.slug, uuid: entry.id };
      }
      if (seen.size === total)
        return match ? { kind: 'exact', community: match } : { kind: 'missing' };
    }
  }

  /** The title lookup needs an explicit count and intact rows to establish uniqueness. */
  async #fetchCommunityTitlePage(
    clause: string,
    page: number,
    ctx: Context,
  ): Promise<CommunityTitlePage | undefined> {
    const cacheKey = `community-title/${page}/${clause}`;
    const cached = this.#cache.get<CommunityTitlePage>(cacheKey);
    if (cached) return cached;
    const raw = await this.#http
      .request(
        this.#jsonRequest(
          '/communities',
          JSON_ACCEPT,
          'general',
          'other',
          [200],
          'searchVocabulary',
          [
            ['q', clause],
            ['page', String(page)],
            ['size', String(COMMUNITY_TITLE_PAGE_SIZE)],
          ],
        ),
        (res) => readJson<unknown>(res),
        ctx,
      )
      .catch((error: unknown) => {
        ctx.signal.throwIfAborted();
        if (!isUpstreamUnavailable(error)) throw error;
        throw serviceUnavailable(
          'Zenodo could not complete the community title lookup.',
          { reason: 'community_lookup_unavailable' },
          { cause: error },
        );
      });
    const parsed = CommunityTitleResponseSchema.safeParse(raw);
    if (!parsed.success) return;
    const result = parsed.data.hits;
    this.#cache.set(cacheKey, result, HOUR);
    return result;
  }

  /** Ranked recovery hints are optional when Zenodo cannot serve them. */
  async suggestCommunities(query: string, ctx: Context): Promise<CommunityEntry[] | undefined> {
    try {
      const page = await this.searchVocabulary('communities', { query, page: 1, size: 5 }, ctx);
      if (page.vocabulary !== 'communities') throw new Error('Expected communities vocabulary');
      return page.entries;
    } catch (error) {
      ctx.signal.throwIfAborted();
      if (
        isUpstreamUnavailable(error) ||
        (error instanceof McpError && error.code === JsonRpcErrorCode.RateLimited)
      )
        return;
      throw error;
    }
  }

  /** Validates a ROR id against Zenodo's funder vocabulary. Misses are cached. */
  getFunder(ror: string, ctx: Context): Promise<FunderEntry | undefined> {
    return this.#cachedLookup(`funder/${ror}`, () =>
      this.#http.request(
        this.#jsonRequest(
          `/funders/${encodeURIComponent(ror)}`,
          JSON_ACCEPT,
          'general',
          'other',
          [200, 404],
          'getFunder',
        ),
        async (res) => {
          if (res.status === 404) {
            await discardBody(res);
            return;
          }
          return normalizeFunder(await readJson<RawFunder>(res));
        },
        ctx,
      ),
    );
  }

  /** Finds the funder carrying a Crossref Funder DOI (one-to-one). Misses are cached. */
  findFunderByDoi(doi: string, ctx: Context): Promise<FunderEntry | undefined> {
    return this.#cachedLookup(`funderdoi/${doi}`, () =>
      this.#http.request(
        this.#jsonRequest('/funders', JSON_ACCEPT, 'general', 'other', [200], 'findFunderByDoi', [
          ['q', `identifiers.identifier:${quoteValue(doi)}`],
          ['size', '1'],
        ]),
        async (res) => {
          const hit = (await readJson<RawSearchResponse<RawFunder>>(res)).hits?.hits?.[0];
          return hit ? normalizeFunder(hit) : undefined;
        },
        ctx,
      ),
    );
  }

  /** Resolves a parsed funder reference (ROR id or Funder DOI) to a funder entry. */
  resolveFunder(ref: FunderRef, ctx: Context): Promise<FunderEntry | undefined> {
    return ref.kind === 'ror' ? this.getFunder(ref.ror, ctx) : this.findFunderByDoi(ref.doi, ctx);
  }

  /** One page of a remote vocabulary. `funderRor` scopes awards to one funder. */
  async searchVocabulary(
    vocabulary: RemoteVocabulary,
    params: {
      funderRor?: string | undefined;
      page: number;
      query?: string | undefined;
      size: number;
    },
    ctx: Context,
  ): Promise<VocabularyPage> {
    const query: [string, string][] = [];
    if (params.query) query.push(['q', escapeVocabularyQuery(params.query)]);
    if (vocabulary === 'awards' && params.funderRor) query.push(['funders', params.funderRor]);
    query.push(['page', String(params.page)], ['size', String(params.size)]);
    const cacheKey = `vocab/${vocabulary}/${JSON.stringify(query)}`;
    const cached = this.#cache.get<VocabularyPage>(cacheKey);
    if (cached) return cached;

    const raw = await this.#http.request(
      this.#jsonRequest(
        VOCABULARY_PATHS[vocabulary],
        JSON_ACCEPT,
        'general',
        'other',
        [200],
        'searchVocabulary',
        query,
      ),
      (res) => readJson<RawSearchResponse<unknown>>(res),
      ctx,
    );
    const total = raw.hits?.total ?? 0;
    const hits = raw.hits?.hits ?? [];
    const page: VocabularyPage =
      vocabulary === 'communities'
        ? { vocabulary, total, entries: (hits as RawCommunity[]).map(normalizeCommunity) }
        : vocabulary === 'funders'
          ? { vocabulary, total, entries: (hits as RawFunder[]).map(normalizeFunder) }
          : vocabulary === 'awards'
            ? { vocabulary, total, entries: (hits as RawAward[]).map(normalizeAward) }
            : { vocabulary, total, entries: (hits as RawLicense[]).map(normalizeLicense) };
    this.#cache.set(cacheKey, page, HOUR);
    return page;
  }

  #jsonRequest(
    path: string,
    accept: string,
    bucket: ZenodoRequest['bucket'],
    endpoint: ZenodoRequest['endpoint'],
    okStatuses: readonly number[],
    operation: string,
    query?: readonly (readonly [string, string])[],
  ): ZenodoRequest {
    return {
      path,
      accept,
      bucket,
      endpoint,
      okStatuses,
      operation,
      attemptMs: JSON_ATTEMPT_MS,
      ...(query ? { query } : {}),
    };
  }

  /** A cached record for `recid` — directly, or via a cached concept → latest mapping. */
  #cachedRecord(recid: string): ZenodoRecord | undefined {
    const direct = this.#cache.get<ZenodoRecord>(`record/${recid}`);
    if (direct) return direct;
    const latest = this.#cache.get<string>(`concept/${recid}`);
    if (!latest) return;
    const record = this.#cache.get<ZenodoRecord>(`record/${latest}`);
    return record?.concept_recid === recid ? record : undefined;
  }

  #storeRecord(record: ZenodoRecord, requested: string): void {
    this.#cache.set(`record/${record.recid}`, record, 5 * MINUTE);
    if (requested !== record.recid)
      this.#cache.set(`concept/${requested}`, record.recid, 5 * MINUTE);
  }

  #fetchCommunity(slugOrId: string, ctx: Context): Promise<CommunityEntry | undefined> {
    return this.#cachedLookup(`community/${slugOrId}`, () =>
      this.#http.request(
        this.#jsonRequest(
          `/communities/${encodeURIComponent(slugOrId)}`,
          JSON_ACCEPT,
          'general',
          'other',
          [200, 404],
          'getCommunity',
        ),
        async (res) => {
          if (res.status === 404) {
            await discardBody(res);
            return;
          }
          return normalizeCommunity(await readJson<RawCommunity>(res));
        },
        ctx,
      ),
    );
  }

  /** Cache wrapper for entry lookups: hits for 1 h, misses (stored as `null`) for 10 min. */
  async #cachedLookup<T>(key: string, load: () => Promise<T | undefined>): Promise<T | undefined> {
    const cached = this.#cache.get<T | null>(key);
    if (cached !== undefined) return cached ?? undefined;
    const value = await load();
    this.#cache.set(key, value ?? null, value === undefined ? 10 * MINUTE : HOUR);
    return value;
  }
}

/** Maps a content endpoint's non-content statuses to a result, consuming the body. */
async function contentMiss(res: Response): Promise<ContentRead | undefined> {
  const status =
    res.status === 403
      ? 'forbidden'
      : res.status === 404
        ? 'not_found'
        : res.status === 416
          ? 'range_not_satisfiable'
          : undefined;
  if (!status) return;
  await discardBody(res);
  return { status, bytes: new Uint8Array(0), moreRemains: false };
}

// --- Init/accessor ---

let _service: ZenodoService | undefined;

/** Creates the service. Called once from `createApp({ setup })`. */
export function initZenodoService(config: AppConfig): void {
  _service = new ZenodoService({
    accessToken: getServerConfig().accessToken,
    userAgent: `zenodo-mcp-server/${config.mcpServerVersion} (+https://github.com/cyanheads/zenodo-mcp-server)`,
  });
}

/** The initialized service. Throws when `initZenodoService()` has not run. */
export function getZenodoService(): ZenodoService {
  if (!_service)
    throw new Error('ZenodoService not initialized — call initZenodoService() in setup()');
  return _service;
}

/** Disposes the service's pacers. Called from `createApp({ teardown })`. */
export function disposeZenodoService(): void {
  _service?.dispose();
  _service = undefined;
}
