/**
 * Search pipeline seam: query in, ranked maps and formatted text out.
 * Exercises the moved modules (queryExpander → mapFilter → resultFormatter)
 * without network, and parses rows copied from the live igv-data catalogs
 * through the catalog column lists.
 */
import { describe, test, expect, afterEach, vi } from 'vitest';
import { getDataSource } from '../src/search/dataSourceConfigs.js';
import { parseDataSource } from '../src/search/dataParsers.js';
import encodeTsv from './fixtures/encode-hic.txt?raw';
import fourdnTsv from './fixtures/4dn-hic.txt?raw';
import { expandQuery } from '../src/search/queryExpander.js';
import { filterMaps } from '../src/search/mapFilter.js';
import { formatSearchResults, formatSearchResultsJSON } from '../src/search/resultFormatter.js';
import { encodeSearchFromClone } from '../src/search/encodeClone.js';

const maps = [
  { source: '4dn', name: 'GM12878 in situ Hi-C', url: 'https://example.org/gm12878.hic',
    metadata: { organism: 'human', assembly: 'hg38', cellType: 'GM12878' } },
  { source: 'encode', name: 'mESC Hi-C', url: 'https://example.org/mesc.hic',
    metadata: { organism: 'mouse', assembly: 'mm10', cellType: 'ES-E14' } },
];

describe('search pipeline', () => {
  test('expandQuery adds genome synonyms and keeps the original term', () => {
    const terms = expandQuery('human');
    expect(terms).toContain('human');
    expect(terms).toContain('hg38');
  });

  test('filterMaps returns every map for an empty query', () => {
    expect(filterMaps(maps, '')).toEqual(maps);
  });

  test('filterMaps matches through a synonym (grch38 → hg38) and drops the rest', () => {
    const hits = filterMaps(maps, 'grch38');
    expect(hits.map(m => m.name)).toEqual(['GM12878 in situ Hi-C']);
  });

  test('formatSearchResults lists hits in rank order with their source', () => {
    const text = formatSearchResults(filterMaps(maps, 'mouse'), 'mouse');
    expect(text).toMatch(/1 \| encode \| mESC Hi-C/);
  });

  test('formatSearchResultsJSON returns one entry per map', () => {
    const json = formatSearchResultsJSON(maps);
    expect(JSON.parse(json)).toHaveLength(2);
  });
});

/** Serve `tsv` for the catalog fetch, parse it, and report which URL was fetched. */
async function parseFixture(sourceId, tsv) {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(tsv));
  const maps = await parseDataSource(sourceId, false);
  return { maps, fetched: fetchSpy.mock.calls[0][0] };
}

describe('the igv-data catalogs', () => {
  afterEach(() => vi.restoreAllMocks());

  test.each([
    ['encode', encodeTsv, 'https://raw.githubusercontent.com/igvteam/igv-data/main/data/encode/hic.txt'],
    ['4dn', fourdnTsv, 'https://raw.githubusercontent.com/igvteam/igv-data/main/data/4dn/4dn_hic.txt'],
  ])('%s: every catalog column is in the live TSV header, and the catalog URL is fetched', async (sourceId, tsv, url) => {
    const config = getDataSource(sourceId);
    const header = tsv.split('\n')[0].split('\t');
    expect(config.columns.filter((c) => !header.includes(c))).toEqual([]);
    expect(header).toContain(typeof config.urlColumn === 'string' ? config.urlColumn : header[config.urlColumn]);
    expect(header).toContain(config.nameColumn);
    expect((await parseFixture(sourceId, tsv)).fetched).toBe(url);
  });

  test('an ENCODE row parses to an absolute URL, its Description as name, and enriched metadata', async () => {
    const [map] = (await parseFixture('encode', encodeTsv)).maps;
    expect(map).toMatchObject({
      source: 'encode',
      url: 'https://www.encodeproject.org/files/ENCFF706SFK/@@download/ENCFF706SFK.hic',
      name: 'HMEC dilution Hi-C',
      metadata: {
        Assembly: 'hg19', Biosample: 'Homo sapiens mammary epithelial cell female',
        Lab: 'Erez Aiden, Baylor', Accession: 'ENCFF706SFK', Experiment: 'ENCSR080ODG',
        _species: 'human', _normalizedAssembly: 'GRCh37',
      },
    });
  });

  test('a 4DN row parses to its url column, its Dataset as name, and enriched metadata', async () => {
    const [map] = (await parseFixture('4dn', fourdnTsv)).maps;
    expect(map).toMatchObject({
      source: '4dn',
      url: 'https://4dn-open-data-public.s3.amazonaws.com/fourfront-webprod/wfoutput/3be17688-cbce-4ef9-9b94-8571c20a858e/4DNFI916JQ1Y.hic',
      name: 'Hi-C on mouse cerebellar granule neurons',
      metadata: {
        Project: '4DN', Assembly: 'GRCm38', Biosource: 'cerebellar granule neuron - 14 days old',
        Assay: 'MboI', Replicate: 'merged replicates', Lab: 'Tomoko Yamada, NW',
        Accession: '4DNFI916JQ1Y', Experiment: 'DNESDADW6RV', _normalizedAssembly: 'GRCm38',
      },
    });
  });

  test('parsed catalog rows are searchable by column values, best match first', async () => {
    const { maps } = await parseFixture('encode', encodeTsv);
    expect(filterMaps(maps, 'HMEC')[0].metadata.Accession).toBe('ENCFF706SFK');
  });
});

describe('encodeSearchFromClone filter names', () => {
  const hit = { accession: 'ENCSR000DZN', lab: '/labs/michael-snyder/' };
  const cloneFinding = () => ({ search: vi.fn(async () => ({ ok: true, hits: [hit], total: 1, snapshot: '2026-11-06' })) });
  const DOTTED = [
    ['biosample_ontology.term_name', 'biosample_term_name'],
    ['biosample_ontology.classification', 'biosample_classification'],
    ['biosample_ontology.organ_slims', 'biosample_organ_slims'],
    ['target.label', 'target_label'],
    ['lab.title', 'lab_title'],
  ];

  test.each(DOTTED)('the portal name %s reaches the clone as %s, one value or a list', async (dotted, flat) => {
    for (const value of ['one', ['one', 'two']]) {
      const clone = cloneFinding();

      const found = await encodeSearchFromClone(clone, { type: 'File', filters: { [dotted]: value } });

      expect(found.total).toBe(1);
      expect(clone.search).toHaveBeenCalledWith({ type: 'File', searchTerm: undefined, [flat]: value, limit: 20 });
    }
  });

  test('portal names, the clone\'s own names and names both share go to the clone together', async () => {
    const clone = cloneFinding();

    await encodeSearchFromClone(clone, {
      type: 'Experiment', searchTerm: 'heart', limit: 5,
      filters: { 'target.label': ['CTCF', 'POLR2A'], biosample_term_name: 'K562', assay_title: 'TF ChIP-seq', dataset: '/experiments/ENCSR000AKO/' }
    });

    expect(clone.search).toHaveBeenCalledWith({
      type: 'Experiment', searchTerm: 'heart', limit: 5,
      target_label: ['CTCF', 'POLR2A'], biosample_term_name: 'K562', assay_title: 'TF ChIP-seq', dataset: '/experiments/ENCSR000AKO/'
    });
  });

  test.each([
    ['one field under both its portal name and the clone\'s', { 'target.label': 'CTCF', target_label: 'POLR2A' }],
    ['a name that is neither the clone\'s nor a known portal name', { assay_title: 'TF ChIP-seq', 'replicates.library.biosample.donor.organism.scientific_name': 'Homo sapiens' }],
  ])('%s is not a search for the clone: null, and the clone is not asked', async (_, filters) => {
    const clone = cloneFinding();

    expect(await encodeSearchFromClone(clone, { filters })).toBeNull();
    expect(clone.search).not.toHaveBeenCalled();
  });
});
