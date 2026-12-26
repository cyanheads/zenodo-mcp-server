# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-12-26

Grant searches include verified custom awards, and Markdown keeps quoted metadata separate from the fields that follow.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-12-03 · ⚠️ Breaking

Verify Zenodo record identifiers and retrieve deposited references.

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-11-21

Resolve exact DOIs, filter by deposit date, and retrieve study locations from Zenodo records.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-10-28

Publish a Zenodo workflow guide over MCP and refresh framework runtime and desktop packaging.

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-10-25

Framework runtime fixes make tool error text Markdown-safe and startup configuration errors name the invalid variable.

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-10-17

zenodo_get_record discloses every cut field and continues it by cursor; filtered queries Zenodo cannot parse fail as query_syntax instead of dropping the filters; the 10,000-result window follows Zenodo's rule; over-cap size, limit, and max_bytes are served at the cap; HTML descriptions convert entities, tables, and line breaks.

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-10-09

Argument repairs from mcp-ts-core 0.13.9–0.13.14: an integer record id, a numeric string for a page size, or null for an optional field is now accepted instead of rejected; tool errors carry their request id; HTTP defaults to stateless in code; look-alike hosts are no longer called a Zenodo instance.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-09-24

First public release: six read-only tools for searching Zenodo, resolving deposits by DOI or URL, walking version series, and listing and reading files, including .zip members.
