/**
 * Configuration of a search Worker: which indexes exist, their schema and where their data lives.
 *
 * @module
 */
import type { SearchSchema } from '@edge-search/core';

export interface SqliteTuning {
  /** Matches examined for counts / facets (default 1,000). */
  window?: number;
  /** FTS5 prefix indexes (default [3]). */
  prefixIndex?: number[] | false;
  /** B-tree indexes on sortable fields (default true). */
  indexSortable?: boolean | string[];
  /** What to do when the schema changed in a way that needs a reindex (default 'throw'). */
  onSchemaChange?: 'throw' | 'reindex';
}

/** One vector space of a hybrid index (see `@edge-search/hybrid`). */
export interface HybridSpaceConfig {
  /** Space name (`[a-z][a-z0-9_]*`): used in weights, supplied query vectors and `POST /vectors`. */
  name: string;
  /** Vectorize binding name. */
  vectorize: string;
  /** Workers AI binding name: embed document text on write and the query on search. Omit for supplied vectors only. */
  ai?: string;
  /** Workers AI model (default `@cf/baai/bge-base-en-v1.5`). */
  model?: string;
  /** Dimensions (required without `ai`, or for models the library doesn't know). */
  dimensions?: number;
  /** Fields to embed (default: the schema's text fields). */
  embed?: string[];
  /** Document field carrying a vector you computed (never stored in the keyword index). */
  vectorField?: string;
  weight?: number;
  minScore?: number;
  onMissing?: 'keep' | 'delete';
  /** Override the model's instruction prefixes. */
  queryPrefix?: string;
  documentPrefix?: string;
}

/** Hybrid (keyword + vector) search on top of the index's keyword backend. */
export interface HybridConfig {
  spaces: HybridSpaceConfig[];
  /** Scope searches to one tenant: every search must filter this field to one value. */
  tenant?: { field: string; mode?: 'filter' | 'namespace' };
  /** Filterable / sortable fields mirrored to Vectorize metadata (each needs a metadata index). */
  metadata?: Record<string, 'string' | 'number' | 'boolean'>;
  fusion?: { k?: number; keywordWeight?: number; candidates?: number };
  defaultMode?: 'hybrid' | 'keyword' | 'vector';
}

interface BaseIndexConfig {
  schema: SearchSchema;
  /** Allow searches without an API key (default false). Writes always need an admin key. */
  public?: boolean;
  /** Cache GET search responses at the edge for this many seconds (default 0 = off). */
  cacheTtl?: number;
  /** Per-shard search timeout in ms (sharded layouts; default 5,000). */
  timeoutMs?: number;
  /** Add vector search (Cloudflare Vectorize + Workers AI) and fuse it with the keyword results. */
  hybrid?: HybridConfig;
  /**
   * Bucket key prefix that API keys limited to some indexes may `/ingest` from (default `staging/<index>/`). Such keys
   * may also re-ingest and write exports under `exports/<index>/`; keys for every index are not limited.
   */
  stagingPrefix?: string;
}

/** One D1 database (`d1: ['DB']`) or several D1 shards (`d1: ['SHARD_0', 'SHARD_1', …]`). */
export interface D1IndexConfig extends BaseIndexConfig {
  backend: 'd1';
  /** D1 binding names, in shard order. Never reorder or remove: routing is hash(id) mod N. */
  d1: string[];
  /** Table prefix inside each database (default: the index name). */
  table?: string;
  /** Read through D1 sessions (`withSession('first-unconstrained')`) so reads can use read replicas. */
  readReplicas?: boolean;
  sqlite?: SqliteTuning;
  /** Move shards to other databases, or reshard N → k × N, while serving (docs/sharding.md). */
  move?: MoveConfig;
}

/**
 * A new layout for a D1 index and how far the switch to it has gone. Shards whose binding (and table) is the same in
 * both layouts are not copied and not written twice.
 */
export interface MoveConfig {
  /** The new layout's D1 binding names, in shard order: as many as `d1` (moving shards) or a multiple (resharding). */
  d1: string[];
  /** Table prefix in the new databases (default: the index's). */
  table?: string;
  /** `off`: old layout only (copy jobs can run); `dual`: writes to both, reads from `readFrom`; `new`: new layout only. */
  mode: 'off' | 'dual' | 'new';
  /** Which layout answers reads in `dual` mode (default `old`). */
  readFrom?: 'old' | 'new';
}

/** N SQLite-backed Durable Objects of the `SearchShard` class. */
export interface DurableObjectIndexConfig extends BaseIndexConfig {
  backend: 'durable-object';
  /** Durable Object namespace binding (class `SearchShard`). */
  binding: string;
  /** Number of shards (each ≤ 10 GB). Never change it without resharding (docs/sharding.md). */
  shards: number;
  sqlite?: SqliteTuning;
}

/** An in-memory index loaded from a versioned snapshot in R2, built from NDJSON source objects. */
export interface MemoryIndexConfig extends BaseIndexConfig {
  backend: 'memory';
  /** R2 binding holding snapshots (`<index>/<version>/memory.json.gz`) and the `<index>/CURRENT` pointer. */
  bucket: string;
  /** R2 key prefix of the NDJSON (optionally .gz) source objects the snapshot is built from. */
  source: string;
}

/**
 * Immutable segments in R2 (`@edge-search/segments`) for 100M+ documents. Bulk loads are built offline
 * (`es-segments build --target https://<worker>/v1/indexes/<name>/store`); `POST /documents` adds small segments.
 */
export interface SegmentsIndexConfig extends BaseIndexConfig {
  backend: 'segments';
  /** R2 binding holding the index. */
  bucket: string;
  /** Key prefix of the index in the bucket (default: the index name). */
  prefix?: string;
  segments?: {
    /** Page size of ranged reads (default 64 KiB). */
    pageSize?: number;
    /** Bytes of pages one query may hold (default 16 MiB). */
    budget?: number;
    /** Isolate-wide page cache in bytes (default 16 MiB; 0 = off). */
    sharedCache?: number;
    /** Cache pages in the Workers Cache API (default true). */
    cacheApi?: boolean;
    /** Facet window, exact count limit, sorted scan limit, rank window (see SegmentsIndexOptions). */
    window?: number;
    countLimit?: number;
    sortScanLimit?: number;
    rankWindow?: number;
    /** Max documents per POST /documents (default 10,000). */
    maxWriteDocs?: number;
    /** Merges the cron may run inside the Worker, in live documents (default 200,000; bigger ones: CLI). */
    maxMergeDocs?: number;
  };
}

export type IndexConfig = D1IndexConfig | DurableObjectIndexConfig | MemoryIndexConfig | SegmentsIndexConfig;

export interface SearchWorkerConfig {
  indexes: Record<string, IndexConfig>;
  /** Origins allowed by CORS on search endpoints (default none; `['*']` for any). */
  corsOrigins?: string[];
  /** R2 binding for ingestion staging and exports. */
  bucket?: string;
  /** Queue producer binding for ingestion (without it, ingestion runs inline in the request). */
  queue?: string;
  /**
   * Largest request body the HTTP API reads, in bytes (default 10 MiB). Enforced while reading (Content-Length is
   * checked but not trusted); over it the request fails with 413. Bigger uploads: stage NDJSON in R2 and `/ingest`.
   */
  maxBodyBytes?: number;
  /** Run `refreshTerms()` / `refreshStats()` for every sqlite index on the cron trigger (default true). */
  maintenanceOnCron?: boolean;
  /**
   * Workers Rate Limiting bindings (`ratelimits` in wrangler config): `keys` counts every API key without its own
   * `rateLimit` (per key), `anonymous` counts searches of public indexes made without a key (per client IP).
   */
  rateLimits?: { keys?: string; anonymous?: string };
}

/** Environment the worker reads (beyond the bindings named in the config). */
export interface SearchWorkerEnv {
  /** Comma-separated admin API keys (read + write). */
  SEARCH_ADMIN_KEYS?: string;
  /** Comma-separated search-only API keys. */
  SEARCH_KEYS?: string;
  /** JSON array of scoped keys (indexes, operations, rate limit): see `ApiKeySpec`. */
  SEARCH_API_KEYS?: string;
  /** JSON {@link SearchWorkerConfig} (used by the ready-made worker entry). */
  SEARCH_CONFIG?: string;
  [binding: string]: unknown;
}

const SPACE = /^[a-z][a-z0-9_]{0,31}$/;
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;

/** Validates a config; throws with a precise message. */
export function checkConfig(c: SearchWorkerConfig): SearchWorkerConfig {
  if (!c || typeof c !== 'object' || !c.indexes) throw new Error('config needs "indexes"');
  if (c.maxBodyBytes !== undefined && !(Number.isSafeInteger(c.maxBodyBytes) && c.maxBodyBytes > 0))
    throw new Error('maxBodyBytes must be a positive integer');
  if (
    c.corsOrigins !== undefined &&
    !(Array.isArray(c.corsOrigins) && c.corsOrigins.every((o) => typeof o === 'string'))
  )
    throw new Error('corsOrigins must be an array of strings');
  for (const [name, ix] of Object.entries(c.indexes)) {
    if (!NAME.test(name)) throw new Error(`index name ${JSON.stringify(name)} must match ${String(NAME)}`);
    if (!ix || typeof ix !== 'object') throw new Error(`index ${name}: expected an object`);
    if (!ix.schema) throw new Error(`index ${name}: missing schema`);
    if (ix.stagingPrefix !== undefined && !(typeof ix.stagingPrefix === 'string' && ix.stagingPrefix.endsWith('/')))
      throw new Error(`index ${name}: stagingPrefix must be a string ending in "/"`);
    if (ix.cacheTtl !== undefined && !(Number.isFinite(ix.cacheTtl) && ix.cacheTtl >= 0))
      throw new Error(`index ${name}: cacheTtl must be a non-negative number`);
    if (ix.backend === 'd1' && (!Array.isArray(ix.d1) || !ix.d1.length))
      throw new Error(`index ${name}: d1 needs binding names`);
    if (ix.backend === 'durable-object' && (!ix.binding || !(Number.isInteger(ix.shards) && ix.shards >= 1)))
      throw new Error(`index ${name}: durable-object needs binding and shards ≥ 1`);
    if (ix.backend === 'memory' && (!ix.bucket || typeof ix.source !== 'string'))
      throw new Error(`index ${name}: memory needs bucket and source`);
    if (ix.backend === 'segments' && !ix.bucket) throw new Error(`index ${name}: segments needs bucket`);
    if (!['d1', 'durable-object', 'memory', 'segments'].includes(ix.backend))
      throw new Error(`index ${name}: unknown backend`);
    const mv = (ix as { move?: MoveConfig }).move;
    if (mv) {
      if (ix.backend !== 'd1') throw new Error(`index ${name}: move needs the d1 backend`);
      if (!Array.isArray(mv.d1) || !mv.d1.length) throw new Error(`index ${name}: move.d1 needs binding names`);
      if (mv.d1.length % ix.d1.length)
        throw new Error(
          `index ${name}: move.d1 must have as many shards as d1 or a multiple (fewer shards: export to R2 and ingest)`,
        );
      if (!['off', 'dual', 'new'].includes(mv.mode))
        throw new Error(`index ${name}: move.mode must be off, dual or new`);
      if (mv.readFrom !== undefined && !['old', 'new'].includes(mv.readFrom))
        throw new Error(`index ${name}: move.readFrom must be old or new`);
    }
    if (ix.hybrid) {
      if (!Array.isArray(ix.hybrid.spaces) || !ix.hybrid.spaces.length)
        throw new Error(`index ${name}: hybrid needs at least one space`);
      const seen = new Set<string>();
      for (const s of ix.hybrid.spaces) {
        if (!s.name || !s.vectorize || (!s.ai && !s.vectorField))
          throw new Error(`index ${name}: hybrid space needs name, vectorize and ai or vectorField`);
        if (!SPACE.test(s.name) || s.name === 'keyword')
          throw new Error(`index ${name}: invalid hybrid space name ${JSON.stringify(s.name)}`);
        if (seen.has(s.name)) throw new Error(`index ${name}: duplicate hybrid space ${s.name}`);
        seen.add(s.name);
      }
    }
  }
  return c;
}
