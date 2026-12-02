# The ENCODE clone is asked first; the page gets S3 links

The ENCODE tools searched the live portal and handed the page links of the form `https://www.encodeproject.org/files/ENCFF…/@@download/ENCFF….hic`. Those are redirects to S3 that AWS WAF sometimes blocks, and the portal itself is sometimes slow or blocked. A private clone of the ENCODE metadata (a REST API at `ENCODE_API_URL`, key in the secret `ENCODE_API_KEY`) answers the same searches and carries each file's direct public S3 link, `s3_url`.

With the key set:
- `search_encode_hic` and `search_encode` ask the clone first (`src/search/encodeClone.js`) and reply in the same format, with `s3_url` as the link of every file that has one. The portal (`src/search/encodePortal.js`) is the fallback, run unchanged when the clone is unavailable (no answer in 8 s, 401/403/5xx, an answer that cannot be read) or finds nothing. `search_encode` goes straight to the portal for a type other than File or Experiment and for any filter the clone does not have (the portal's dotted facet fields).
- `load_map`, `load_control_map` and `load_track` swap an ENCODE file link (`…encodeproject.org/files/…`) for its S3 link before the command is sent, so links from the catalogs, the portal fallback or the user are covered too. A link the clone cannot resolve goes through unchanged.
- A new tool, `query_encode`, runs read-only SQL on the clone for research the search tools cannot answer (counts, breakdowns, joins), and returns the schema when called with no query.

Without the key the client is not built: the tools use the portal only, the load tools send the URL they were given, and `query_encode` is not registered. `search_map_catalogs` and the catalogs are untouched.

Rejected:
- **Replace the portal with the clone:** the clone is a snapshot and a second service; when it is down or behind, the portal still answers.
- **Rewrite links only in the search replies:** links also reach the load tools from the catalogs, from earlier replies and from the user; resolving at load covers every source in one place.
- **A separate set of clone tools:** the model would have to choose between two searches for the same question; the existing names, titles, descriptions and schemas stay as they are.

Consequences:
- The clone is a snapshot: a file released after its date is found only by the fallback, which runs on zero hits, not when the clone answers with older results. The clone replies name the snapshot date.
- No facets on the clone path: `search_encode` answered by the clone ends with an empty facet list. A search with portal facet fields in `filters` still gets them, from the portal.
- The clone counts files, not experiments: `search_encode_hic` reads at most 100 map files and reports the experiments among them, and says so when there were more.
- The clone knows a lab by its path, so a clone reply shows `erez-aiden` where the portal shows `Erez Aiden, BCM`, and has no experiment description.
- The tool list depends on configuration: `query_encode` is listed only with the key. `test/fixtures/prototype-tools.json` records the list without it; a test pins the keyed list as that plus `query_encode`.
- Juicebot production shares this code and is unchanged until `ENCODE_API_KEY` is set for `[env.prod]`.
