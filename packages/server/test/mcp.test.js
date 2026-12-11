/**
 * MCP seam: JSON-RPC over POST /mcp on the Worker under test, with fake pages on
 * /ws standing in for @aidenlab/juicebox-remote. Design §5.4, §6.
 */
import { SELF, env, runInDurableObject, createExecutionContext } from 'cloudflare:test';
import { describe, it, expect, afterEach, vi } from 'vitest';
import jsQR from 'jsqr';
import { MessageType, CommandType } from '@aidenlab/juicebox-remote/protocol';
import { openPage, join, closePages } from './pages.js';
import prototypeTools from './fixtures/prototype-tools.json';
import heartHic from './fixtures/encode-hic-experiments.json';
import ctcfSearch from './fixtures/encode-search-ctcf.json';
import worker from '../src/index.js';

const ROOM_ID = /^[0-9A-HJKMNP-TV-Z]{10}$/; // Crockford base32: no I, L, O, U

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  closePages();
});

let rpcId = 0;
/** A JSON-RPC call to /mcp; with `workerEnv`, on the Worker run directly with those bindings. */
function rpc(method, params, headers = {}, workerEnv) {
  const request = new Request('https://jbmcp.test/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  return workerEnv ? worker.fetch(request, workerEnv, createExecutionContext()) : SELF.fetch(request);
}

function initialize(headers, workerEnv) {
  return rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } }, headers, workerEnv);
}

/** A fresh MCP session; its id is also the id of the room it starts bound to. */
async function newSession() {
  return (await initialize()).headers.get('mcp-session-id');
}

async function callTool(session, name, args = {}) {
  const res = await rpc('tools/call', { name, arguments: args }, { 'mcp-session-id': session });
  return (await res.json()).result;
}

const text = (result) => result.content.find((c) => c.type === 'text').text;

/** A page in `room`, joined so the room already holds its socket. */
async function pageIn(room) {
  const page = await openPage(`?room=${room}`);
  await join(page, room);
  return page;
}

/** The page's next command, past the toolCall notice the room sends ahead of it. */
async function nextCommand(page) {
  expect((await page.next()).type).toBe(MessageType.TOOL_CALL);
  return page.next();
}

/**
 * Decode a QR code PNG as the server writes it (1-bit indexed, unfiltered rows)
 * and return the text it encodes.
 */
async function decodeQrPng(base64) {
  const png = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const view = new DataView(png.buffer);
  let width, height, palette;
  const idat = [];
  for (let off = 8; off < png.length; ) {
    const len = view.getUint32(off);
    const type = String.fromCharCode(...png.subarray(off + 4, off + 8));
    const data = png.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(off + 8);
      height = view.getUint32(off + 12);
      expect([data[8], data[9], data[12]]).toEqual([1, 3, 0]); // bit depth 1, indexed, no interlace
    }
    if (type === 'PLTE') palette = data;
    if (type === 'IDAT') idat.push(data);
    off += 12 + len;
  }
  const inflated = new Blob(idat).stream().pipeThrough(new DecompressionStream('deflate'));
  const raw = new Uint8Array(await new Response(inflated).arrayBuffer());

  const rowBytes = Math.ceil(width / 8);
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = y * (1 + rowBytes);
    expect(raw[row]).toBe(0); // filter: None
    for (let x = 0; x < width; x++) {
      const index = (raw[row + 1 + (x >> 3)] >> (7 - (x & 7))) & 1;
      rgba.set([...palette.subarray(index * 3, index * 3 + 3), 255], (y * width + x) * 4);
    }
  }
  return jsQR(rgba, width, height)?.data;
}

describe('initialize', () => {
  it('answers with the server info and an mcp-session-id that is a room id', async () => {
    const res = await initialize();

    expect(res.status).toBe(200);
    expect(res.headers.get('mcp-session-id')).toMatch(ROOM_ID);
    const body = await res.json();
    expect(body.result.serverInfo.name).toBe('juicebox-server');
    expect(body.result.serverInfo.icons[0].src).toBe('https://aidenlab.org/favicon.ico');
  });

  it('reports the deployed build as its version: SERVER_VERSION, else "local"', async () => {
    const version = async (workerEnv) => (await (await initialize({}, workerEnv)).json()).result.serverInfo.version;

    expect(await version({ ...env, SERVER_VERSION: 'main (d4e5f6a)' })).toBe('main (d4e5f6a)');
    expect(await version({ ...env, SERVER_VERSION: 'prod-2026-11-12 (a1b2c3d)' })).toBe('prod-2026-11-12 (a1b2c3d)');
    expect(await version(env)).toBe('local');
  });

  it('x-openai-session binds the same room id every time, and a different one per value', async () => {
    const a1 = (await initialize({ 'x-openai-session': 'openai-a' })).headers.get('mcp-session-id');
    const a2 = (await initialize({ 'x-openai-session': 'openai-a' })).headers.get('mcp-session-id');
    const b = (await initialize({ 'x-openai-session': 'openai-b' })).headers.get('mcp-session-id');

    expect(a1).toMatch(ROOM_ID);
    expect(a2).toBe(a1);
    expect(b).not.toBe(a1);
  });

  it('a tool call carrying only x-openai-session reaches the page in its room', async () => {
    const room = (await initialize({ 'x-openai-session': 'openai-c' })).headers.get('mcp-session-id');
    const page = await pageIn(room);

    const call = rpc('tools/call', { name: 'zoom_in', arguments: {} }, { 'x-openai-session': 'openai-c' });
    const command = await nextCommand(page);
    page.send({ type: MessageType.ACK, requestId: command.requestId, ok: true });

    expect(command.type).toBe(CommandType.ZOOM_IN);
    expect(text((await (await call).json()).result)).toBe('Zooming in');
  });
});

describe('tools/list', () => {
  // The client contract (ticket 36): every tool's name, title, description and input
  // schema, as served when the fixture was recorded. Regenerate the fixture only when
  // the contract changes on purpose.
  it('lists every tool with the recorded name, title, description and input schema', async () => {
    const res = await rpc('tools/list', {}, { 'mcp-session-id': await newSession() });
    const { tools } = (await res.json()).result;

    expect(tools.map((t) => t.name).sort()).toEqual(prototypeTools.map((t) => t.name).sort());
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const { name, title, description, inputSchema } of prototypeTools) {
      const { title: servedTitle, description: servedDescription, inputSchema: servedSchema } = byName[name];
      expect({ title: servedTitle, description: servedDescription, inputSchema: servedSchema }, name)
        .toEqual({ title, description, inputSchema });
    }
  });

  it('search_maps is deliberately renamed search_map_catalogs (ticket 24): same schema, old name gone', async () => {
    const res = await rpc('tools/list', {}, { 'mcp-session-id': await newSession() });
    const byName = Object.fromEntries((await res.json()).result.tools.map((t) => [t.name, t.inputSchema]));

    // The fixture records the rename; the server serves search_maps' arguments under the new name only.
    expect(prototypeTools.filter((t) => t.renamedFrom).map((t) => [t.renamedFrom, t.name])).toEqual([['search_maps', 'search_map_catalogs']]);
    expect(Object.keys(byName.search_map_catalogs.properties)).toEqual(['source', 'query', 'limit']);
    expect(byName.search_maps).toBeUndefined();
  });
});

describe('command tools: what the page receives (ticket 36)', () => {
  const URL_A = 'https://example.org/a.hic';
  const URL_T = 'https://example.org/t.bw';

  /**
   * Every command tool: the arguments it is called with, the command the room fans out
   * (`sent`, less its requestId) and the tool `text` on a bare ok ack. A `label` marks a
   * further row for the same tool, exercising argument-dependent payload or wording.
   */
  const commandTools = [
    { tool: 'load_map', args: { url: URL_A }, sent: { type: 'loadMap', url: URL_A }, text: `Loading map from ${URL_A}` },
    { tool: 'load_map', label: 'name, new panel',
      args: { url: URL_A, name: 'heart', normalization: 'KR', locus: 'chr8:1-2', panel: 'new' },
      sent: { type: 'loadMap', url: URL_A, name: 'heart', normalization: 'KR', locus: 'chr8:1-2', panel: 'new' },
      text: `Loading map from ${URL_A} (heart) in a new panel` },
    { tool: 'load_map', label: 'replacing panel 2',
      args: { url: URL_A, panel: 2 }, sent: { type: 'loadMap', url: URL_A, panel: 2 }, text: `Loading map from ${URL_A}` },
    { tool: 'close_panel', args: { panel: 2 }, sent: { type: 'closePanel', panel: 2 }, text: 'Closing panel' },
    { tool: 'unload_map', args: { panel: 2 }, sent: { type: 'unloadMap', panel: 2 }, text: 'Unloading map' },
    { tool: 'load_control_map',
      args: { url: URL_A, name: 'ctl', normalization: 'VC', panel: 1 },
      sent: { type: 'loadControlMap', url: URL_A, name: 'ctl', normalization: 'VC', panel: 1 },
      text: `Loading control map from ${URL_A} (ctl)` },
    { tool: 'load_session',
      args: { sessionData: '{"browsers":[{},{}]}' }, sent: { type: 'loadSession', sessionData: { browsers: [{}, {}] } },
      text: 'Session loaded successfully. Restored 2 browser(s).' },
    { tool: 'zoom_in',
      args: { centerX: 10, centerY: 20, panel: 'all' }, sent: { type: 'zoomIn', centerX: 10, centerY: 20, panel: 'all' }, text: 'Zooming in' },
    { tool: 'zoom_out', args: {}, sent: { type: 'zoomOut' }, text: 'Zooming out' },
    { tool: 'set_map_foreground_color',
      args: { color: '#ff8000', threshold: 5 }, sent: { type: 'setForegroundColor', color: { r: 255, g: 128, b: 0 }, threshold: 5 },
      text: 'Map foreground color set to #ff8000 with threshold 5' },
    { tool: 'set_map_background_color',
      args: { color: '#ffffff' }, sent: { type: 'setBackgroundColor', color: { r: 255, g: 255, b: 255 } },
      text: 'Map background color set to #ffffff' },
    { tool: 'set_color_scale',
      args: { action: 'set', value: 3 }, sent: { type: 'setColorScale', action: 'set', value: 3 }, text: 'Color scale threshold set to 3' },
    { tool: 'set_color_scale', label: 'increase',
      args: { action: 'increase' }, sent: { type: 'setColorScale', action: 'increase' }, text: 'Color scale threshold increased (doubled)' },
    { tool: 'load_track',
      args: { url: URL_T, name: 'H3K27ac', color: '#0000ff', panel: 'all' },
      sent: { type: 'loadTrack', url: URL_T, name: 'H3K27ac', color: { r: 0, g: 0, b: 255 }, panel: 'all' },
      text: `Loading track "H3K27ac" from ${URL_T}` },
    { tool: 'load_track', label: 'genes preset',
      args: { url: 'genes' }, sent: { type: 'loadTrack', preset: 'genes', name: 'Refseq Select', color: { r: 0, g: 0, b: 0 } },
      text: 'Loading track "Refseq Select" from the genes preset for the map\'s genome' },
    { tool: 'select_normalization',
      args: { normalization: 'VC_SQRT' }, sent: { type: 'setNormalization', normalization: 'VC_SQRT' },
      text: 'Normalization set to Coverage-Sqrt (VC_SQRT)' },
    { tool: 'remove_track', args: { track: 'genes' }, sent: { type: 'removeTrack', track: 'genes' }, text: 'Removing track: genes' },
    // set_track_color sends rgb, not the hex it was given, and words a reset differently.
    { tool: 'set_track_color',
      args: { track: '2', color: '#00ff00' }, sent: { type: 'setTrackColor', track: '2', color: { r: 0, g: 255, b: 0 } },
      text: 'Setting track "2" color to #00ff00' },
    { tool: 'set_track_color', label: 'reset',
      args: { track: 'genes' }, sent: { type: 'setTrackColor', track: 'genes' }, text: 'Resetting track "genes" color to default' },
    { tool: 'set_track_name',
      args: { track: '1', name: 'RefSeq' }, sent: { type: 'setTrackName', track: '1', name: 'RefSeq' }, text: 'Renaming track "1" to "RefSeq"' },
    { tool: 'set_track_data_range',
      args: { track: 'genes', min: 0, max: 10 }, sent: { type: 'setTrackDataRange', track: 'genes', min: 0, max: 10 },
      text: 'Setting track "genes" data range to [0, 10]' },
    { tool: 'set_track_autoscale',
      args: { track: 'genes' }, sent: { type: 'setTrackAutoscale', track: 'genes', enabled: true }, text: 'Enabling autoscale for track "genes"' },
    { tool: 'set_track_log_scale',
      args: { track: 'genes', enabled: false }, sent: { type: 'setTrackLogScale', track: 'genes', enabled: false },
      text: 'Disabling log scale for track "genes"' },
    { tool: 'show_panel_controls',
      args: { show: false }, sent: { type: 'setPanelControlsVisible', show: false }, text: 'Hiding the Juicebox Panel Controls' },
    { tool: 'show_panel_controls', label: 'show',
      args: { show: true }, sent: { type: 'setPanelControlsVisible', show: true }, text: 'Showing the Juicebox Panel Controls' },
    { tool: 'goto_locus',
      args: { locus: 'chr1:1000-2000' }, sent: { type: 'gotoLocus', locus: 'chr1:1000-2000' }, text: 'Navigating to locus: chr1:1000-2000' },
    { tool: 'goto_locus', label: 'structured locus',
      args: { locus: { chr: 'chr1', start: 1000, end: 2000 } }, sent: { type: 'gotoLocus', locus: { chr: 'chr1', start: 1000, end: 2000 } },
      text: 'Navigating to locus: chr1:1000-2000' },
  ];

  /** Call `name` with a page in the room, ack its command as given; {notice, command, result}. */
  async function callAndAck(name, args, ack = { ok: true }) {
    const session = await newSession();
    const page = await pageIn(session);
    const call = callTool(session, name, args);
    const notice = await page.next();
    const command = await page.next();
    page.send({ type: MessageType.ACK, requestId: command.requestId, ...ack });
    return { notice, command, result: await call };
  }

  it.each(commandTools.map((row) => [row.label ? `${row.tool} (${row.label})` : row.tool, row]))(
    '%s', async (_, { tool, args, sent, text: expectedText }) => {
      const { notice, command, result } = await callAndAck(tool, args);

      expect(notice).toEqual({ type: MessageType.TOOL_CALL, name: tool });
      expect(command).toEqual({ ...sent, requestId: expect.any(String) });
      expect(result.isError).toBeFalsy();
      expect(text(result)).toBe(expectedText);
    });

  describe('ack to tool result (the same for every command tool)', () => {
    it('ok with a result: the page\'s lines follow the tool text', async () => {
      const lines = 'panel 1 (heart, mm10): ok\npanel 2 (colon, GRCh38): No map loaded';
      const { result } = await callAndAck('goto_locus', { locus: 'MYC', panel: 'all' }, { ok: true, result: lines });

      expect(result.isError).toBeFalsy();
      expect(text(result)).toBe(`Navigating to locus: MYC\n${lines}`);
    });

    it('not ok: an error carrying the page error text', async () => {
      const { result } = await callAndAck('goto_locus', { locus: 'chr1' }, { ok: false, error: 'No map loaded' });

      expect(result.isError).toBe(true);
      expect(text(result)).toBe('Error: No map loaded');
    });

    it('no ack within 10 s: the tool text, "sent, unconfirmed", not an error', async () => {
      const session = await newSession();
      const page = await pageIn(session);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      const call = callTool(session, 'goto_locus', { locus: 'chr1' });
      await nextCommand(page); // the command is out and its ack timer is running
      // Advance from inside the room: its timer callback must run in the room's I/O context.
      const room = env.WEBSOCKET_ROOM.get(env.WEBSOCKET_ROOM.idFromName(session));
      await runInDurableObject(room, () => vi.advanceTimersByTimeAsync(10_000));
      const result = await call;

      expect(result.isError).toBeFalsy();
      expect(text(result)).toBe('Navigating to locus: chr1 (sent, unconfirmed: no page acknowledged within 10 s)');
    });

    it('no page in the room: an error naming the join link, not success', async () => {
      const result = await callTool(await newSession(), 'goto_locus', { locus: 'chr1' });

      expect(result.isError).toBe(true);
      expect(text(result)).toBe('Error: No page is connected to this room. Call get_juicebox_url and open the join link in the browser panel beside the conversation (in Claude Desktop, its built-in browser), then retry this tool once the page has connected.');
    });
  });
});

describe('load_session', () => {
  it('a room that cannot be reached answers "Error loading session: …", like a session that cannot be read', async () => {
    const session = await newSession();
    const unreachable = { idFromName: (name) => name, get: () => ({ send: async () => { throw new Error('room unreachable'); } }) };
    const request = new Request('https://jbmcp.test/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'mcp-session-id': session },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call',
        params: { name: 'load_session', arguments: { sessionData: '{"browsers":[]}' } } }),
    });
    const { result } = await (await worker.fetch(request, { ...env, WEBSOCKET_ROOM: unreachable }, createExecutionContext())).json();

    expect(result.isError).toBe(true);
    expect(text(result)).toBe('Error loading session: room unreachable');
  });
});

describe('command tools ⇄ CommandType (ticket 37)', () => {
  /** Arguments for a JSON schema: its required properties, each with a value it accepts. */
  function sample(schema) {
    if (schema.enum) return schema.enum[0];
    if (schema.anyOf) return sample(schema.anyOf[0]);
    if (schema.type === 'object') {
      return Object.fromEntries((schema.required ?? []).map((key) => [key, sample(schema.properties[key])]));
    }
    if (schema.pattern === '^#[0-9A-Fa-f]{6}$') return '#ff0000';
    return { string: schema.format === 'uri' ? 'https://example.org/a.hic' : 'chr1', number: 1, integer: 1, boolean: true }[schema.type];
  }
  // load_session's arguments are all optional, but it sends nothing without a session.
  const argumentsFor = { load_session: { sessionData: '{"browsers":[]}' } };

  it('every non-request CommandType is sent by exactly one tool, and every tool sends only CommandTypes', async () => {
    const session = await newSession();
    const page = await pageIn(session);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('')); // the search tools' catalogs and portal

    // The page acks every command; `current` is the tool being called, the calls one at a time.
    let current;
    const sent = []; // [tool, command type]
    (async () => {
      for (;;) {
        const msg = await page.next();
        if (typeof msg.requestId !== 'string') continue;
        sent.push([current, msg.type]);
        page.send({ type: MessageType.ACK, requestId: msg.requestId, ok: true });
      }
    })();

    const { tools } = (await (await rpc('tools/list', {}, { 'mcp-session-id': session })).json()).result;
    for (const { name, inputSchema } of tools) {
      current = name;
      await callTool(session, name, argumentsFor[name] ?? sample(inputSchema));
    }

    const commandTypes = Object.values(CommandType);
    const requestTypes = Object.entries(CommandType).filter(([key]) => key.startsWith('GET_')).map(([, type]) => type);
    for (const [tool, type] of sent) expect(commandTypes, `${tool} sent ${type}`).toContain(type);
    const toolsByType = {};
    for (const [tool, type] of sent) {
      if (!requestTypes.includes(type)) (toolsByType[type] ??= new Set()).add(tool);
    }
    expect(Object.keys(toolsByType).sort()).toEqual(commandTypes.filter((t) => !requestTypes.includes(t)).sort());
    for (const [type, senders] of Object.entries(toolsByType)) expect([...senders], type).toHaveLength(1);
  });
});

describe('commands to several pages', () => {
  it('fans out to every page in the room; the first ack decides', async () => {
    const session = await newSession();
    const a = await pageIn(session);
    const b = await pageIn(session);

    const call = callTool(session, 'goto_locus', { locus: 'chr2' });
    const [toA, toB] = await Promise.all([nextCommand(a), nextCommand(b)]);
    b.send({ type: MessageType.ACK, requestId: toB.requestId, ok: false, error: 'first' });
    const result = await call;
    a.send({ type: MessageType.ACK, requestId: toA.requestId, ok: true });

    expect(toA).toEqual(toB);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('first');
  });
});

describe('toolCall notice', () => {
  /** Every command-producing tool, with arguments it accepts, and the command it sends. */
  const commandTools = [
    ['load_map', { url: 'https://example.org/a.hic' }, CommandType.LOAD_MAP],
    ['load_control_map', { url: 'https://example.org/b.hic' }, CommandType.LOAD_CONTROL_MAP],
    ['load_session', { sessionData: JSON.stringify({ browsers: [] }) }, CommandType.LOAD_SESSION],
    ['zoom_in', {}, CommandType.ZOOM_IN],
    ['zoom_out', {}, CommandType.ZOOM_OUT],
    ['set_map_foreground_color', { color: '#ff0000' }, CommandType.SET_FOREGROUND_COLOR],
    ['set_map_background_color', { color: '#ffffff' }, CommandType.SET_BACKGROUND_COLOR],
    ['set_color_scale', { action: 'increase' }, CommandType.SET_COLOR_SCALE],
    ['load_track', { url: 'genes' }, CommandType.LOAD_TRACK],
    ['select_normalization', { normalization: 'KR' }, CommandType.SET_NORMALIZATION],
    ['remove_track', { track: 'genes' }, CommandType.REMOVE_TRACK],
    ['set_track_color', { track: 'genes', color: '#00ff00' }, CommandType.SET_TRACK_COLOR],
    ['set_track_name', { track: 'genes', name: 'RefSeq' }, CommandType.SET_TRACK_NAME],
    ['set_track_data_range', { track: 'genes', min: 0, max: 10 }, CommandType.SET_TRACK_DATA_RANGE],
    ['set_track_autoscale', { track: 'genes', enabled: true }, CommandType.SET_TRACK_AUTOSCALE],
    ['set_track_log_scale', { track: 'genes', enabled: true }, CommandType.SET_TRACK_LOG_SCALE],
    ['goto_locus', { locus: 'chr1' }, CommandType.GOTO_LOCUS],
    ['close_panel', { panel: 2 }, CommandType.CLOSE_PANEL],
    ['unload_map', { panel: 2 }, CommandType.UNLOAD_MAP],
    ['show_panel_controls', { show: false }, CommandType.SET_PANEL_CONTROLS_VISIBLE],
  ];

  // The genes keyword travels as a preset: the file depends on the map's genome, which only
  // the page knows (ticket 32).
  it('load_track genes sends preset "genes" with the default name and colour, and no url', async () => {
    const session = await newSession();
    const page = await pageIn(session);
    const call = callTool(session, 'load_track', { url: 'genes' });
    const command = await nextCommand(page);
    page.send({ type: MessageType.ACK, requestId: command.requestId, ok: true });
    await call;
    expect(command).toEqual({
      type: CommandType.LOAD_TRACK,
      requestId: command.requestId,
      preset: 'genes',
      name: 'Refseq Select',
      color: { r: 0, g: 0, b: 0 },
    });
  });

  it.each(commandTools)('%s sends toolCall {name} to every page before its command', async (name, args, type) => {
    const session = await newSession();
    const a = await pageIn(session);
    const b = await pageIn(session);

    const call = callTool(session, name, args);
    const [noticeA, noticeB] = [await a.next(), await b.next()];
    const [commandA, commandB] = [await a.next(), await b.next()];
    a.send({ type: MessageType.ACK, requestId: commandA.requestId, ok: true });
    const result = await call;

    expect(noticeA).toEqual({ type: MessageType.TOOL_CALL, name });
    expect(noticeB).toEqual({ type: MessageType.TOOL_CALL, name });
    expect(commandA.type).toBe(type);
    expect(commandB).toEqual(commandA);
    expect(result.isError).toBeFalsy();
  });

  it('read-only tools send nothing to the page', async () => {
    const session = await newSession();
    const page = await pageIn(session);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('')); // the search tools' catalogs

    for (const [name, args] of [
      ['search_map_catalogs', { query: 'GM12878' }],
      ['get_data_source_statistics', { source: '4dn' }],
      ['get_map_details', { source: '4dn', index: 0 }],
      ['list_data_sources', {}],
      ['get_server_status', {}],
      ['juicebox_help', {}],
      ['get_juicebox_url', {}],
      ['join_room', { room: session }],
    ]) {
      await callTool(session, name, args);
    }
    page.send({ type: MessageType.JOIN, room: session });

    expect(await page.next()).toEqual({ type: MessageType.JOINED, room: session }); // barrier: nothing came before
  });
});

describe('join link and join_room', () => {
  it('get_juicebox_url returns the join link for the room named by the session id', async () => {
    const session = await newSession();
    const result = await callTool(session, 'get_juicebox_url');

    expect(text(result)).toContain(`?room=${session}`);
  });

  it('get_juicebox_url is an MCP App: the tool names the join card, whose QR decodes to the link (ticket 23)', async () => {
    const session = await newSession();
    const tools = (await (await rpc('tools/list', {}, { 'mcp-session-id': session })).json()).result.tools;
    const tool = tools.find((t) => t.name === 'get_juicebox_url');
    expect(tool._meta.ui.resourceUri).toBe('ui://juicebox/join');
    expect(tool._meta['ui/resourceUri']).toBe('ui://juicebox/join'); // flat key, older hosts

    const view = (await (await rpc('resources/read', { uri: 'ui://juicebox/join' }, { 'mcp-session-id': session })).json()).result.contents[0];
    expect(view.mimeType).toBe('text/html;profile=mcp-app');
    const result = await callTool(session, 'get_juicebox_url');
    const link = text(result).match(/https?:\/\/\S+/)[0];
    expect(view.text).not.toContain('<iframe'); // Claude's sandbox forbids framing other origins
    expect(view._meta.ui.csp.frameDomains).toBeUndefined();
    expect(result.content.find((c) => c.type === 'image')).toBeUndefined(); // the QR is the view's, not a file
    expect(result.structuredContent).toMatchObject({ room: session, joinUrl: link });
    expect(await decodeQrPng(result.structuredContent.qrPng)).toBe(link);
    // The card reads every field the tool fills in; a rename on either side would leave it scraping the text.
    for (const field of Object.keys(result.structuredContent)) expect(view.text).toContain(`sc?.${field}`);
  });

  it('serves the data source configurations as resources', async () => {
    const session = await newSession();
    const listed = (await (await rpc('resources/list', {}, { 'mcp-session-id': session })).json()).result.resources;
    expect(listed.map((r) => r.uri).sort()).toEqual(['juicebox://datasource/4dn', 'juicebox://datasource/encode', 'ui://juicebox/join']);
    const encode = (await (await rpc('resources/read', { uri: 'juicebox://datasource/encode' }, { 'mcp-session-id': session })).json()).result.contents[0];
    expect(JSON.parse(encode.text).columns).toBeDefined();
  });

  it('get_juicebox_url gives the join link as a clickable link, not a code block', async () => {
    const session = await newSession();
    const result = await callTool(session, 'get_juicebox_url');

    const link = text(result).match(/https?:\/\/\S+/)[0];
    expect(text(result)).not.toContain('```');
    expect(new URL(link).searchParams.get('room')).toBe(session);
    const resourceLink = result.content.find((c) => c.type === 'resource_link');
    expect(resourceLink.uri).toBe(link);
  });

  it('get_juicebox_url asks the model to open the side panel first, the card\'s button being the fallback', async () => {
    const session = await newSession();
    const tools = (await (await rpc('tools/list', {}, { 'mcp-session-id': session })).json()).result.tools;
    const description = tools.find((t) => t.name === 'get_juicebox_url').description;
    const view = (await (await rpc('resources/read', { uri: 'ui://juicebox/join' }, { 'mcp-session-id': session })).json()).result.contents[0];
    const result = await callTool(session, 'get_juicebox_url');
    const link = text(result).match(/https?:\/\/\S+/)[0];

    for (const words of [description, text(result)]) {
      expect(words).toContain('built-in browser');
      expect(words).toMatch(/deferred/);
      expect(words).toMatch(/only the fallback/);
    }
    expect(text(result)).toContain(`[Open Juicebox](${link})`);
    // The card names no host; it reads the host's answer to the open request and falls back to the link and QR.
    expect(view.text).not.toMatch(/claude|chatgpt|codex|chrome|openai/i);
    expect(view.text).toContain('isError');
  });

  it('after join_room, get_juicebox_url returns that room\'s join link', async () => {
    const session = await newSession();
    const room = await newSession(); // any other room id

    const joined = await callTool(session, 'join_room', { room });
    const result = await callTool(session, 'get_juicebox_url');

    expect(joined.isError).toBeFalsy();
    const link = text(result).match(/https?:\/\/\S+/)[0];
    expect(new URL(link).searchParams.get('room')).toBe(room);
    expect(result.structuredContent).toMatchObject({ room, joinUrl: link });
  });

  it('after join_room, commands go to the pages in the joined room', async () => {
    const session = await newSession();
    const room = await newSession();
    const page = await pageIn(room);

    await callTool(session, 'join_room', { room });
    const call = callTool(session, 'zoom_out');
    const command = await nextCommand(page);
    page.send({ type: MessageType.ACK, requestId: command.requestId, ok: true });

    expect(command.type).toBe(CommandType.ZOOM_OUT);
    expect(text(await call)).toBe('Zooming out');
  });

  it('join_room refuses a string that is not a room id', async () => {
    const result = await callTool(await newSession(), 'join_room', { room: 'not-a-room' });

    expect(result.isError).toBe(true);
  });
});

describe('request tools', () => {
  /**
   * Of two pages, the one that receives the next message: {asked, request, other, otherNext}.
   * `otherNext` is the other page's pending next(), so a barrier can await it.
   */
  function firstToReceive(x, y) {
    const [nx, ny] = [x.next(), y.next()];
    return Promise.race([
      nx.then((request) => ({ asked: x, request, other: y, otherNext: ny })),
      ny.then((request) => ({ asked: y, request, other: x, otherNext: nx })),
    ]);
  }

  it('list_tracks returns the page\'s result; with two pages only one is asked', async () => {
    const session = await newSession();
    const a = await pageIn(session);
    const b = await pageIn(session);
    const tracks = [{ name: 'CTCF', type: '1D' }];

    const call = callTool(session, 'list_tracks');
    const { asked, request, other, otherNext } = await firstToReceive(a, b);
    asked.send({ type: MessageType.ACK, requestId: request.requestId, ok: true, result: tracks });
    const result = await call;
    other.send({ type: MessageType.JOIN, room: session });

    expect(request).toEqual({ type: CommandType.GET_TRACK_LIST, requestId: expect.any(String) });
    expect(text(result)).toBe(JSON.stringify(tracks, null, 2));
    expect(await otherNext).toEqual({ type: MessageType.JOINED, room: session }); // barrier: the other got nothing
  });

  it('save_session returns the page\'s session JSON as text', async () => {
    const session = await newSession();
    const page = await pageIn(session);
    const saved = { browsers: [{ url: 'https://example.org/a.hic' }] };

    const call = callTool(session, 'save_session');
    const request = await page.next();
    page.send({ type: MessageType.ACK, requestId: request.requestId, ok: true, result: saved });
    const result = await call;

    expect(request.type).toBe(CommandType.GET_SESSION);
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain(JSON.stringify(saved, null, 2));
  });

  it('a request the page fails answers with the page error text', async () => {
    const session = await newSession();
    const page = await pageIn(session);

    const call = callTool(session, 'save_session');
    const request = await page.next();
    page.send({ type: MessageType.ACK, requestId: request.requestId, ok: false, error: 'No map loaded' });
    const result = await call;

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('No map loaded');
  });

  it('no page in the room answers with an error', async () => {
    const result = await callTool(await newSession(), 'list_tracks');

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/no page is connected/i);
  });

  it('closing page A while page B\'s request is pending leaves B\'s request alive', async () => {
    const session = await newSession();
    const x = await pageIn(session);
    const y = await pageIn(session);

    const call = callTool(session, 'list_tracks');
    const { asked: b, request, other: a } = await firstToReceive(x, y);
    await a.close();
    b.send({ type: MessageType.ACK, requestId: request.requestId, ok: true, result: [{ name: 'genes' }] });
    const result = await call;

    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain('genes');
  });

  it('the page asked closing fails its request at once', async () => {
    const session = await newSession();
    const page = await pageIn(session);

    const call = callTool(session, 'list_tracks');
    await page.next();
    await page.close();
    const result = await call;

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/disconnected/i);
  });
});

describe('panels (ADR-0007)', () => {
  /** Every tool that acts on one panel, with arguments it accepts besides `panel`. */
  const panelTools = [
    ['load_map', { url: 'https://example.org/a.hic' }],
    ['load_control_map', { url: 'https://example.org/b.hic' }],
    ['close_panel', {}],
    ['unload_map', {}],
    ['zoom_in', {}],
    ['zoom_out', {}],
    ['set_map_foreground_color', { color: '#ff0000' }],
    ['set_map_background_color', { color: '#ffffff' }],
    ['set_color_scale', { action: 'increase' }],
    ['load_track', { url: 'genes' }],
    ['select_normalization', { normalization: 'KR' }],
    ['remove_track', { track: 'genes' }],
    ['set_track_color', { track: 'genes', color: '#00ff00' }],
    ['set_track_name', { track: 'genes', name: 'RefSeq' }],
    ['set_track_data_range', { track: 'genes', min: 0, max: 10 }],
    ['set_track_autoscale', { track: 'genes', enabled: true }],
    ['set_track_log_scale', { track: 'genes', enabled: true }],
    ['goto_locus', { locus: 'chr1' }],
  ];

  /** Call `name`, answer its command with an ok ack carrying `result`; {command, result}. */
  async function commandFor(name, args, result) {
    const session = await newSession();
    const page = await pageIn(session);
    const call = callTool(session, name, args);
    const command = await nextCommand(page);
    page.send({ type: MessageType.ACK, requestId: command.requestId, ok: true, result });
    return { command, result: await call };
  }

  it.each(panelTools)('%s passes a position, a name or "all" through to the page unchanged', async (name, args) => {
    for (const panel of [2, 'heart', 'all']) {
      const { command } = await commandFor(name, { ...args, panel });
      expect(command.panel, `${name} panel ${panel}`).toBe(panel);
    }
  });

  it('a command without panel sends none; the page decides (one panel: the current one)', async () => {
    const { command } = await commandFor('goto_locus', { locus: 'chr1' });

    expect('panel' in command).toBe(false);
  });

  it('load_map {panel: "new"} asks for a new panel and answers with the page\'s "loaded … into panel N of M"', async () => {
    const url = 'https://example.org/heart.hic';
    const { command, result } = await commandFor('load_map', { url, locus: 'chr8:127000000-129000000', panel: 'new' },
      'loaded heart into panel 2 of 2 (heart, mm10)');

    expect(command).toEqual({ type: CommandType.LOAD_MAP, url, locus: 'chr8:127000000-129000000', panel: 'new', requestId: expect.any(String) });
    expect(text(result)).toBe(`Loading map from ${url} in a new panel\nloaded heart into panel 2 of 2 (heart, mm10)`);
  });

  it('close_panel sends closePanel {panel} and answers with the remaining numbering', async () => {
    const { command, result } = await commandFor('close_panel', { panel: 'heart' },
      'closed panel 1 (heart, mm10); remaining: 1 (colon, GRCh38)');

    expect(command).toEqual({ type: CommandType.CLOSE_PANEL, panel: 'heart', requestId: expect.any(String) });
    expect(text(result)).toBe('Closing panel\nclosed panel 1 (heart, mm10); remaining: 1 (colon, GRCh38)');
  });

  it('unload_map sends unloadMap {panel} and answers with what the page emptied', async () => {
    const { command, result } = await commandFor('unload_map', { panel: 'heart' },
      'unloaded heart from panel 1; panels: 1 (no map) | 2 (colon, GRCh38)');

    expect(command).toEqual({ type: CommandType.UNLOAD_MAP, panel: 'heart', requestId: expect.any(String) });
    expect(text(result)).toBe('Unloading map\nunloaded heart from panel 1; panels: 1 (no map) | 2 (colon, GRCh38)');
    expect(result.isError).toBeUndefined();
  });

  it('unload_map on a panel with no map answers that, not as an error', async () => {
    const { result } = await commandFor('unload_map', {}, 'panel 1 has no map; nothing to unload');

    expect(text(result)).toBe('Unloading map\npanel 1 has no map; nothing to unload');
    expect(result.isError).toBeUndefined();
  });

  it('a page error (e.g. panel omitted with two open) comes back as the tool error', async () => {
    const session = await newSession();
    const page = await pageIn(session);
    const error = '2 panels open; say panel: 1 (heart, mm10) | 2 (colon, GRCh38) | all';

    const call = callTool(session, 'load_track', { url: 'genes' });
    const command = await nextCommand(page);
    page.send({ type: MessageType.ACK, requestId: command.requestId, ok: false, error });
    const result = await call;

    expect(result.isError).toBe(true);
    expect(text(result)).toBe(`Error: ${error}`);
  });

  const panels = [
    { panel: 1, current: false, map: 'heart', genome: 'mm10', controlMap: null, tracks: 2, locus: 'All' },
    { panel: 2, current: true, map: 'colon', genome: 'GRCh38', controlMap: null, tracks: 0, locus: 'chr8:1-2 chr8:1-2' },
  ];

  /** Call list_panels and answer its getPanelList with `answer`; {request, result}. */
  async function listPanels(answer) {
    const session = await newSession();
    const page = await pageIn(session);
    const call = callTool(session, 'list_panels');
    const request = await page.next();
    page.send({ type: MessageType.ACK, requestId: request.requestId, ok: true, result: answer });
    return { request, result: await call };
  }

  it('list_panels asks one page for getPanelList and returns its list as JSON, then whether the panel controls are shown', async () => {
    const { request, result } = await listPanels({ panels, panelControlsVisible: false });

    expect(request).toEqual({ type: CommandType.GET_PANEL_LIST, requestId: expect.any(String) });
    expect(text(result)).toBe(`${JSON.stringify(panels, null, 2)}\nJuicebox Panel Controls: hidden`);
  });

  it('list_panels answered by a remote before panel controls (a bare list) returns the list alone', async () => {
    const { result } = await listPanels(panels);

    expect(text(result)).toBe(JSON.stringify(panels, null, 2));
  });

  it('juicebox_help shows hiding and showing the Juicebox Panel Controls', async () => {
    const help = text(await callTool(await newSession(), 'juicebox_help'));

    expect(help).toContain('"Hide the Juicebox controls"');
    expect(help).toContain('"Show the controls again"');
  });

  it('juicebox_help shows side by side, per-panel tracks, "all" and closing a panel', async () => {
    const help = text(await callTool(await newSession(), 'juicebox_help'));

    expect(help).toContain('"Load a heart and a colon intact Hi-C map from ENCODE side by side"');
    expect(help).toContain('"Load CTCF into the heart panel"');
    expect(help).toContain('"Go to MYC on both panels"');
    expect(help).toContain('"Close the heart panel"');
  });

  it('list_tracks {panel} asks the page for that panel\'s tracks', async () => {
    const session = await newSession();
    const page = await pageIn(session);

    for (const panel of [2, 'colon']) {
      const call = callTool(session, 'list_tracks', { panel });
      const request = await page.next();
      page.send({ type: MessageType.ACK, requestId: request.requestId, ok: true, result: [] });
      await call;

      expect(request).toEqual({ type: CommandType.GET_TRACK_LIST, panel, requestId: expect.any(String) });
    }
  });
});

describe('ENCODE portal search (search_encode_hic, search_encode)', () => {
  const portal = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const NO_HITS = { '@graph': [], total: 0, facets: [] }; // the portal's zero-hit answer, with HTTP 404
  const params = (spy, call = 0) => new URL(spy.mock.calls[call][0]).searchParams;

  it('search_encode_hic asks for released Hi-C experiments of an organ, with an explicit non-browser User-Agent', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => portal(heartHic));

    await callTool(await newSession(), 'search_encode_hic', { biosample: 'heart', classification: 'tissue', assembly: 'GRCh38' });

    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url.startsWith('https://www.encodeproject.org/search/?')).toBe(true);
    const q = params(fetchSpy);
    expect(q.get('type')).toBe('Experiment');
    expect(q.get('format')).toBe('json');
    expect(q.get('status')).toBe('released');
    expect(q.getAll('assay_title')).toEqual(['intact Hi-C', 'in situ Hi-C', 'Hi-C', 'dilution Hi-C']);
    expect(q.get('biosample_ontology.organ_slims')).toBe('heart');
    expect(q.get('biosample_ontology.classification')).toBe('tissue');
    expect(q.get('assembly')).toBe('GRCh38');
    expect(q.getAll('field')).toEqual(expect.arrayContaining(['files.href', 'files.file_format', 'files.output_type', 'files.status']));
    expect(init.headers['user-agent']).toMatch(/Juicebox-MCP/);
    // The portal's WAF answers a browser's User-Agent, or any that starts "Mozilla", with a CAPTCHA (405).
    expect(init.headers['user-agent']).not.toMatch(/Chrome|Safari/);
    expect(init.headers['user-agent']).not.toMatch(/^Mozilla/);
  });

  it('search_encode_hic lists released maps (MAPQ-thresholded first) and loadable track files, and drops experiments without released maps', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => portal(heartHic));

    const result = await callTool(await newSession(), 'search_encode_hic', { biosample: 'heart' });
    const [summary, json] = text(result).split('\n\n[Structured data]\n');

    expect(result.isError).toBeFalsy();
    expect(summary).toBe([
      '1 of 38 released ENCODE Hi-C experiments (organ "heart") (1 without released maps omitted):',
      '',
      '1. ENCSR000HRT — intact Hi-C — Homo sapiens heart left ventricle tissue male adult (51 years) [tissue; GRCh38; Erez Aiden, BCM]',
      '   map: mapping quality thresholded contact matrix (GRCh38, rep 1 27.8 GB) https://www.encodeproject.org/files/ENCFF002MQ/@@download/ENCFF002MQ.hic',
      '   map: contact matrix (GRCh38, rep 1 31.4 GB) https://www.encodeproject.org/files/ENCFF001CM/@@download/ENCFF001CM.hic',
      '   tracks (3, urls in the JSON): bedpe: contact domains, loops; bigWig: genome compartments',
    ].join('\n'));
    const [experiment] = JSON.parse(json);
    expect(experiment.maps.map((m) => m.url)).toEqual([
      'https://www.encodeproject.org/files/ENCFF002MQ/@@download/ENCFF002MQ.hic',
      'https://www.encodeproject.org/files/ENCFF001CM/@@download/ENCFF001CM.hic',
    ]);
    expect(experiment.tracks).toEqual([
      { url: 'https://www.encodeproject.org/files/ENCFF005CD/@@download/ENCFF005CD.bedpe.gz', format: 'bedpe', outputType: 'contact domains', assembly: 'GRCh38', replicates: [1] },
      { url: 'https://www.encodeproject.org/files/ENCFF004LP/@@download/ENCFF004LP.bedpe.gz', format: 'bedpe', outputType: 'loops', assembly: 'GRCh38', replicates: [1] },
      { url: 'https://www.encodeproject.org/files/ENCFF006SC/@@download/ENCFF006SC.bigWig', format: 'bigWig', outputType: 'genome compartments', assembly: 'GRCh38', replicates: [1] },
    ]);
  });

  it('search_encode_hic with one assay asks for that assay only', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => portal(heartHic));

    await callTool(await newSession(), 'search_encode_hic', { biosample: 'heart', assay: 'intact Hi-C' });

    expect(params(fetchSpy).getAll('assay_title')).toEqual(['intact Hi-C']);
  });

  it('a biosample that is no organ (portal 404, total 0) falls back to the full-text search', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => portal(NO_HITS, 404))
      .mockImplementationOnce(async () => portal(heartHic));

    const result = await callTool(await newSession(), 'search_encode_hic', { biosample: 'K562' });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(params(fetchSpy, 0).get('biosample_ontology.organ_slims')).toBe('K562');
    expect(params(fetchSpy, 1).has('biosample_ontology.organ_slims')).toBe(false);
    expect(params(fetchSpy, 1).get('searchTerm')).toBe('K562');
    expect(text(result)).toMatch(/^1 of 38 released ENCODE Hi-C experiments \(text "K562"\)/);
  });

  it('no hits either way answers that nothing was found, not an error', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => portal(NO_HITS, 404));

    const result = await callTool(await newSession(), 'search_encode_hic', { biosample: 'spleen' });

    expect(result.isError).toBeFalsy();
    expect(text(result)).toBe('No released ENCODE Hi-C experiments with maps found (text "spleen").');
  });

  it('a portal failure (e.g. 502 from its bot filter) is a tool error naming the status', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('<html>Bad Gateway</html>', { status: 502 }));

    const result = await callTool(await newSession(), 'search_encode_hic', { biosample: 'heart' });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^Error searching the ENCODE portal: ENCODE portal answered 502 for https:\/\/www\.encodeproject\.org\/search\/\?/);
  });

  it('a refusal by the portal\'s WAF is a tool error naming the status and what the WAF did', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('<html>Human Verification</html>', {
      status: 405, headers: { 'content-type': 'text/html', 'x-amzn-waf-action': 'captcha' }
    }));

    const result = await callTool(await newSession(), 'search_encode', { filters: { 'target.label': 'CTCF' } });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^Error searching the ENCODE portal: ENCODE portal answered 405 \(WAF captcha\) for https:\/\/www\.encodeproject\.org\/search\/\?/);
  });

  it('search_encode passes facet filters through verbatim (a list repeats the key) and lists hits with links and facets', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => portal(ctcfSearch));

    const result = await callTool(await newSession(), 'search_encode', {
      query: 'heart',
      filters: { assay_title: 'TF ChIP-seq', 'target.label': 'CTCF', 'biosample_ontology.classification': ['tissue', 'primary cell'] },
      limit: 5,
    });

    const q = params(fetchSpy);
    expect(q.get('type')).toBe('Experiment');
    expect(q.get('searchTerm')).toBe('heart');
    expect(q.get('limit')).toBe('5');
    expect(q.get('status')).toBe('released');
    expect(q.get('assay_title')).toBe('TF ChIP-seq');
    expect(q.get('target.label')).toBe('CTCF');
    expect(q.getAll('biosample_ontology.classification')).toEqual(['tissue', 'primary cell']);
    const [head, hits, facets] = text(result).split('\n\n');
    expect(head).toBe(`2 of 38 Experiment hits on the ENCODE portal\n${fetchSpy.mock.calls[0][0]}`);
    expect(hits).toBe([
      '- ENCSR000CTC — TF ChIP-seq — Homo sapiens heart left ventricle tissue female adult (53 years) — target CTCF — Michael Snyder, Stanford — CTCF ChIP-seq on human heart left ventricle',
      '  https://www.encodeproject.org/experiments/ENCSR000CTC/',
      '- ENCFF009BW — bigWig fold change over control — GRCh38',
      '  https://www.encodeproject.org/files/ENCFF009BW/@@download/ENCFF009BW.bigWig',
    ].join('\n'));
    expect(facets).toBe([
      'Facets (narrow with filters):',
      'Object type: Experiment (38)',
      'Biosample: heart left ventricle (21), right atrium auricular region (17)',
    ].join('\n'));
  });

  it('search_encode with a status filter does not add status=released', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => portal(NO_HITS, 404));

    const result = await callTool(await newSession(), 'search_encode', { type: 'File', filters: { status: 'archived' } });

    expect(params(fetchSpy).getAll('status')).toEqual(['archived']);
    expect(params(fetchSpy).get('type')).toBe('File');
    expect(text(result)).toMatch(/^0 of 0 File hits on the ENCODE portal\n/);
    expect(text(result)).toContain('(none)');
  });
});

describe('create_shareable_url', () => {
  /** tools/call straight into the Worker's fetch, with `vars` added to its env. */
  async function callToolWithEnv(vars, session, name) {
    const request = new Request('https://jbmcp.test/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'mcp-session-id': session },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: {} } }),
    });
    const res = await worker.fetch(request, { ...env, ...vars }, createExecutionContext());
    return (await res.json()).result;
  }

  it('answers with the full snapshot link, unshortened even with a TinyURL key set', async () => {
    const session = await newSession();
    const page = await pageIn(session);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const call = callToolWithEnv({ TINYURL_API_KEY: 'test-key' }, session, 'create_shareable_url');
    const request = await page.next();
    page.send({ type: MessageType.ACK, requestId: request.requestId, ok: true, result: 'session=blob:abc123' });
    const result = await call;

    expect(request.type).toBe(CommandType.GET_COMPRESSED_SESSION);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(text(result)).toContain(`${env.BROWSER_URL}?session=blob:abc123`);
  });
});

// ADR-0011. The clone is on only with the secret ENCODE_API_KEY, which the tests' bindings
// lack (so every block above runs the portal path); here the Worker is run with it.
describe('ENCODE clone first (ENCODE_API_KEY set)', () => {
  const CLONE = env.ENCODE_API_URL;
  const PORTAL = 'https://www.encodeproject.org';
  const S3 = 'https://encode-public.s3.amazonaws.com/2021/01/01';
  const keyed = { ...env, ENCODE_API_KEY: 'test-encode-key' };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const NO_HITS = { '@graph': [], total: 0, facets: [] };

  async function callKeyed(session, name, args = {}) {
    const res = await rpc('tools/call', { name, arguments: args }, { 'mcp-session-id': session }, keyed);
    return (await res.json()).result;
  }

  /** fetch answered by `clone(url, init)` for the clone's address and by `portal(url)` for any other. */
  function mockFetch({ clone, portal = () => json(NO_HITS, 404) }) {
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) =>
      (String(url).startsWith(CLONE) ? clone(new URL(url), init) : portal(String(url))));
  }
  const cloneCalls = (spy) => spy.mock.calls.filter(([url]) => String(url).startsWith(CLONE)).map(([url, init]) => [new URL(url), init]);
  const portalCalls = (spy) => spy.mock.calls.filter(([url]) => !String(url).startsWith(CLONE));

  const heart = {
    assembly: 'GRCh38', assay_title: 'intact Hi-C', biosample_term_name: 'heart left ventricle', biosample_classification: 'tissue',
    biosample_organ_slims: ['heart'], simple_biosample_summary: 'heart left ventricle tissue male adult (51 years)',
    lab: '/labs/erez-aiden/', lab_title: 'Erez Aiden, BCM', dataset: '/experiments/ENCSR000HRT/', dataset_accession: 'ENCSR000HRT', biological_replicates: [1],
  };
  const file = (accession, extension, more) => ({
    '@id': `/files/${accession}/`, accession, href: `/files/${accession}/@@download/${accession}.${extension}`,
    s3_url: `${S3}/${accession}.${extension}`, ...heart, ...more,
  });
  const page = (rows, total = rows.length) => ({ '@graph': rows, total, limit: 100, from: 0, snapshot: '2026-11-06', generation: 'g' });
  // The plain contact matrix comes first and has no s3_url in this snapshot.
  const { s3_url: _none, ...contactMatrix } = file('ENCFF001CM', 'hic', { file_format: 'hic', output_type: 'contact matrix', file_size: 31400000000 });
  const hicFiles = page([
    contactMatrix,
    file('ENCFF002MQ', 'hic', { file_format: 'hic', output_type: 'mapping quality thresholded contact matrix', file_size: 27800000000 }),
  ]);
  const trackFiles = page([
    file('ENCFF006SC', 'bigWig', { file_format: 'bigWig', output_type: 'genome compartments' }),
    file('ENCFF004LP', 'bedpe.gz', { file_format: 'bedpe', output_type: 'loops' }),
  ]);
  /** The clone's /search/: map files for the first search(es), track files for the one naming experiments. */
  const hicClone = (maps = hicFiles) => (url) => json(url.searchParams.has('dataset_accession') ? trackFiles : maps);

  it('search_encode_hic asks the clone for .hic files, then once for their experiments\' track files, and never the portal', async () => {
    const fetchSpy = mockFetch({ clone: hicClone() });

    await callKeyed(await newSession(), 'search_encode_hic', { biosample: 'heart', classification: 'tissue', assembly: 'GRCh38' });

    expect(portalCalls(fetchSpy)).toEqual([]);
    const [[maps, init], [tracks]] = cloneCalls(fetchSpy);
    expect(cloneCalls(fetchSpy)).toHaveLength(2);
    expect(maps.pathname).toBe('/search/');
    expect(maps.searchParams.get('type')).toBe('File');
    expect(maps.searchParams.get('file_format')).toBe('hic');
    expect(maps.searchParams.getAll('assay_title')).toEqual(['intact Hi-C', 'in situ Hi-C', 'Hi-C', 'dilution Hi-C']);
    expect(maps.searchParams.get('biosample_organ_slims')).toBe('heart');
    expect(maps.searchParams.get('biosample_classification')).toBe('tissue');
    expect(maps.searchParams.get('assembly')).toBe('GRCh38');
    expect(maps.searchParams.getAll('field')).toEqual(expect.arrayContaining(['s3_url', 'href', 'dataset_accession']));
    expect(init.headers).toMatchObject({ accept: 'application/json', 'x-api-key': 'test-encode-key' });
    expect(init.redirect).toBe('manual');
    expect(tracks.searchParams.get('type')).toBe('File');
    expect(tracks.searchParams.getAll('dataset_accession')).toEqual(['ENCSR000HRT']);
    expect(tracks.searchParams.getAll('file_format').sort()).toEqual(['bed', 'bedpe', 'bigBed', 'bigWig']);
    expect(tracks.searchParams.get('assembly')).toBe('GRCh38');
  });

  it('search_encode_hic answered by the clone keeps the reply format, MAPQ-thresholded map first, with S3 links (the portal link for a file without one)', async () => {
    mockFetch({ clone: hicClone() });

    const result = await callKeyed(await newSession(), 'search_encode_hic', { biosample: 'heart' });
    const [summary, structured] = text(result).split('\n\n[Structured data]\n');

    expect(result.isError).toBeFalsy();
    expect(summary).toBe([
      '1 of 1 released ENCODE Hi-C experiments (organ "heart"):',
      '',
      '1. ENCSR000HRT — intact Hi-C — heart left ventricle tissue male adult (51 years) [tissue; GRCh38; Erez Aiden, BCM]',
      `   map: mapping quality thresholded contact matrix (GRCh38, rep 1 27.8 GB) ${S3}/ENCFF002MQ.hic`,
      `   map: contact matrix (GRCh38, rep 1 31.4 GB) ${PORTAL}/files/ENCFF001CM/@@download/ENCFF001CM.hic`,
      '   tracks (2, urls in the JSON): bedpe: loops; bigWig: genome compartments',
    ].join('\n'));
    const [experiment] = JSON.parse(structured);
    expect(experiment).toMatchObject({ accession: 'ENCSR000HRT', biosample: 'heart left ventricle', classification: 'tissue', assay: 'intact Hi-C', assembly: ['GRCh38'] });
    expect(experiment.maps.map((m) => m.url)).toEqual([`${S3}/ENCFF002MQ.hic`, `${PORTAL}/files/ENCFF001CM/@@download/ENCFF001CM.hic`]);
    expect(experiment.tracks).toEqual([
      { url: `${S3}/ENCFF004LP.bedpe.gz`, format: 'bedpe', outputType: 'loops', assembly: 'GRCh38', replicates: [1] },
      { url: `${S3}/ENCFF006SC.bigWig`, format: 'bigWig', outputType: 'genome compartments', assembly: 'GRCh38', replicates: [1] },
    ]);
  });

  it('search_encode_hic groups the clone\'s files into experiments up to `limit`, and says when it read only part of the map files', async () => {
    const other = { dataset: '/experiments/ENCSR000CLN/', dataset_accession: 'ENCSR000CLN', biosample_term_name: 'transverse colon' };
    const maps = page([
      file('ENCFF002MQ', 'hic', { file_format: 'hic', output_type: 'contact matrix' }),
      file('ENCFF007CL', 'hic', { file_format: 'hic', output_type: 'contact matrix', ...other }),
    ], 340);
    const fetchSpy = mockFetch({ clone: hicClone(maps) });

    const result = await callKeyed(await newSession(), 'search_encode_hic', { limit: 1 });

    expect(text(result)).toMatch(/^1 of 2 released ENCODE Hi-C experiments \(no biosample filter; experiments counted in the first 2 of 340 map files\):\n\n1\. ENCSR000HRT /);
    expect(text(result)).not.toContain('ENCSR000CLN');
    expect(cloneCalls(fetchSpy)[1][0].searchParams.getAll('dataset_accession')).toEqual(['ENCSR000HRT']);
  });

  it('a biosample that is no organ is tried as the biosample\'s name, then as text, before the portal is asked', async () => {
    const answers = [page([]), hicFiles, trackFiles];
    const fetchSpy = mockFetch({ clone: () => json(answers.shift()) });

    const result = await callKeyed(await newSession(), 'search_encode_hic', { biosample: 'K562' });

    const [[organ], [named]] = cloneCalls(fetchSpy);
    expect(organ.searchParams.get('biosample_organ_slims')).toBe('K562');
    expect(named.searchParams.has('biosample_organ_slims')).toBe(false);
    expect(named.searchParams.get('biosample_term_name')).toBe('K562');
    expect(text(result)).toMatch(/^1 of 1 released ENCODE Hi-C experiments \(biosample "K562"\):/);
    expect(portalCalls(fetchSpy)).toEqual([]);
    vi.restoreAllMocks();

    const none = mockFetch({ clone: () => json(page([])) });
    await callKeyed(await newSession(), 'search_encode_hic', { biosample: 'spleen', query: 'donor' });
    const [, , [asText]] = cloneCalls(none);
    expect(asText.searchParams.has('biosample_term_name')).toBe(false);
    expect(asText.searchParams.get('searchTerm')).toBe('donor spleen');
    expect(portalCalls(none)).toHaveLength(2); // then the portal: organ, then text
  });

  describe.each([
    ['answers 503', () => json({ detail: 'down' }, 503)],
    ['answers 401', () => json({ detail: 'bad key' }, 401)],
    ['times out', () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }],
    ['answers something that is not JSON', () => new Response('<html>blocked</html>', { status: 200 })],
    ['finds nothing', () => json(page([]))],
  ])('when the clone %s', (_, clone) => {
    it('search_encode_hic answers exactly what the portal path answers', async () => {
      const fetchSpy = mockFetch({ clone, portal: () => json(heartHic) });
      const args = { biosample: 'heart' };

      const withKey = await callKeyed(await newSession(), 'search_encode_hic', args);
      expect(cloneCalls(fetchSpy).length).toBeGreaterThan(0);
      const withoutKey = await callTool(await newSession(), 'search_encode_hic', args);

      expect(text(withKey)).toMatch(/^1 of 38 released ENCODE Hi-C experiments \(organ "heart"\) \(1 without released maps omitted\):/);
      expect(text(withKey)).toContain(`${PORTAL}/files/ENCFF002MQ/@@download/ENCFF002MQ.hic`);
      expect(withKey).toEqual(withoutKey);
    });

    it('search_encode answers exactly what the portal path answers', async () => {
      const fetchSpy = mockFetch({ clone, portal: () => json(ctcfSearch) });
      const args = { type: 'File', filters: { assay_title: 'TF ChIP-seq' } };

      const withKey = await callKeyed(await newSession(), 'search_encode', args);
      expect(cloneCalls(fetchSpy)).toHaveLength(1);
      const withoutKey = await callTool(await newSession(), 'search_encode', args);

      expect(text(withKey)).toMatch(/^2 of 38 File hits on the ENCODE portal\nhttps:\/\/www\.encodeproject\.org\/search\/\?/);
      expect(withKey).toEqual(withoutKey);
    });
  });

  it('without the key nothing is asked of the clone', async () => {
    const session = await newSession();
    const viewer = await pageIn(session);
    const fetchSpy = mockFetch({ clone: hicClone(), portal: () => json(heartHic) });

    await callTool(session, 'search_encode_hic', { biosample: 'heart' });
    await callTool(session, 'search_encode', { type: 'File', filters: { assay_title: 'TF ChIP-seq' } });
    const call = callTool(session, 'load_map', { url: `${PORTAL}/files/ENCFF002MQ/@@download/ENCFF002MQ.hic` });
    const command = await nextCommand(viewer);
    viewer.send({ type: MessageType.ACK, requestId: command.requestId, ok: true });
    await call;

    expect(cloneCalls(fetchSpy)).toEqual([]);
    expect(portalCalls(fetchSpy)).toHaveLength(2);
    expect(command.url).toBe(`${PORTAL}/files/ENCFF002MQ/@@download/ENCFF002MQ.hic`);
  });

  it('search_encode for File hits asks the clone and lists them with their S3 links, in the same reply format without facets', async () => {
    const hits = page([
      file('ENCFF009BW', 'bigWig', { file_format: 'bigWig', output_type: 'fold change over control', assay_title: 'TF ChIP-seq', target_label: 'CTCF' }),
      { ...contactMatrix, accession: 'ENCFF010NS' },
    ], 12);
    const fetchSpy = mockFetch({ clone: () => json(hits) });

    const result = await callKeyed(await newSession(), 'search_encode', {
      type: 'File', query: 'heart', filters: { assay_title: 'TF ChIP-seq', target_label: 'CTCF', file_format: ['bigWig', 'hic'] }, limit: 5,
    });

    expect(portalCalls(fetchSpy)).toEqual([]);
    const [[search, init]] = cloneCalls(fetchSpy);
    expect(search.pathname).toBe('/search/');
    expect([...search.searchParams.keys()].sort()).toEqual(['assay_title', 'file_format', 'file_format', 'limit', 'searchTerm', 'target_label', 'type']);
    expect(search.searchParams.get('type')).toBe('File');
    expect(search.searchParams.get('searchTerm')).toBe('heart');
    expect(search.searchParams.get('limit')).toBe('5');
    expect(search.searchParams.getAll('file_format')).toEqual(['bigWig', 'hic']);
    expect(init.headers['x-api-key']).toBe('test-encode-key');
    expect(text(result)).toBe([
      '2 of 12 File hits on the ENCODE portal',
      '',
      '- ENCFF009BW — bigWig fold change over control — TF ChIP-seq — heart left ventricle tissue male adult (51 years) — target CTCF — GRCh38 — Erez Aiden, BCM',
      `  ${S3}/ENCFF009BW.bigWig`,
      '- ENCFF010NS — hic contact matrix — intact Hi-C — heart left ventricle tissue male adult (51 years) — GRCh38 — Erez Aiden, BCM',
      `  ${PORTAL}/files/ENCFF001CM/@@download/ENCFF001CM.hic`,
      '',
      'Facets (narrow with filters):',
      '',
    ].join('\n'));
  });

  it('search_encode for Experiment hits asks the clone and links each to its portal page', async () => {
    const hits = page([{ '@id': '/experiments/ENCSR000CTC/', accession: 'ENCSR000CTC', assay_title: 'TF ChIP-seq', biosample_summary: 'heart left ventricle', target_label: 'CTCF', lab: '/labs/michael-snyder/' }]);
    const fetchSpy = mockFetch({ clone: () => json(hits) });

    const result = await callKeyed(await newSession(), 'search_encode', { filters: { biosample_organ_slims: 'heart' } });

    expect(cloneCalls(fetchSpy)[0][0].searchParams.get('type')).toBe('Experiment');
    expect(text(result)).toContain(`- ENCSR000CTC — TF ChIP-seq — heart left ventricle — target CTCF — michael-snyder\n  ${PORTAL}/experiments/ENCSR000CTC/`);
  });

  it('search_encode for File hits names the biosample in front of a summary that leaves it out, or alone when there is none', async () => {
    const hits = page([
      file('ENCFF020GM', 'hic', { biosample_term_name: 'GM12878', simple_biosample_summary: undefined, lab_title: undefined }),
      file('ENCFF021HT', 'hic', { biosample_term_name: 'heart', simple_biosample_summary: 'female adult (51 years)' }),
    ]);
    mockFetch({ clone: () => json(hits) });

    const result = await callKeyed(await newSession(), 'search_encode', { type: 'File', filters: { file_format: 'hic' } });

    expect(text(result)).toContain('— GM12878 — GRCh38 — erez-aiden\n'); // and, with no lab title, the end of the lab's path
    expect(text(result)).toContain('— heart female adult (51 years) — GRCh38 — Erez Aiden, BCM\n');
  });

  it('search_encode with the portal\'s dotted filter names asks the clone under its own names, and never the portal', async () => {
    const hits = page([{ '@id': '/experiments/ENCSR000DZN/', accession: 'ENCSR000DZN', assay_title: 'TF ChIP-seq', biosample_summary: 'GM12878', target_label: 'CTCF', lab: '/labs/michael-snyder/', lab_title: 'Michael Snyder, Stanford' }]);
    const fetchSpy = mockFetch({ clone: () => json(hits) });

    const result = await callKeyed(await newSession(), 'search_encode', {
      filters: { 'biosample_ontology.term_name': 'GM12878', assay_title: 'TF ChIP-seq', 'target.label': 'CTCF' }
    });

    expect(portalCalls(fetchSpy)).toEqual([]);
    const asked = cloneCalls(fetchSpy)[0][0].searchParams;
    expect(asked.get('biosample_term_name')).toBe('GM12878');
    expect(asked.get('assay_title')).toBe('TF ChIP-seq');
    expect(asked.get('target_label')).toBe('CTCF');
    expect([...asked.keys()].filter((name) => name.includes('.'))).toEqual([]);
    expect(text(result)).not.toMatch(/clone|snapshot/i);
    expect(text(result)).toContain('- ENCSR000DZN — TF ChIP-seq — GM12878 — target CTCF — Michael Snyder, Stanford');
  });

  it.each([
    ['a filter the clone does not have', { type: 'Experiment', filters: { assay_title: 'TF ChIP-seq', 'replicates.library.biosample.donor.organism.scientific_name': 'Homo sapiens' } }],
    ['a type that is neither File nor Experiment', { type: 'Biosample', query: 'heart' }],
  ])('search_encode with %s goes straight to the portal', async (_, args) => {
    const fetchSpy = mockFetch({ clone: hicClone(), portal: () => json(ctcfSearch) });

    const result = await callKeyed(await newSession(), 'search_encode', args);

    expect(cloneCalls(fetchSpy)).toEqual([]);
    expect(portalCalls(fetchSpy)).toHaveLength(1);
    expect(text(result)).toMatch(new RegExp(`^2 of 38 ${args.type} hits on the ENCODE portal\nhttps://www\\.encodeproject\\.org/search/\\?`));
    expect(text(result)).toContain('Object type: Experiment (38)');
  });

  describe('resolution at load', () => {
    const ENCODE_MAP = `${PORTAL}/files/ENCFF002MQ/@@download/ENCFF002MQ.hic`;
    const ENCODE_TRACK = 'https://encodeproject.org/files/ENCFF004LP/@@download/ENCFF004LP.bedpe.gz';
    const resolved = (url) => json({ accession: 'ENCFFXXXXXX', s3_url: `${S3}/${url.searchParams.get('ref').split('/').pop()}` });

    /** The command a page receives for the tool call, the call acked ok; `mock` installs the fetch mock once the page is in. */
    async function loaded(name, args, mock) {
      const session = await newSession();
      const viewer = await pageIn(session);
      const fetchSpy = mock();
      const call = callKeyed(session, name, args);
      const command = await nextCommand(viewer);
      viewer.send({ type: MessageType.ACK, requestId: command.requestId, ok: true });
      expect((await call).isError).toBeFalsy();
      return { command, fetchSpy };
    }

    it.each([
      ['load_map', { url: ENCODE_MAP, name: 'heart', panel: 'new' }, { type: 'loadMap', url: `${S3}/ENCFF002MQ.hic`, name: 'heart', panel: 'new' }],
      ['load_control_map', { url: ENCODE_MAP, normalization: 'KR' }, { type: 'loadControlMap', url: `${S3}/ENCFF002MQ.hic`, normalization: 'KR' }],
      ['load_track', { url: ENCODE_TRACK, name: 'loops', color: '#ff0000' }, { type: 'loadTrack', url: `${S3}/ENCFF004LP.bedpe.gz`, name: 'loops', color: { r: 255, g: 0, b: 0 } }],
    ])('%s sends the page the S3 link of an ENCODE file link, resolved in one call', async (name, args, sent) => {
      const { command: { requestId, ...command }, fetchSpy } = await loaded(name, args, () => mockFetch({ clone: resolved }));

      expect(command).toEqual(sent);
      expect(fetchSpy).toHaveBeenCalledOnce();
      const [[resolve, init]] = cloneCalls(fetchSpy);
      expect(resolve.pathname).toBe('/resolve-s3/');
      expect(resolve.searchParams.getAll('ref')).toEqual([args.url]);
      expect(init.headers['x-api-key']).toBe('test-encode-key');
    });

    it.each([
      ['load_map', ENCODE_MAP],
      ['load_control_map', ENCODE_MAP],
      ['load_track', ENCODE_TRACK],
    ])('%s sends the ENCODE link unchanged when the clone cannot resolve it or is unavailable', async (name, url) => {
      for (const clone of [
        () => json({ detail: 'No such file' }, 404),
        () => json({ detail: 'File has no S3 object' }, 409),
        () => json({ detail: 'down' }, 503),
        () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); },
        () => json({ accession: 'ENCFF002MQ' }),
      ]) {
        const { command, fetchSpy } = await loaded(name, { url }, () => mockFetch({ clone }));
        expect(command.url).toBe(url);
        expect(cloneCalls(fetchSpy)).toHaveLength(1);
        vi.restoreAllMocks();
      }
    });

    it.each([
      ['load_map', { url: 'https://example.org/a.hic' }],
      ['load_control_map', { url: 'https://www.encodeproject.org/experiments/ENCSR000HRT/' }],
      ['load_track', { url: 'https://example.org/files/t.bw' }],
    ])('%s leaves a URL that is no ENCODE file link alone, asking nothing', async (name, args) => {
      const { command, fetchSpy } = await loaded(name, args, () => mockFetch({ clone: resolved }));

      expect(command.url).toBe(args.url);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('load_track genes still sends the preset, asking nothing', async () => {
      const { command: { requestId, ...command }, fetchSpy } = await loaded('load_track', { url: 'genes' }, () => mockFetch({ clone: resolved }));

      expect(command).toEqual({ type: 'loadTrack', preset: 'genes', name: 'Refseq Select', color: { r: 0, g: 0, b: 0 } });
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('query_encode', () => {
    const rows = { columns: [{ name: 'organ', type: 'String' }, { name: 'n', type: 'UInt64' }], rows: [{ organ: 'heart', n: 38 }], row_count: 1 };
    const schema = { snapshot: '2026-11-06', views: [{ name: 'ENCODE_API.files', columns: [{ name: 's3_url', type: 'Nullable(String)' }] }] };

    it('with a query posts it and its params to the clone and returns the rows as JSON, sending nothing to the page', async () => {
      const session = await newSession();
      const viewer = await pageIn(session);
      const fetchSpy = mockFetch({ clone: () => json(rows) });
      const query = 'SELECT organ, count() AS n FROM ENCODE_API.experiments WHERE organ = {organ:String} GROUP BY organ LIMIT 10';

      const result = await callKeyed(session, 'query_encode', { query, params: { organ: 'heart' } });

      expect(result.isError).toBeFalsy();
      expect(JSON.parse(text(result))).toEqual(rows);
      const [[sql, init]] = cloneCalls(fetchSpy);
      expect([sql.pathname, init.method]).toEqual(['/sql/', 'POST']);
      expect(JSON.parse(init.body)).toEqual({ query, params: { organ: 'heart' } });
      expect(init.headers).toMatchObject({ 'x-api-key': 'test-encode-key', 'content-type': 'application/json' });
      viewer.send({ type: MessageType.JOIN, room: session });
      expect(await viewer.next()).toEqual({ type: MessageType.JOINED, room: session }); // barrier: nothing came before
    });

    it('with no query returns the schema', async () => {
      const fetchSpy = mockFetch({ clone: () => json(schema) });

      const result = await callKeyed(await newSession(), 'query_encode');

      expect(JSON.parse(text(result))).toEqual(schema);
      const [[asked, init]] = cloneCalls(fetchSpy);
      expect([asked.pathname, init.method]).toEqual(['/sql/schema', undefined]);
    });

    it('a query the clone refuses is a tool error carrying the clone\'s detail', async () => {
      mockFetch({ clone: () => json({ detail: 'Code: 47. DB::Exception: Unknown identifier: organn' }, 400) });

      const result = await callKeyed(await newSession(), 'query_encode', { query: 'SELECT organn FROM ENCODE_API.files LIMIT 1' });

      expect(result.isError).toBe(true);
      expect(text(result)).toBe('Error querying ENCODE: Code: 47. DB::Exception: Unknown identifier: organn');
    });

    it('an unavailable clone (e.g. 503, SQL not enabled) is a tool error pointing at the search tools', async () => {
      mockFetch({ clone: () => json({ detail: 'SQL is not enabled' }, 503) });

      const result = await callKeyed(await newSession(), 'query_encode', { query: 'SELECT 1 LIMIT 1' });

      expect(result.isError).toBe(true);
      expect(text(result)).toBe('Error querying ENCODE: the query service is unavailable; try again, or use search_encode_hic or search_encode');
    });

    it('is listed only with the key: the keyed tool list is the recorded contract plus exactly query_encode', async () => {
      const list = async (workerEnv) => (await (await rpc('tools/list', {}, { 'mcp-session-id': await newSession() }, workerEnv)).json()).result.tools;
      const [withKey, withoutKey] = [await list(keyed), await list()];

      expect(withoutKey.map((t) => t.name)).not.toContain('query_encode');
      expect(withKey.filter((t) => t.name !== 'query_encode')).toEqual(withoutKey);
      expect(withKey.map((t) => t.name).sort()).toEqual([...prototypeTools.map((t) => t.name), 'query_encode'].sort());
      const { title, description, inputSchema } = withKey.find((t) => t.name === 'query_encode');
      expect(title).toBe('Query ENCODE with SQL');
      expect(description).toMatch(/^Research ENCODE metadata with read-only ClickHouse SQL:/);
      expect(description).not.toMatch(/clone|snapshot|blocked|redirect/i);
      expect(Object.keys(inputSchema.properties)).toEqual(['query', 'params']);
      expect(inputSchema.properties.query.maxLength).toBe(16000);
      expect(inputSchema.required ?? []).toEqual([]);
    });
  });
});
