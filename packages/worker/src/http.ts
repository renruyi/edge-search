/**
 * The HTTP API.
 *
 *   GET  /health
 *   GET  /v1/indexes                                   list configured indexes            (search key)
 *   GET  /v1/indexes/:name/search?q=…&limit=…          search (query-string form; near=lat,lng,km; boost=0)
 *   POST /v1/indexes/:name/search        {SearchRequest}                                   (search key, or public)
 *   GET  /v1/indexes/:name/documents/:id               fetch one document                 (search key)
 *   POST /v1/indexes/:name/documents     [docs] | NDJSON   upsert                         (admin key)
 *   POST /v1/indexes/:name/documents/delete {ids: […]}     remove                         (admin key)
 *   GET  /v1/indexes/:name/stats                                                          (admin key)
 *   POST /v1/indexes/:name/ingest        {prefix} | {keys}  bulk load from R2 NDJSON      (write key)
 *   POST /v1/indexes/:name/export        {prefix?}          backup to R2 NDJSON.gz        (admin key)
 *   POST /v1/indexes/:name/maintenance   {terms?, facets?}  refresh typo vocab / facets   (admin key)
 *   POST /v1/indexes/:name/snapshot                         rebuild a memory snapshot     (admin key)
 *   POST /v1/indexes/:name/vectors?space=…  NDJSON {id, values}  write supplied vectors   (admin key, hybrid)
 *   POST /v1/indexes/:name/vectors/backfill {cursor?, maxDocs?, spaces?}  embed stored docs (admin key, hybrid)
 *   GET  /v1/indexes/:name/vectors/status                   Vectorize describe() per space (admin key, hybrid)
 *   GET  /v1/indexes/:name/move                             shard-move layout, mode and counts (admin key)
 *   POST /v1/indexes/:name/move/:op  {cursor?, pair?, budgetMs?, pageSize?, queue?}  op = copy | reconcile | verify |
 *        prune: one bounded chunk, returns `cursor` until done                   (admin key, see move.ts)
 *   POST /v1/indexes/:name/move/sample {n?} · /move/compare {requests, topN?}    spot checks (admin key)
 *   *    /v1/indexes/:name/store/…                          segments: object store for offline builds (admin key)
 *
 * Auth: `Authorization: Bearer <key>`. Keys come from the SEARCH_ADMIN_KEYS / SEARCH_KEYS secrets (comma-separated) and
 * SEARCH_API_KEYS (scoped keys with rate limits, see auth.ts).
 * Errors: `{"error": {"code", "message"}}` with a 4xx / 5xx status.
 *
 * @module
 */
import {
  limitBytes,
  readBounded,
  readNdjson,
  SearchError,
  type BlobStore,
  type Doc,
  type SearchRequest,
  type SortKey,
} from '@edge-search/core';
import type { HybridSearchRequest } from '@edge-search/hybrid';
import type { IndexConfig, SearchWorkerConfig, SearchWorkerEnv } from './config.js';
import { enqueue, exportIndex, ingestObject, listObjects, type QueueLike } from './ingest.js';
import { currentKey, forget, openConfigured } from './open.js';
import { backfillChunk, writeVectorStream, type BackfillOptions } from './vectors.js';
import { moveCompare, moveSample, moveStatus, moveStep, type MoveJobOptions } from './move.js';
import type { MoveOp } from '@edge-search/sqlite';
import { AuthError, authenticate, authorize, canSee, rateLimit, type Operation, type Principal } from './auth.js';
import { handleStoreRequest, type R2Multipart } from '@edge-search/segments';

const STATUS: Record<string, number> = {
  invalid_request: 400,
  not_filterable: 400,
  not_sortable: 400,
  not_facetable: 400,
  invalid_cursor: 400,
  invalid_schema: 500,
  schema_mismatch: 409,
  too_large: 413,
  backend_error: 502,
};

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Default request body limit (`maxBodyBytes`): 10 MiB. Larger uploads go through R2 + `/ingest`. */
export const DEFAULT_MAX_BODY = 10 * 1024 * 1024;

export interface HttpContext {
  waitUntil(p: Promise<unknown>): void;
}

export async function handleHttp(
  req: Request,
  env: SearchWorkerEnv,
  ctx: HttpContext,
  config: SearchWorkerConfig,
): Promise<Response> {
  const url = new URL(req.url);
  const cors = corsHeaders(req, config);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  try {
    const res = await route(req, url, env, ctx, config);
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  } catch (e) {
    const { status, code, message } = toError(e);
    if (status >= 500) console.error('edge-search', req.method, url.pathname, e);
    return json({ error: { code, message } }, status, cors);
  }
}

function toError(e: unknown): { status: number; code: string; message: string } {
  if (e instanceof HttpError || e instanceof AuthError) return { status: e.status, code: e.code, message: e.message };
  if (e instanceof SearchError) return { status: STATUS[e.code] ?? 500, code: e.code, message: e.message };
  return { status: 500, code: 'internal', message: 'internal error' };
}

async function route(
  req: Request,
  url: URL,
  env: SearchWorkerEnv,
  ctx: HttpContext,
  config: SearchWorkerConfig,
): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (path === '/health' || path === '/') return json({ ok: true, service: 'edge-search' });
  const who = await authenticate(req, env);
  // Scope check, then one count against the caller's rate limit.
  const need = async (op: Operation, index?: string) => rateLimit(authorize(who, op, index), req, env, config);
  if (path === '/v1/indexes' && req.method === 'GET') {
    await need('read');
    return json({
      indexes: Object.entries(config.indexes)
        .filter(([name]) => canSee(who!, name))
        .map(([name, c]) => ({ name, backend: c.backend, schema: c.schema })),
    });
  }
  const m = /^\/v1\/indexes\/([A-Za-z][A-Za-z0-9_]*)(\/.*)?$/.exec(path);
  if (!m) throw new HttpError(404, 'not_found', 'no such route');
  const name = m[1]!;
  const rest = m[2] ?? '';
  const ixConfig = config.indexes[name];
  if (!ixConfig) throw new HttpError(404, 'unknown_index', `no index named ${name}`);
  const open = () => openConfigured(env, name, ixConfig);

  if (rest === '/search') {
    if (!ixConfig.public || (who && authorizes(who, name))) await need('read', name);
    else await rateLimit(null, req, env, config); // anonymous search of a public index
    if (req.method === 'GET') {
      const sreq = searchFromQuery(url.searchParams);
      const ttl = ixConfig.cacheTtl ?? 0;
      const cache = ttl > 0 && typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null;
      const cacheKey = new Request(url.toString(), { method: 'GET' });
      if (cache) {
        const hit = await cache.match(cacheKey);
        if (hit) return new Response(hit.body, hit);
      }
      const res = json(await (await open()).index.search(sreq));
      if (cache) {
        res.headers.set('cache-control', `public, max-age=${ttl}`);
        ctx.waitUntil(cache.put(cacheKey, res.clone()));
      }
      return res;
    }
    if (req.method === 'POST')
      return json(await (await open()).index.search(await body<SearchRequest>(req, maxBody(config))));
    throw new HttpError(405, 'method_not_allowed', 'use GET or POST');
  }

  const doc = /^\/documents\/(.+)$/.exec(rest);
  if (doc && req.method === 'GET' && doc[1] !== 'delete') {
    await need('read', name);
    let id: string;
    try {
      id = decodeURIComponent(doc[1]!);
    } catch {
      throw new HttpError(400, 'invalid_request', 'document id is not valid percent-encoding');
    }
    const [d] = await (await open()).index.get([id]);
    if (!d) throw new HttpError(404, 'not_found', 'no such document');
    return json(d);
  }

  await need(WRITE_ROUTES.has(rest) ? 'write' : 'admin', name);
  if (rest === '/documents' && req.method === 'POST') {
    const ix = await open();
    if (ixConfig.backend === 'memory')
      throw new HttpError(
        405,
        'read_only',
        'memory indexes are built from their R2 source; update it and POST /snapshot',
      );
    const docs = await documents(req, maxBody(config));
    return json(await ix.index.upsert(docs));
  }
  if (rest === '/documents/delete' && req.method === 'POST') {
    const { ids } = await body<{ ids: string[] }>(req, maxBody(config));
    if (!Array.isArray(ids)) throw new HttpError(400, 'invalid_request', 'body needs ids: string[]');
    return json(await (await open()).index.remove(ids.map(String)));
  }
  if (rest.startsWith('/store/') && ixConfig.backend === 'segments') {
    const prefix = `${ixConfig.prefix ?? name}/`;
    const r = await handleStoreRequest(req, rest.slice('/store'.length), env[ixConfig.bucket] as R2Multipart, (k) =>
      k.startsWith(prefix),
    );
    if (r) {
      forget(name);
      return r;
    }
    throw new HttpError(404, 'not_found', 'no such store route');
  }
  if (rest === '/stats' && req.method === 'GET') return json(await (await open()).stats());
  if (rest === '/maintenance' && req.method === 'POST') {
    const what = await body<{ terms?: boolean; facets?: boolean }>(req, maxBody(config)).catch(() => ({}));
    const w = Object.keys(what).length ? what : { terms: true, facets: true };
    return json({ result: await (await open()).maintain(w) });
  }
  if (rest === '/ingest' && req.method === 'POST') {
    const o = await body<{ prefix?: string; keys?: string[] }>(req, maxBody(config));
    if (o.prefix !== undefined && typeof o.prefix !== 'string')
      throw new HttpError(400, 'invalid_request', 'prefix must be a string');
    if (o.keys !== undefined && !(Array.isArray(o.keys) && o.keys.every((k) => typeof k === 'string')))
      throw new HttpError(400, 'invalid_request', 'keys must be an array of strings');
    const scope = bucketScope(who, name, ixConfig);
    if (scope && !(o.keys?.length ? o.keys : [o.prefix ?? '']).every((k) => inScope(k, scope)))
      throw new HttpError(403, 'forbidden', `this key may only ingest objects under ${scope.join(' or ')}`);
    const bucket = bucketOf(env, config);
    const keys = await listObjects(bucket, o);
    if (!keys.length) throw new HttpError(400, 'invalid_request', 'no .ndjson / .ndjson.gz objects found');
    const queue = config.queue ? (env[config.queue] as QueueLike | undefined) : undefined;
    if (queue) return json({ queued: await enqueue(queue, name, keys), keys: keys.length }, 202);
    const ix = await open();
    let docs = 0;
    let rowsWritten = 0;
    for (const k of keys) {
      const r = await ingestObject(bucket, k, ix);
      docs += r.docs;
      rowsWritten += r.rowsWritten;
    }
    return json({ ingested: docs, objects: keys.length, rowsWritten });
  }
  if (rest === '/export' && req.method === 'POST') {
    const o = await body<{ prefix?: string }>(req, maxBody(config)).catch(() => ({}) as { prefix?: string });
    if (o.prefix !== undefined && typeof o.prefix !== 'string')
      throw new HttpError(400, 'invalid_request', 'prefix must be a string');
    if (o.prefix !== undefined && bucketScope(who, name, ixConfig) && !o.prefix.startsWith(exportsOf(name)))
      throw new HttpError(403, 'forbidden', `this key may only export under ${exportsOf(name)}`);
    return json(await exportIndex(bucketOf(env, config), await open(), o));
  }
  if (rest.startsWith('/vectors')) {
    if (!ixConfig.hybrid) throw new HttpError(400, 'not_hybrid', `index ${name} has no hybrid configuration`);
    if (rest === '/vectors' && req.method === 'POST') {
      const space = url.searchParams.get('space');
      if (!space) throw new HttpError(400, 'invalid_request', 'pass ?space=<vector space>');
      const stream = limitedBody(req, maxBody(config)); // streamed in batches, never buffered whole
      if (!stream) throw new HttpError(400, 'invalid_request', 'body must be NDJSON {"id", "values"} lines');
      return json(await writeVectorStream(await open(), space, stream));
    }
    if (rest === '/vectors/backfill' && req.method === 'POST') {
      const o = await body<BackfillOptions>(req, maxBody(config)).catch(() => ({}) as BackfillOptions);
      const queue = config.queue ? (env[config.queue] as QueueLike | undefined) : undefined;
      if (queue) {
        await queue.sendBatch([
          { body: { index: name, backfill: { ...o, cursor: o.cursor ?? { shard: 0, after: 0 } } } },
        ]);
        return json({ queued: true }, 202);
      }
      return json(await backfillChunk(await open(), o));
    }
    if (rest === '/vectors/status' && req.method === 'GET') return json(await (await open()).hybrid!.vectorStatus());
  }
  if (rest === '/move' || rest.startsWith('/move/')) {
    if (rest === '/move' && req.method === 'GET') return json(await moveStatus(await open()));
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'use POST');
    const op = rest.slice('/move/'.length);
    if (op === 'sample') {
      const o = await body<{ n?: number }>(req, maxBody(config)).catch(() => ({}) as { n?: number });
      return json(await moveSample(await open(), o.n));
    }
    if (op === 'compare') {
      const o = await body<{ requests: SearchRequest[]; topN?: number }>(req, maxBody(config));
      return json(await moveCompare(await open(), o.requests, o.topN));
    }
    if (!MOVE_OPS.has(op)) throw new HttpError(404, 'not_found', 'move operations: copy, reconcile, verify, prune');
    const o = await body<MoveJobOptions & { queue?: boolean }>(req, maxBody(config)).catch(
      () => ({}) as MoveJobOptions & { queue?: boolean },
    );
    if (o.queue) {
      const queue = config.queue ? (env[config.queue] as QueueLike | undefined) : undefined;
      if (!queue) throw new HttpError(501, 'not_configured', 'no queue binding configured');
      await open(); // validates the move config before anything is queued
      const { queue: _q, ...move } = o;
      await queue.sendBatch([{ body: { index: name, move: { ...move, op: op as MoveOp } } }]);
      return json({ queued: true }, 202);
    }
    return json(await moveStep(await open(), op as MoveOp, o));
  }
  if (rest === '/snapshot' && req.method === 'POST') {
    if (ixConfig.backend !== 'memory')
      throw new HttpError(400, 'invalid_request', 'only memory indexes have snapshots');
    const bucket = env[ixConfig.bucket] as BlobStore;
    const version = String(Date.now());
    await bucket.put(currentKey(name), version);
    forget(name);
    return json({ version, docs: await (await open()).index.count() });
  }
  throw new HttpError(404, 'not_found', 'no such route');
}

const exportsOf = (name: string) => `exports/${name}/`;

/**
 * The bucket areas a key limited to some indexes may read for `/ingest` on index `name`: its staging prefix and its
 * exports. The bucket is shared by every index (snapshots, segments, staging), so without this a key for one index
 * could load — and then search — another index's objects, or overwrite them with an export. `null` = not limited (a
 * key for every index can already reach all of them).
 */
function bucketScope(who: Principal | null, name: string, ix: IndexConfig): string[] | null {
  if (!who?.indexes) return null;
  return [ix.stagingPrefix ?? `staging/${name}/`, exportsOf(name)];
}

const inScope = (key: string, scope: readonly string[]) => scope.some((p) => key.startsWith(p));

function bucketOf(env: SearchWorkerEnv, config: SearchWorkerConfig): BlobStore {
  const b = config.bucket ? (env[config.bucket] as BlobStore | undefined) : undefined;
  if (!b) throw new HttpError(501, 'not_configured', 'no R2 bucket configured for ingestion / exports');
  return b;
}

/** A key allowed to read this index is counted as itself on a public index too; other callers search anonymously. */
/** Routes of the `write` operation; every other route past this point is `admin`. */
const MOVE_OPS = new Set(['copy', 'reconcile', 'verify', 'prune']);

const WRITE_ROUTES = new Set(['/documents', '/documents/delete', '/ingest', '/vectors', '/vectors/backfill']);

const authorizes = (who: Principal, index: string) => who.ops.has('read') && canSee(who, index);

function corsHeaders(req: Request, config: SearchWorkerConfig): Record<string, string> {
  const origin = req.headers.get('origin');
  const allowed = config.corsOrigins ?? [];
  if (!origin || !allowed.length) return {};
  if (!allowed.includes('*') && !allowed.includes(origin)) return {};
  return {
    'access-control-allow-origin': allowed.includes('*') ? '*' : origin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-max-age': '86400',
    vary: 'Origin',
  };
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

const maxBody = (config: SearchWorkerConfig) => config.maxBodyBytes ?? DEFAULT_MAX_BODY;

const tooLarge = (max: number) =>
  new HttpError(413, 'too_large', `request body over ${max} bytes; stage large uploads in R2 and use /ingest`);

/**
 * The request body as a byte stream that errors with 413 once more than `max` bytes arrive. Content-Length is checked
 * first (early reject), but not trusted: the count is enforced on the bytes actually read.
 */
function limitedBody(req: Request, max: number): ReadableStream<Uint8Array> | null {
  const len = Number(req.headers.get('content-length') ?? 0);
  if (len > max) throw tooLarge(max);
  return req.body ? req.body.pipeThrough(limitBytes(max, tooLarge)) : null;
}

async function body<T>(req: Request, max: number): Promise<T> {
  const s = limitedBody(req, max);
  const bytes = s ? await readBounded(s, max, tooLarge) : new Uint8Array();
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new HttpError(400, 'invalid_json', 'request body must be JSON');
  }
  if (!v || typeof v !== 'object' || Array.isArray(v))
    throw new HttpError(400, 'invalid_request', 'request body must be a JSON object');
  return v as T;
}

/**
 * A JSON array of documents, or NDJSON (`content-type: application/x-ndjson`, parsed line by line as it arrives).
 * Either way at most `max` bytes are read.
 */
async function documents(req: Request, max: number): Promise<Doc[]> {
  const s = limitedBody(req, max);
  if (!s) throw new HttpError(400, 'invalid_json', 'body must be a JSON array of documents or NDJSON');
  const type = req.headers.get('content-type') ?? '';
  try {
    if (type.includes('ndjson')) {
      const docs: Doc[] = [];
      for await (const d of readNdjson<Doc>(s)) docs.push(d);
      return docs;
    }
    const v = JSON.parse(new TextDecoder().decode(await readBounded(s, max, tooLarge))) as unknown;
    if (!Array.isArray(v)) throw new Error('not an array');
    return v as Doc[];
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, 'invalid_json', 'body must be a JSON array of documents or NDJSON');
  }
}

/** `?q=…&limit=20&page=2&sort=salary:desc,posted&facets=state,company&filters={"state":"CA"}&fuzzy=0` */
export function searchFromQuery(p: URLSearchParams): HybridSearchRequest {
  const r: HybridSearchRequest = {};
  const num = (k: string) => {
    if (!p.has(k)) return undefined;
    const n = Number(p.get(k));
    if (Number.isNaN(n)) throw new HttpError(400, 'invalid_request', `${k} must be a number`);
    return n;
  };
  const bool = (k: string) => (p.has(k) ? !['0', 'false', 'no'].includes(p.get(k)!.toLowerCase()) : undefined);
  const list = (k: string) =>
    p.get(k)
      ? p
          .get(k)!
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
  if (p.has('q')) r.q = p.get('q')!;
  if (p.has('limit')) r.limit = num('limit');
  if (p.has('page')) r.page = num('page');
  if (p.has('cursor')) r.cursor = p.get('cursor')!;
  if (p.has('facetLimit')) r.facetLimit = num('facetLimit');
  const facets = list('facets');
  if (facets) r.facets = facets;
  const disjunctive = p.get('disjunctiveFacets');
  if (disjunctive) r.disjunctiveFacets = ['1', 'true', 'yes'].includes(disjunctive) || list('disjunctiveFacets')!;
  if (p.get('collapse'))
    r.collapse = { field: p.get('collapse')!, ...(p.has('collapseDepth') ? { depth: num('collapseDepth') } : {}) };
  const fields = p.has('fields') ? (list('fields') ?? []) : undefined;
  if (fields) r.fields = fields;
  const sort = list('sort');
  if (sort)
    r.sort = sort.map((s): SortKey => {
      const [field, dir] = s.split(':');
      return { field: field!, dir: dir === 'desc' ? 'desc' : 'asc' };
    });
  if (p.has('filters')) {
    try {
      r.filters = JSON.parse(p.get('filters')!) as SearchRequest['filters'];
    } catch {
      throw new HttpError(400, 'invalid_request', 'filters must be JSON');
    }
  }
  for (const k of ['fuzzy', 'prefix', 'highlight', 'matches'] as const) {
    const v = bool(k);
    if (v !== undefined) r[k] = v;
  }
  if (p.has('timeoutMs')) r.timeoutMs = num('timeoutMs');
  if (p.has('near')) {
    const [lat, lng, radiusKm] = p.get('near')!.split(',').map(Number);
    if (![lat, lng, radiusKm].every((x) => Number.isFinite(x)))
      throw new HttpError(400, 'invalid_request', 'near must be lat,lng,radiusKm');
    r.near = { lat: lat!, lng: lng!, radiusKm: radiusKm! };
  }
  if (p.has('boost') && ['0', 'false', 'no'].includes(p.get('boost')!.toLowerCase())) r.boost = false;
  // Hybrid indexes: hybrid=keyword|vector|hybrid (0 = keyword), weights=keyword:1,text:2, k=60, explain=1
  if (p.has('hybrid') || p.has('weights') || p.has('explain') || p.has('k')) {
    const mode = (p.get('hybrid') ?? 'hybrid').toLowerCase();
    if (['0', 'false', 'no', 'keyword'].includes(mode)) r.hybrid = false;
    else {
      if (mode !== 'hybrid' && mode !== 'vector')
        throw new HttpError(400, 'invalid_request', 'hybrid must be keyword, vector or hybrid');
      const h: NonNullable<Exclude<HybridSearchRequest['hybrid'], false>> = { mode };
      const weights = list('weights');
      if (weights)
        h.weights = Object.fromEntries(
          weights.map((w) => {
            const [n, v] = w.split(':');
            return [n!, Number(v)];
          }),
        );
      if (p.has('k')) h.k = num('k');
      if (bool('explain')) h.explain = true;
      r.hybrid = h;
    }
  }
  return r;
}
