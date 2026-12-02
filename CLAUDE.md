# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

AI control for the juicebox.js Hi-C contact map viewer, as a plug-in. Two packages in an npm-workspaces monorepo:

- `packages/remote` — `@aidenlab/juicebox-remote`, a browser library that attaches a juicebox.js viewer to a room on the server so an LLM can drive it and peers stay in sync.
- `packages/server` — the Cloudflare Worker MCP server (`/mcp`) plus a Durable Object per room (`/ws`). Deployed with wrangler, never published.

The viewer itself lives upstream in juicebox.js (4.12.0 and later carry the hooks the remote needs), and the hosting web page is juicebox-view (ADR-0010). Neither is vendored here. The design is `docs/design/ARCHITECTURE_V2.md`; decisions are in `docs/adr/`.

The pre-v2 prototype (Node `.mcpb` server, vendored viewer, Vite frontend) is preserved on branch `prototype` and tag `v1.1.0-prototype`. Do not port code from it without checking the design first.

## Commands

```bash
npm install                    # installs both workspaces

# Tests (vitest projects: `remote` and `scripts` (the release pin, against throwaway git repos) in Node; `server` inside workerd via
# @cloudflare/vitest-pool-workers, Worker + Durable Object from wrangler.toml)
npm test                       # watch
npm run test:run               # single run; green only on exit 0 (unhandled errors are reported apart from the test count)
npm run test:run -- packages/server/test/search.test.js   # one file
npm run test:run -- -t "substring of name"                # one test

# Server
npm run dev:server             # wrangler dev on :8787
(cd packages/server && npx wrangler deploy --env view-dev)   # the dev Worker, juicebox-view-mcp-dev.3dg.io
scripts/deploy-page.sh      # build ../juicebox-view → Pages juicebox-view-dev, juicebox-view-dev.pages.dev
scripts/deploy-dev.sh <page-repo> [branch-or-tag] [mcp-ref]   # the dev stack from your clone of juicebox-view at a branch or tag (default main) (+ its Worker at mcp-ref, default HEAD; WORKER=0 skips it)
scripts/deploy-prod.sh prod-YYYY-MM-DD   # Juicebot production from that juicebox-mcp tag, Page from viewer.pin (Worker juicebot-mcp + Pages juicebot-web)
scripts/deploy-view-prod.sh view-prod-YYYY-MM-DD   # geenee's Juicebox prod from that juicebox-mcp tag, Page from viewer.pin (Worker juicebox-view-mcp + Pages juicebox-view)
scripts/pin-viewer.sh [<ref>]   # write juicebox-view's <ref> (default origin/main) to viewer.pin; commit it as "pin juicebox-view to <sha>"
scripts/deploy-wizard.sh       # maintainer deploy + onboarding, interactive (login, secrets, clients); DEPLOY_ENV=view-dev (default), view-prod or prod
```

Server config lives in `packages/server/wrangler.toml` (`[vars]`: `BROWSER_URL`, `ALLOWED_ORIGINS` — the exact-match `Origin` allow-list for `/ws`). The top level names no route (it holds shared settings and the values `wrangler dev` and the tests read); every deploy names an env. Development runs on the **Juicebox dev** stack (`[env.view-dev]`: Worker `juicebox-view-mcp-dev` at juicebox-view-mcp-dev.3dg.io, page Pages `juicebox-view-dev` at juicebox-view-dev.pages.dev). **Production** (`[env.prod]`: Worker `juicebot-mcp` at juicebot-mcp.3dg.io, the URL the juicebot plugin uses; page Pages `juicebot-web` at juicebot.3dg.io, a name kept from when the page was juicebox-web) is deployed only by `scripts/deploy-prod.sh` from a `prod-YYYY-MM-DD` tag pushed on juicebox-mcp; rollback is the previous tag (tags up to `prod-2026-10-11.1` built juicebox-web: use the script from that tag). geenee's own **Juicebox prod** (`[env.view-prod]`: Worker `juicebox-view-mcp` at juicebox-view-mcp.3dg.io, page Pages `juicebox-view` at juicebox-view.pages.dev, no custom domain) is deployed only by `scripts/deploy-view-prod.sh` from a `view-prod-YYYY-MM-DD` tag on juicebox-mcp; it is apart from Juicebot production, and the prefixes keep a tag naming one release. Both production Pages are built from the juicebox-view commit in `viewer.pin` at the tag (`scripts/resolve-viewer.sh`; a tag without the file uses juicebox-view's tag of the same name, as releases did before #31); juicebox-view gets no release tags. Procedure: `docs/production-deployment.md`. "Juicebot" is the product name of the AI-enabled juicebox; the dev stack, shared by geenee and Juicebot, is named by the Deployment naming rule (`juicebox-view-…-dev`, aidenlab/geenee ADR 0004), so on purpose it shares no stem with production's `juicebot-*` names. The secret `SESSION_HMAC_SECRET` is set with `wrangler secret put` (locally in `packages/server/.dev.vars`, from `.dev.vars.example`); without `SESSION_HMAC_SECRET` the `x-openai-session` (ChatGPT) path fails rather than using a default key. The var `ENCODE_API_URL` names the ENCODE clone and the optional secret `ENCODE_API_KEY` turns it on (ADR-0011): with the key the ENCODE search tools ask the clone first, the load tools swap ENCODE links for S3 links and `query_encode` is listed; without it the server uses the portal only, as before. `create_shareable_url` returns the full snapshot link: TinyURL shortening is off until #27 decides its replacement.

## Architecture

The server code is the prototype's Worker, moved as-is. Where it differs from the accepted design, the design wins and the ticket that closes the gap is named in `.scratch/v2/issues/`.

### Two channels

1. **MCP protocol** — client ↔ Worker over stateless Streamable HTTP on `/mcp` (JSON responses; a fresh `McpServer` per request; `GET /mcp` is rejected with 405). The MCP session id is minted on `initialize` as a room id (or derived by HMAC from `x-openai-session`); the session is bound to that room until `join_room` rebinds it.
2. **WebSocket** — page ↔ the room's Durable Object on `/ws?room=`. The Worker refuses an `Origin` not on `ALLOWED_ORIGINS` (403) and a `room` that `join_room` would refuse (400), and mints a 10-char Crockford base32 room when `room` is absent; the page's `join` is answered `joined {room}`; sync events go to every other socket in the room. Tool handlers never return visualization results; they push a `{type: '...'}` command into the bound room's Durable Object, which adds a `requestId`, sends it to every page, and waits up to 10 s for the first `ack`. No page → error result; no ack → "sent, unconfirmed". Request tools (`list_tracks`, `save_session`, `create_shareable_url`) ask only the first live page and read the ack's `result`; that page closing fails the request at once.

A tool call flows: client → `/mcp` tool handler → Durable Object → WebSocket → the page (today: nothing, the prototype frontend is gone; in v2: `@aidenlab/juicebox-remote` → juicebox.js public surface).

### `packages/server`

- `src/index.js` — Worker entry: routes, CORS, MCP transport, session and room id minting, `/ws` Origin check, and `GET /version` (`{worker, viewer}`: `SERVER_VERSION` and the page's `version.json` at `BROWSER_URL`'s root, fetched per request; a page that cannot be read gives `viewer.error`, still 200). The deploy scripts write that file (`scripts/deploy-page.sh`) and check both with `scripts/check-version.sh`.
- `src/durableObjects/WebSocketRoom.js` — one Durable Object per room; owns the sockets, relays sync events to other peers, fans commands out and waits for acks, keeps the last saved session for late joiners (`requestSessionFromPeer` → `peerSessionData`). Every message re-arms an alarm 24 h out; it deletes the room's storage and, if no page is left, marks the room expired so later joins get `error {code: 'room-expired'}` (ADR-0006).
- `src/durableObjects/McpSession.js` — one Durable Object per MCP session; stores the room `join_room` bound it to (`getRoom`/`setRoom` over RPC).
- `src/room.js` — the only way the Worker reaches a room: `roomForSession(env, sessionId)` resolves the session's room (the `join_room` binding, else the session id) and returns a handle (`send`, `request`, `isConnected`, `current`, `bind`) over the two Durable Objects' RPC methods, and re-exports the room's ack outcomes (`AckStatus`) and `ACK_TIMEOUT_MS` for the tools.
- `src/mcp/toolHandlers.js` — the single `registerTools(mcpServer, deps)` tool catalogue: the command tools as rows of `COMMAND_TOOLS` registered in one loop, the request and local tools hand-registered. `deps` is `{sessionId, browserUrl, log, room, encode}`, `room` being that handle and `encode` the ENCODE clone client or null.
- `src/search/` — dataset search pipeline: `catalogs` (ENCODE and 4DN igv-data TSV URLs + the columns read from them) → `dataSourceConfigs` (how each TSV is read) → `dataParsers` → `metadataEnricher` → `queryExpander` (genomics synonym dictionary) → `mapFilter` → `resultFormatter`. Beside it, `encodePortal.js` is the live ENCODE portal client behind `search_encode_hic` / `search_encode` (portal facts in its header), and `encodeClone.js` the ENCODE clone client those tools ask first when it is configured, which also resolves ENCODE links to S3 links at load and answers `query_encode` (ADR-0011).
- `src/mcp/juiceboxView.js` — the MCP App view (`ui://juicebox/join`, SEP-1865) that `get_juicebox_url` names in `_meta`: a card with the join link and its QR (from `structuredContent`), shown in the app pane by hosts that render MCP Apps; the link opens through the host. Claude's sandbox forbids framing other origins, so the viewer itself is not embedded.
- `src/roomId.js` — the room id: the `ROOM_ID` pattern both `/ws` and `join_room` check, and minting.
- `src/qrPng.js` — join-link QR.
- `src/lib/logger.js` — use `logInfo`/`logWarn`/`logError` in server code; **no `console.log` in tool paths**.

### `packages/remote`

Publishable to npm as plain ESM, no build step; exports `.` (`src/attachRemote.js`) and `./protocol` (`src/protocol.js`, imported by the server too). The API, statuses and "no UI" contract are in `packages/remote/README.md`; the design is §5.

- `src/attachRemote.js` — `attachRemote({hic, container, url, room?, onStatus?, onToolCall?, createSocket?})` → `{room, joinUrl, detach}`. Joins the room, catches up from it (the room wins, §7), auto-saves the session, and runs commands, peers' sync events and catch-up one at a time in arrival order.
- `src/protocol.js` — message catalogue and validators (§5.4).
- `src/applyCommand.js` — one command → calls on juicebox.js's public surface (§5.2).
- `src/observe.js` — viewer changes → sync events, and applying peers' sync events without echoing them (§5.3).
- `src/panels.js` — the panel rules of ADR-0007/0008 in one place, called by both of the above: resolve a panel spec (position, unique map name, `"all"`, omitted) or a sync event's position to browsers, open (`"new"`, or a peer's `panelOpen` at exactly one past the last) and close (never the last) a panel, find a track by number or case-insensitive name, and the track operations (remove, colour, name, data range, autoscale, log scale) with the 2D-track guard. Map-level operations stay in `applyCommand.js`.
- `src/sessionToRestore.js` — decodes and validates the room's saved session.
- `src/WebSocketClient.js` — the prototype's reconnecting client, with an injected socket factory.

The package never imports juicebox.js: the host passes its namespace as `hic`, and `juicebox.js ^4.12.0` is a peer dependency. Tests drive `attachRemote` with the shared fake `hic` and fake socket (`test/fakeJuicebox.js`); `src/panels.js` also has its own spec against that fake (`test/panelsModule.test.js`). Publishing: a GitHub release tagged `v<version>` (the Remote is the only published package; tags `remote-v2.0.1-next.*` are the earlier naming) runs `.github/workflows/publish-remote.yml` (npm trusted publishing).

### Adding or changing a tool

A command tool (one that sends one command to the pages) is a row of `COMMAND_TOOLS` in `packages/server/src/mcp/toolHandlers.js`: name, title, description, inputSchema, the `CommandType` member, the progress text, `rgb` for hex arguments the page takes as rgb, and only if needed a `command` override (refusals, parsing, presets) or a `failure` wording. Add the `CommandType` in `packages/remote/src/protocol.js` and its applier row in `packages/remote/src/applyCommand.js`, and the row to the payload table in `packages/server/test/mcp.test.js`; a consistency test requires every `CommandType` except `GET_*` to have exactly one tool. Request tools and local tools are hand-registered in the same file. Regenerate nothing: names, titles, descriptions and schemas are the client contract, pinned by `packages/server/test/fixtures/prototype-tools.json`, which changes only when the contract deliberately does.

## Conventions

- ESM throughout (`"type": "module"`), no TypeScript, no linter.
- Tool input schemas use zod; colors are `#rrggbb` hex.
- Tests drive one package's public seam and assert what leaves it (socket messages, viewer calls, HTTP responses); no reaching into internals. Two exceptions: the search pipeline, whose pure modules are specced directly (design: "the prototype's vitest specs move with the modules"), and the remote's panels module (`packages/remote/src/panels.js`), specced through its own interface against the shared fake juicebox.js because both the command and the sync-event paths depend on it.
- `.scratch/` (the former local issue tracker) and per-developer `.claude/settings*.json` are gitignored.

## Further docs

- `CODING_STANDARDS.md` — judgement rules applied at code review (the mechanical ones are the tests and CI).
- `docs/juicebox-view-development.md` — the juicebox-view iteration loop: local relay + juicebox-view, the round trip, deploying to the dev stack.
- `docs/local-testing.md` — previewing the join card, the tests, and driving the dev stack with `scripts/dev-check.mjs`.
- `docs/test-deployment.md` — the dev stack and deploying a tag to it with `scripts/deploy-dev.sh`.
- `docs/design/ARCHITECTURE_V2.md` — the accepted design (protocol tables in §5, repo plan in §9).
- `docs/adr/` — architecture decision records.
- Prototype-era notes (`docs/mcp-notes/`, `docs/datasource-notes/`, `docs/development-notes/`) are on branch `prototype` only (`git show prototype:docs/…`); still accurate for the search pipeline and MCP tool reference, stale where they describe the Node server or the vendored viewer.

## Agent skills

### Issue tracker

Issues live as GitHub issues on `aidenlab/juicebox-mcp` (use `gh`); earlier ones are on the fork `weiszd/juicebox-mcp`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the repo root plus `docs/adr/`, both created lazily. See `docs/agents/domain.md`.
