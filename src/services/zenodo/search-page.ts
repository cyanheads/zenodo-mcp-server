/**
 * @fileoverview Validate the fields consumed by search summaries and facets.
 * Embedded manifests and unrelated metadata stay out of the parsed page.
 * @module services/zenodo/search-page
 */

import { z } from '@cyanheads/mcp-ts-core';

const text = z.string().exactOptional();
const count = z.int().nonnegative();
const pids = z
  .object({
    doi: z.object({ identifier: text, provider: text }).exactOptional(),
  })
  .exactOptional();

const creator = z.object({
  person_or_org: z
    .object({
      name: text,
      given_name: text,
      family_name: text,
      identifiers: z.array(z.object({ scheme: text, identifier: text })).exactOptional(),
    })
    .exactOptional(),
});

const hit = z.object({
  id: z.union([z.string().regex(/^[0-9]+$/), z.int().positive().transform(String)]),
  created: text,
  updated: text,
  pids,
  parent: z
    .object({
      id: text,
      pids,
      communities: z
        .object({
          entries: z.array(z.object({ slug: text })).exactOptional(),
        })
        .exactOptional(),
    })
    .exactOptional(),
  metadata: z
    .object({
      title: text,
      publication_date: text,
      description: text,
      version: text,
      creators: z.array(creator).exactOptional(),
      rights: z.array(z.object({ id: text })).exactOptional(),
      resource_type: z
        .object({
          id: text,
          title: z.record(z.string(), z.string()).exactOptional(),
        })
        .exactOptional(),
    })
    .exactOptional(),
  access: z
    .object({
      status: text,
      files: text,
      embargo: z.object({ active: z.boolean().exactOptional(), until: text }).exactOptional(),
    })
    .exactOptional(),
  files: z
    .object({ count: count.exactOptional(), total_bytes: count.exactOptional() })
    .exactOptional(),
  stats: z
    .object({
      all_versions: z
        .object({
          unique_views: count.exactOptional(),
          unique_downloads: count.exactOptional(),
        })
        .exactOptional(),
    })
    .exactOptional(),
  versions: z
    .object({ is_latest: z.boolean().exactOptional(), index: count.exactOptional() })
    .exactOptional(),
});

const bucket = z.object({ key: z.union([z.string(), z.number()]), label: text, doc_count: count });
const facet = z.object({ buckets: z.array(bucket) }).exactOptional();

/** An incomplete optional search must never replace or poison a valid exact page. */
export const SearchResponseSchema = z.object({
  hits: z
    .object({ total: count, hits: z.array(hit) })
    .refine((page) => page.total >= page.hits.length),
  aggregations: z
    .object({
      resource_type: z
        .object({ buckets: z.array(bucket.extend({ inner: facet })) })
        .exactOptional(),
      access_status: facet,
      file_type: facet,
      subject: facet,
      publication_date: facet,
    })
    .exactOptional(),
});
