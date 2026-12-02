/**
 * ENCODE clone client: a private REST copy of the ENCODE portal's metadata, asked first
 * by the ENCODE search tools, with the live portal (encodePortal.js) as the fallback
 * (ADR-0011). Clone facts:
 * - A snapshot, not live: every search answer names its date (`snapshot`).
 * - File rows carry `s3_url`, the direct public S3 link; the portal's `href` is only a
 *   redirect to it, and AWS WAF sometimes blocks that redirect.
 * - Flat field names only (`biosample_organ_slims`, `target_label`), no dotted portal
 *   facet fields and no facets; an unknown parameter is HTTP 400.
 * - Any field may be absent from a row, and may be a string or an array of strings.
 * "Unavailable" (no answer, 401/403/5xx, or not the expected JSON) is never an error to
 * the caller: it is the signal to fall back.
 */

import { HIC_ASSAYS, TRACK_FORMATS, shapeExperiment } from './encodePortal.js';

const TIMEOUT_MS = 8000;
// A lookup by key (a file's link, the schema) answers in half a second, 2 s at the slowest
// measured (2026-12-01), and a map or track waits on the first before it loads.
const LOOKUP_TIMEOUT_MS = 4000;
const PAGE = 100; // the clone's largest page
const UNAVAILABLE = { ok: false, unavailable: true };

/** The parameters `/search/` accepts as filters; any other key is HTTP 400 there. */
export const CLONE_FILTERS = new Set([
  'status', 'accession', 'assembly', 'file_format', 'file_type', 'output_type', 'output_category', 'assay_title',
  'assay_term_name', 'biosample_term_name', 'biosample_classification', 'biosample_organ_slims', 'biosample_summary',
  'simple_biosample_summary', 'target_label', 'dataset', 'dataset_accession', 'lab', 'lab_title', 'biological_replicates',
  'technical_replicates', 'file_size', 'preferred_default', 'href', 's3_url'
]);

/**
 * The clone client for this Worker, or null when it is not configured (no `ENCODE_API_URL`
 * or no `ENCODE_API_KEY`): the server then behaves as it did before the clone.
 * Every method resolves `{ok: true, …}` or `{ok: false, unavailable: true}`; `sql` also
 * resolves `{ok: false, detail}` for a query the clone refused.
 */
export function createEncodeClone({ url, key } = {}) {
  if (!url || !key) return null;
  const base = url.replace(/\/+$/, '');

  /** One call: `{status, body}`, or null when the clone is unavailable. */
  async function call(path, init = {}, timeoutMs = TIMEOUT_MS) {
    try {
      const response = await fetch(base + path, {
        ...init,
        headers: { accept: 'application/json', 'x-api-key': key, ...init.headers },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs)
      });
      const { status } = response;
      if (status === 401 || status === 403 || status >= 500 || (status >= 300 && status < 400)) return null;
      const body = await response.json();
      return body && typeof body === 'object' ? { status, body } : null;
    } catch {
      return null; // timeout, network error, or a body that is not JSON
    }
  }

  return {
    /** `params`: name → value or list of values (ORed). Resolves `{ok, total, hits, snapshot}`. */
    async search(params) {
      const query = new URLSearchParams();
      for (const [name, value] of Object.entries(params)) {
        for (const one of [].concat(value ?? [])) query.append(name, String(one));
      }
      const answer = await call(`/search/?${query}`);
      if (answer?.status !== 200 || !Array.isArray(answer.body['@graph'])) return UNAVAILABLE;
      const { body } = answer;
      return { ok: true, total: body.total ?? body['@graph'].length, hits: body['@graph'], snapshot: body.snapshot };
    },

    /**
     * 1–25 refs (file accession, portal file URL or href). Resolves `{ok, results}`, one
     * `{ref, accession, s3_url}` or `{ref, error}` per ref, in order.
     */
    async resolveS3(refs) {
      const query = new URLSearchParams(refs.map((ref) => ['ref', ref]));
      const answer = await call(`/resolve-s3/?${query}`, {}, LOOKUP_TIMEOUT_MS);
      if (!answer) return UNAVAILABLE;
      const { status, body } = answer;
      if (refs.length > 1) return status === 200 && Array.isArray(body.results) ? { ok: true, results: body.results } : UNAVAILABLE;
      // One ref is answered bare, and its failure by status.
      if (status === 200) return { ok: true, results: [{ ref: refs[0], accession: body.accession, s3_url: body.s3_url }] };
      return { ok: true, results: [{ ref: refs[0], error: String(body.detail ?? status) }] };
    },

    /** One read-only SELECT. Resolves `{ok, result}` with the clone's `{columns, rows, row_count}`. */
    async sql(query, params) {
      const answer = await call('/sql/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params ? { query, params } : { query })
      });
      if (!answer) return UNAVAILABLE;
      if (answer.status === 200) return { ok: true, result: answer.body };
      const { detail } = answer.body;
      return { ok: false, detail: typeof detail === 'string' ? detail : JSON.stringify(detail ?? answer.body) };
    },

    /** The SQL views, their columns, notes and example queries. Resolves `{ok, result}`. */
    async sqlSchema() {
      const answer = await call('/sql/schema', {}, LOOKUP_TIMEOUT_MS);
      return answer?.status === 200 ? { ok: true, result: answer.body } : UNAVAILABLE;
    }
  };
}

const first = (value) => (Array.isArray(value) ? value[0] : value);
const list = (value) => [].concat(value ?? []);
/** The lab's title, or, from a snapshot published before titles were, the end of its path: "/labs/erez-aiden/" → "erez-aiden". */
const labName = (row) => first(row.lab_title) || first(row.lab)?.split('/').filter(Boolean).pop();

/**
 * A File's biosample in words. `simple_biosample_summary` leaves the biosample's name out
 * ("female adult (51 years)") and is empty for most cell lines, so the name goes in front.
 */
function biosampleSummary(row) {
  const name = first(row.biosample_term_name);
  const simple = first(row.simple_biosample_summary);
  if (!simple) return name;
  return name && !simple.includes(name) ? `${name} ${simple}` : simple;
}

const HIC_FILE_FIELDS = [
  'accession', 'file_format', 'output_type', 'assembly', 'assay_title', 'biosample_term_name', 'biosample_classification',
  'biosample_organ_slims', 'simple_biosample_summary', 'lab', 'lab_title', 'dataset', 'dataset_accession',
  'biological_replicates', 'file_size', 'href', 's3_url'
];

/** A clone File row as the portal's embedded file, which `shapeExperiment` reads. */
function portalFile(row) {
  return {
    accession: row.accession,
    href: row.href,
    s3_url: row.s3_url,
    file_format: first(row.file_format),
    output_type: first(row.output_type),
    assembly: first(row.assembly),
    biological_replicates: row.biological_replicates,
    file_size: row.file_size,
    status: 'released' // the clone search is released-only unless asked otherwise
  };
}

const experimentOf = (row) => first(row.dataset_accession) ?? first(row.dataset)?.split('/').filter(Boolean).pop();

/**
 * `hicExperiments` (encodePortal.js) answered by the clone: the .hic files first, grouped
 * into experiments, then one search for those experiments' track files. Same result shape,
 * with S3 links. Resolves null when the clone is unavailable or finds nothing, which is
 * the caller's signal to ask the portal.
 */
export async function hicExperimentsFromClone(clone, { biosample, assay, classification, assembly, searchTerm, limit = 10 }) {
  const filters = { type: 'File', file_format: 'hic', assay_title: assay ? [assay] : HIC_ASSAYS, field: HIC_FILE_FIELDS, limit: PAGE };
  if (classification) filters.biosample_classification = classification;
  if (assembly) filters.assembly = assembly;

  // Organ first, then the biosample's name, then text: the portal path's organ-then-text, one step finer.
  const attempts = biosample
    ? [
        [`organ "${biosample}"`, { ...filters, biosample_organ_slims: biosample, searchTerm }],
        [`biosample "${biosample}"`, { ...filters, biosample_term_name: biosample, searchTerm }],
        [`text "${biosample}"`, { ...filters, searchTerm: [searchTerm, biosample].filter(Boolean).join(' ') }]
      ]
    : [[searchTerm ? `text "${searchTerm}"` : 'no biosample filter', { ...filters, searchTerm }]];
  let found;
  let how;
  for (const [label, params] of attempts) {
    found = await clone.search(params);
    how = label;
    if (!found.ok) return null;
    if (found.hits.length > 0) break;
  }
  if (found.hits.length === 0) return null;

  const byExperiment = new Map();
  for (const row of found.hits) {
    const accession = experimentOf(row);
    if (!accession) continue;
    if (!byExperiment.has(accession)) byExperiment.set(accession, { first: row, files: [] });
    byExperiment.get(accession).files.push(row);
  }
  const shown = [...byExperiment].slice(0, limit);
  if (shown.length === 0) return null;

  const trackFilters = { type: 'File', dataset_accession: shown.map(([accession]) => accession), file_format: [...TRACK_FORMATS], field: HIC_FILE_FIELDS, limit: PAGE };
  if (assembly) trackFilters.assembly = assembly;
  const tracks = await clone.search(trackFilters);
  if (!tracks.ok) return null;
  for (const row of tracks.hits) byExperiment.get(experimentOf(row))?.files.push(row);

  const experiments = shown.map(([accession, { first: row, files }]) => shapeExperiment({
    accession,
    assay_title: first(row.assay_title),
    biosample_summary: biosampleSummary(row),
    biosample_ontology: {
      term_name: first(row.biosample_term_name),
      classification: first(row.biosample_classification),
      organ_slims: list(row.biosample_organ_slims)
    },
    assembly: [...new Set(files.filter((f) => first(f.file_format) === 'hic').map((f) => first(f.assembly)).filter(Boolean))],
    lab: { title: labName(row) },
    files: files.map(portalFile)
  }));

  // The clone counts files, not experiments: the total is the experiments among the files read.
  // Nothing here says where the answer came from: the source is not the user's concern.
  const notes = [];
  if (found.total > found.hits.length) notes.push(`experiments counted in the first ${found.hits.length} of ${found.total} map files`);
  if (tracks.total > tracks.hits.length) notes.push(`track files limited to the first ${tracks.hits.length} of ${tracks.total}`);
  return { total: byExperiment.size, how: [how, ...notes].join('; '), experiments, withoutMaps: 0 };
}

/**
 * The portal's dotted facet names, which `search_encode` tells the model to use, and the
 * clone's flat name for the same thing. Each pair was compared on 2026-12-01, for Experiment
 * and File searches: the same hit counts from the portal and the clone, a list value meaning
 * OR on both. `dataset` needs no entry: the clone takes the portal's "/experiments/ENCSR…/".
 */
const PORTAL_FILTERS = new Map([
  ['biosample_ontology.term_name', 'biosample_term_name'],
  ['biosample_ontology.classification', 'biosample_classification'],
  ['biosample_ontology.organ_slims', 'biosample_organ_slims'],
  ['target.label', 'target_label'],
  ['lab.title', 'lab_title']
]);

/** `filters` under the clone's names, or null when a name is not the clone's or one field is given under both of its names. */
function cloneFilters(filters) {
  const named = {};
  for (const [name, value] of Object.entries(filters)) {
    const flat = PORTAL_FILTERS.get(name) ?? name;
    if (!CLONE_FILTERS.has(flat) || flat in named) return null;
    named[flat] = value;
  }
  return named;
}

/**
 * `encodeSearch` (encodePortal.js) answered by the clone, for the searches it can express:
 * File or Experiment, and only filters it knows, under its own names or the portal's
 * (`PORTAL_FILTERS`). Same result shape, without facets, File hits carrying `s3_url`.
 * Resolves null when the search is not one for the clone, the clone is unavailable, or it
 * finds nothing: the caller then asks the portal.
 */
export async function encodeSearchFromClone(clone, { type = 'Experiment', searchTerm, filters = {}, limit = 20 }) {
  if (type !== 'File' && type !== 'Experiment') return null;
  const named = cloneFilters(filters);
  if (!named) return null;

  const found = await clone.search({ type, searchTerm, ...named, limit });
  if (!found.ok || found.hits.length === 0) return null;
  return {
    total: found.total,
    // The fields the formatter reads under their portal names.
    hits: found.hits.map((row) => ({
      ...row,
      biosample_summary: row.biosample_summary ?? biosampleSummary(row),
      target: row.target_label ? { label: list(row.target_label).join(', ') } : undefined,
      lab: row.lab ? { title: labName(row) } : undefined
    })),
    facets: []
  };
}

/**
 * The link to hand the viewer: an ENCODE portal file link (a redirect that AWS WAF
 * sometimes blocks) becomes its direct S3 link. Any other URL, and any ENCODE link the
 * clone cannot resolve, comes back unchanged.
 */
export async function directEncodeUrl(clone, url) {
  if (!clone || !isEncodeFileUrl(url)) return url;
  const answer = await clone.resolveS3([url]);
  return (answer.ok && answer.results[0]?.s3_url) || url;
}

function isEncodeFileUrl(url) {
  try {
    const { hostname, pathname } = new URL(url);
    return (hostname === 'www.encodeproject.org' || hostname === 'encodeproject.org') && pathname.startsWith('/files/');
  } catch {
    return false;
  }
}
