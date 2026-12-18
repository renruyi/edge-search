/**
 * Request defaults and validation shared by backends.
 *
 * @module
 */
import { SearchError } from './errors.js';
import type { ResolvedSchema } from './schema.js';
import type { NormalizedFilter } from './filters.js';
import { valuesOf } from './text.js';
import type { SearchRequest, SortKey } from './types.js';

export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 1000;
export const DEFAULT_FACET_LIMIT = 30;

export interface Paging {
  limit: number;
  page: number;
  offset: number;
}

/** Clamps `limit` (1…1000, default 20) and `page` (≥ 1). */
export function paging(req: SearchRequest): Paging {
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(req.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT));
  const page = Math.max(1, Math.floor(req.page ?? 1) || 1);
  return { limit, page, offset: (page - 1) * limit };
}

/** Sort key for distance from the request's `near` point. */
export const DISTANCE = '_distance';

/** Validates `sort` keys against the schema (`_distance` needs a `near` filter). */
export function checkSort(schema: ResolvedSchema, sort: readonly SortKey[] | undefined, near?: unknown): SortKey[] {
  const out: SortKey[] = [];
  for (const k of sort ?? []) {
    if (!k || typeof k.field !== 'string') throw new SearchError('invalid_request', 'sort keys need a field');
    if (k.field === DISTANCE) {
      if (!near) throw new SearchError('not_sortable', `sorting by ${DISTANCE} needs a near filter`);
    } else if (!schema.sortable.has(k.field)) throw new SearchError('not_sortable', `field ${k.field} is not sortable`);
    if (k.dir !== undefined && k.dir !== 'asc' && k.dir !== 'desc')
      throw new SearchError('invalid_request', `sort ${k.field}: dir must be asc or desc`);
    out.push({ field: k.field, dir: k.dir ?? 'asc' });
  }
  return out;
}

/** Validates `facets` against the schema. */
export function checkFacets(schema: ResolvedSchema, facets: readonly string[] | undefined): string[] {
  const out = [...new Set(facets ?? [])];
  for (const f of out) if (!schema.facets.has(f)) throw new SearchError('not_facetable', `field ${f} is not a facet`);
  return out;
}

/**
 * The facet fields of a request to count disjunctively: listed (or all, for `true`) in `disjunctiveFacets`, requested in
 * `facets`, and carrying a filter on their own field (otherwise the normal count is already the disjunctive one).
 * Throws when `disjunctiveFacets` names a field missing from `facets`.
 */
export function disjunctiveFields(
  req: SearchRequest,
  facets: readonly string[],
  filters: readonly NormalizedFilter[],
): string[] {
  const d = req.disjunctiveFacets;
  if (!d) return [];
  if (d !== true && !Array.isArray(d))
    throw new SearchError('invalid_request', 'disjunctiveFacets must be true or a list of facet fields');
  const wanted = d === true ? facets : (d as readonly string[]);
  for (const f of wanted)
    if (!facets.includes(f)) throw new SearchError('invalid_request', `disjunctive facet ${f} is not in facets`);
  return wanted.filter((f) => filters.some((x) => x.field === f));
}

/** Filters without the conditions on `field` (the filters a disjunctive facet on that field is counted under). */
export const withoutField = (filters: readonly NormalizedFilter[], field: string): NormalizedFilter[] =>
  filters.filter((f) => f.field !== field);

/** Largest `collapse.depth`. */
export const MAX_COLLAPSE_DEPTH = 5000;

/** Validates `collapse`: a filterable or facet field the stored document keeps. Returns null without collapse. */
export function checkCollapse(schema: ResolvedSchema, req: SearchRequest): { field: string; depth?: number } | null {
  const c = req.collapse;
  if (c === undefined || c === null) return null;
  if (typeof c !== 'object' || typeof c.field !== 'string')
    throw new SearchError('invalid_request', 'collapse needs a field');
  const f = c.field;
  if (!schema.filterable.has(f) && !schema.facets.has(f))
    throw new SearchError('not_filterable', `collapse field ${f} must be filterable or a facet`);
  if (schema.stored && !schema.stored.includes(f) && !schema.facets.has(f))
    throw new SearchError('invalid_request', `collapse field ${f} must be stored`);
  if (c.depth !== undefined && !(Number.isInteger(c.depth) && c.depth >= 1 && c.depth <= MAX_COLLAPSE_DEPTH))
    throw new SearchError('invalid_request', `collapse.depth must be an integer 1…${MAX_COLLAPSE_DEPTH}`);
  return { field: f, ...(c.depth !== undefined ? { depth: c.depth } : {}) };
}

/** The value a document collapses on: the field's first keyword value, or null (not collapsed). */
export function collapseValue(doc: Record<string, unknown>, field: string): string | null {
  return valuesOf(doc[field])[0] ?? null;
}

/** Monotonic-ish milliseconds. */
export const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Rounds a duration for responses. */
export const ms = (t: number): number => Math.round(t * 100) / 100;
