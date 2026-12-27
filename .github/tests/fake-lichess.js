'use strict';
/*
 * A local stand-in for lichess.org, for tests only. Nothing here talks to the internet.
 *
 * It implements the part of the API the page uses (login, account, event stream, game stream, moves,
 * draw/takeback/resign/abort/claim, chat, seeks, challenges, puzzles, TV) the way the API reference
 * describes it, and it can misbehave on request: drop, stall, delay, answer 429 or 5xx, lose a reply after
 * doing the work, send half a line, and repeat or replay old events.
 */
const http2 = require('node:http2');
const crypto = require('node:crypto');

const HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'Origin, Authorization, If-Modified-Since, Cache-Control, Content-Type',
  'access-control-allow-methods': 'OPTIONS, GET, POST, PUT, DELETE',
  'x-fake-lichess': '1',
};
const VARIANTS = {
  standard: 'Standard', chess960: 'Chess960', crazyhouse: 'Crazyhouse', antichess: 'Antichess', atomic: 'Atomic',
  horde: 'Horde', kingOfTheHill: 'King of the Hill', racingKings: 'Racing Kings', threeCheck: 'Three-check', fromPosition: 'From Position',
};
// Variants whose moves chess.js can check. The others accept whatever is sent.
const CHECKED = new Set(['standard', 'fromPosition', 'kingOfTheHill', 'threeCheck']);
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const other = c => (c === 'white' ? 'black' : 'white');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const globToRe = g => new RegExp('^' + g.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^ ]*') + '$');

class Stream {
  constructor(server, res, kind, info) {
    Object.assign(this, { server, res, kind, ...info, open: true });
    res.writeHead(200, { ...HEADERS, 'content-type': 'application/x-ndjson' });
    if (res.flushHeaders) res.flushHeaders();
    this.keepAlive = setInterval(() => this.write('\n'), server.keepAliveMs);
    res.on('close', () => { this.open = false; clearInterval(this.keepAlive); server.streams.delete(this); });
    server.streams.add(this);
  }
  write(text) { if (this.open && !this.server.muted) this.res.write(text); }
  send(obj) { this.write(JSON.stringify(obj) + '\n'); }
  /** The server ends the response normally. */
  end() { if (this.open) { this.open = false; this.res.end(); } }
  /** The connection breaks. */
  drop() { if (this.open) { this.open = false; abort(this.res); } }
}

function abort(res) {
  if (res.stream && res.stream.close) res.stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
  else if (res.socket) res.socket.destroy();
}

class Game {
  constructor(server, o = {}) {
    Object.assign(this, {
      id: server.newId(), variant: 'standard', initialFen: 'startpos', white: 'player', black: 'rival',
      initial: 600_000, increment: 0, daysPerTurn: undefined, unlimited: false, rated: false, speed: 'rapid',
      status: 'started', winner: undefined, source: 'friend', rookCastling: false, createdAt: Date.now(), expiration: undefined,
    }, o);
    this.server = server;
    const moves = o.moves || [];
    this.moves = [];
    this.offers = {};
    this.time = { white: o.wtime ?? this.initial, black: o.btime ?? this.initial };
    this.turnStartedAt = null;
    this.checked = CHECKED.has(this.variant);
    if (this.checked) this.chess = new server.Chess(this.initialFen === 'startpos' ? START_FEN : this.initialFen);
    for (const m of moves) this.play(m, { silent: true, free: true });
  }
  get timed() { return !this.daysPerTurn && !this.unlimited; }
  get over() { return this.status !== 'started' && this.status !== 'created'; }
  get turn() {
    const first = this.initialFen !== 'startpos' && this.initialFen.split(' ')[1] === 'b' ? 'black' : 'white';
    return this.moves.length % 2 ? other(first) : first;
  }
  colorOf(user) { return this.white === user ? 'white' : this.black === user ? 'black' : null; }
  opponentOf(user) { return this.white === user ? this.black : this.white; }
  remaining(color) {
    const spent = this.turnStartedAt != null && color === this.turn && !this.over ? Date.now() - this.turnStartedAt : 0;
    return Math.max(0, Math.round(this.time[color] - spent));
  }
  state() {
    const timed = this.timed;
    const s = {
      type: 'gameState', moves: this.moves.join(' '),
      wtime: timed ? this.remaining('white') : 2147483647, btime: timed ? this.remaining('black') : 2147483647,
      winc: timed ? this.increment : 0, binc: timed ? this.increment : 0, status: this.status,
    };
    if (this.winner) s.winner = this.winner;
    for (const k of ['wdraw', 'bdraw', 'wtakeback', 'btakeback']) if (this.offers[k]) s[k] = true;
    if (this.expiration && this.moves.length < 2 && !this.over) s.expiration = this.expiration;
    return s;
  }
  playerJson(color) {
    const u = this[color];
    if (/^ai\d$/.test(u)) return { aiLevel: +u[2] };
    return { id: u, name: this.server.users[u]?.username || u, title: null, rating: 1500 };
  }
  full() {
    const f = {
      type: 'gameFull', id: this.id, variant: { key: this.variant, name: VARIANTS[this.variant], short: this.variant },
      speed: this.speed, perf: { name: this.speed }, rated: this.rated, createdAt: this.createdAt,
      white: this.playerJson('white'), black: this.playerJson('black'), initialFen: this.initialFen, state: this.state(),
    };
    if (this.timed) f.clock = { initial: this.initial, increment: this.increment };
    if (this.daysPerTurn) f.daysPerTurn = this.daysPerTurn;
    return f;
  }
  info(user) {
    const color = this.colorOf(user), opp = this.opponentOf(user);
    const i = {
      fullId: this.id + 'abcd', gameId: this.id, fen: this.chess ? this.chess.fen() : START_FEN, color,
      lastMove: this.moves.at(-1) || '', source: this.source, status: { id: 20, name: this.status },
      variant: { key: this.variant, name: VARIANTS[this.variant] }, speed: this.speed, perf: this.speed, rated: this.rated,
      hasMoved: this.moves.length > (color === 'white' ? 0 : 1),
      opponent: /^ai\d$/.test(opp) ? { id: null, username: 'Stockfish level ' + opp[2], ai: +opp[2] } : { id: opp, username: this.server.users[opp]?.username || opp, rating: 1500 },
      isMyTurn: this.turn === color, compat: { bot: false, board: this.timed ? this.speed !== 'blitz' && this.speed !== 'bullet' : true }, id: this.id,
    };
    if (this.timed) i.secondsLeft = Math.round(this.remaining(color) / 1000);
    return i;
  }
  streams() { return [...this.server.streams].filter(s => s.kind === 'game' && s.gameId === this.id); }
  emit(obj) { for (const s of this.streams()) s.send(obj); }
  /** Plays a move. Returns an error text, or null when it was played. */
  play(uci, { by, silent, free } = {}) {
    if (this.over) return 'Not your turn, or game already over';
    if (by && this.colorOf(by) !== this.turn) return 'Not your turn, or game already over';
    const color = this.turn;
    if (this.checked) {
      let to = uci.slice(2, 4);
      const from = uci.slice(0, 2), king = this.chess.get(from), rook = this.chess.get(to);
      if (king?.type === 'k' && rook?.type === 'r' && rook.color === king.color) to = (to[0] > from[0] ? 'g' : 'c') + to[1];
      let m;
      try { m = this.chess.move({ from, to, promotion: uci[4] }); } catch { return `Piece on ${from} cannot move to ${to}`; }
      if (this.rookCastling && /[kq]/.test(m.flags)) uci = from + (m.flags.includes('k') ? 'h' : 'a') + from[1];
      else uci = m.from + m.to + (m.promotion || '');
    }
    const now = Date.now();
    if (this.timed && !free) {
      if (this.turnStartedAt != null) {
        const left = this.time[color] - (now - this.turnStartedAt);
        if (left <= 0) { this.time[color] = 0; this.finish('outoftime', other(color)); return 'Not your turn, or game already over'; }
        this.time[color] = left + this.increment;
      }
    }
    this.moves.push(uci);
    this.offers = {};
    this.turnStartedAt = this.timed && this.moves.length >= 2 ? now : null;
    if (this.checked) {
      if (this.chess.isCheckmate()) return this.finish('mate', color), null;
      if (this.chess.isStalemate()) return this.finish('stalemate'), null;
      if (this.chess.isInsufficientMaterial()) return this.finish('draw'), null;
    }
    if (!silent) this.emit(this.state());
    return null;
  }
  undo(n) {
    this.moves.splice(-n, n); if (this.checked) for (let i = 0; i < n; i++) this.chess.undo();
    this.offers = {}; this.emit(this.state());
  }
  finish(status, winner) {
    if (this.over) return;
    const now = { white: this.remaining('white'), black: this.remaining('black') };
    this.time = now; this.turnStartedAt = null; this.status = status; this.winner = winner; this.offers = {};
    this.emit(this.state());
    for (const s of this.streams()) s.end();
    for (const u of [this.white, this.black]) this.server.event(u, { type: 'gameFinish', game: this.info(u) });
  }
}

class FakeLichess {
  constructor({ key, cert, Chess }) {
    this.Chess = Chess;
    this.server = http2.createSecureServer({ key, cert, allowHTTP1: true }, (req, res) => {
      res.on('error', () => {});
      this.handle(req, res).catch(e => { console.error('fake lichess:', e); try { this.json(res, 500, { error: String(e) }); } catch { abort(res); } });
    });
    this.sockets = new Set();
    this.server.on('secureConnection', s => { this.sockets.add(s); s.on('error', () => {}); s.on('close', () => this.sockets.delete(s)); });
    this.server.on('connection', s => { s.on('error', () => {}); if (this.down) s.destroy(); });
    this.server.on('sessionError', () => {});
    this.streams = new Set();
    this.reset();
  }
  start() { return new Promise(r => this.server.listen(0, '127.0.0.1', () => { this.port = this.server.address().port; r(this); })); }
  stop() { this.reset(); for (const s of this.sockets) s.destroy(); return new Promise(r => this.server.close(() => r())); }

  /** Back to an empty, well-behaved server. Called before every test. */
  reset() {
    for (const s of this.streams || []) s.drop();
    for (const s of this.sockets || []) s.destroy();
    this.down = false; this.muted = false; this.keepAliveMs = 7000;
    this.users = { player: { id: 'player', username: 'Player' }, rival: { id: 'rival', username: 'Rival' }, second: { id: 'second', username: 'Second' } };
    this.tokens = new Map([['tok-player', { user: 'player', scopes: ['board:play', 'challenge:read', 'challenge:write', 'puzzle:read'] }]]);
    this.codes = new Map(); this.games = new Map(); this.challenges = new Map(); this.seeks = new Set();
    this.log = []; this.faults = []; this.ids = 0; this.puzzleNo = 0; this.oauth = { deny: false, requests: [] };
    // Lichess ends an older stream of the same game when the same browser opens another one.
    this.oneStreamPerGame = true;
  }
  newId() { this.ids++; return 'game' + String(this.ids).padStart(4, '0'); }
  game(o) { const g = new Game(this, o); this.games.set(g.id, g); return g; }
  /** Creates a game and announces it, as when a seek or challenge is accepted. */
  startGame(o) { const g = this.game(o); for (const u of [g.white, g.black]) this.event(u, { type: 'gameStart', game: g.info(u) }); return g; }
  challenge(o = {}) {
    const variant = o.variant || 'standard';
    const c = {
      id: o.id || this.newId(), url: 'https://lichess.org/x', status: 'created', challenger: { id: 'rival', name: 'Rival', rating: 1500 },
      destUser: { id: 'player', name: 'Player', rating: 1500 }, variant: { key: variant, name: VARIANTS[variant], short: variant }, rated: false, speed: 'rapid',
      timeControl: { type: 'clock', limit: 600, increment: 0, show: '10+0' }, color: 'random', finalColor: 'white', perf: { icon: '', name: 'Rapid' }, ...o.over,
    };
    this.challenges.set(c.id, c);
    for (const u of [c.challenger.id, c.destUser.id]) this.event(u, { type: 'challenge', challenge: c, compat: { bot: false, board: true } });
    return c;
  }

  /* ---- misbehaviour ---- */
  /** fail('POST /api/board/game/STAR/move/STAR', { status | drop | hang | lostReply | delay, times }) where STAR is an asterisk */
  fail(pattern, o) { const f = { re: globToRe(pattern), times: 1, ...o }; this.faults.push(f); return f; }
  heal() { this.faults = []; }
  /** Every open connection breaks at once; new ones work. */
  dropConnections() { for (const s of [...this.sockets]) s.destroy(); }
  dropStreams(kind) { for (const s of [...this.streams]) if (!kind || s.kind === kind) s.drop(); }
  goDown() { this.down = true; this.dropConnections(); }
  comeBack() { this.down = false; }
  stream(kind) { return [...this.streams].filter(s => s.kind === kind).at(-1); }
  event(user, obj) { for (const s of this.streams) if (s.kind === 'event' && s.user === user) s.send(obj); }
  requests(pattern) { const re = globToRe(pattern); return this.log.filter(e => re.test(e.method + ' ' + e.path)); }
  moves() { return this.log.filter(e => e.method === 'POST' && /\/move\//.test(e.path)); }
  sentMoves() { return this.moves().map(e => e.path.split('/').at(-1)); }

  /* ---- http ---- */
  json(res, status, obj, headers) { if (res.headersSent || res.destroyed) return; res.writeHead(status, { ...HEADERS, 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); }
  async handle(req, res) {
    const url = new URL(req.url, 'https://lichess.org'), path = url.pathname, method = req.method;
    if (method === 'OPTIONS') { res.writeHead(204, HEADERS); return res.end(); }
    let raw = ''; for await (const c of req) raw += c;
    const body = Object.fromEntries(new URLSearchParams(raw));
    const token = (req.headers.authorization || '').replace(/^Bearer /, '') || null;
    const entry = { method, path, query: Object.fromEntries(url.searchParams), body, token, at: Date.now(), status: 0 };
    this.log.push(entry);
    const writeHead = res.writeHead; res.writeHead = function (s, ...a) { entry.status = s; return writeHead.call(this, s, ...a); };

    const fault = this.faults.find(f => f.times > 0 && f.re.test(method + ' ' + path));
    if (fault) {
      fault.times--;
      if (fault.delay) await sleep(fault.delay);
      if (fault.drop) return abort(res);
      if (fault.hang) return; // no answer, nothing done
      if (fault.status) return this.json(res, fault.status, fault.body || { error: fault.status === 429 ? 'Too many requests. Try again later.' : 'Server error ' + fault.status });
    }
    const out = await this.route(method, path, url, body, token, res, entry);
    if (!out) return; // a stream, a redirect, or already answered
    if (fault?.lostReply) return abort(res); // the work was done, the answer is lost
    if (fault?.neverReply) return;
    this.json(res, out[0], out[1]);
  }
  async route(method, path, url, body, token, res, entry) {
    const is = (m, re) => (method === m ? path.match(re) : null);
    let m;
    if (is('GET', /^\/oauth$/)) {
      const q = Object.fromEntries(url.searchParams); this.oauth.requests.push(q);
      const back = new URL(q.redirect_uri);
      if (this.oauth.deny) back.searchParams.set('error', 'access_denied');
      else { const code = 'liu_' + crypto.randomBytes(6).toString('hex'); this.codes.set(code, q); back.searchParams.set('code', code); }
      back.searchParams.set('state', q.state);
      res.writeHead(302, { location: back.href }); res.end(); return null;
    }
    if (is('POST', /^\/api\/token$/)) {
      const q = this.codes.get(body.code); this.codes.delete(body.code);
      const hash = crypto.createHash('sha256').update(body.code_verifier || '').digest('base64url');
      if (!q || hash !== q.code_challenge || body.redirect_uri !== q.redirect_uri || body.client_id !== q.client_id) return [400, { error: 'invalid_grant' }];
      const t = 'lio_' + crypto.randomBytes(8).toString('hex'); this.tokens.set(t, { user: 'player', scopes: (q.scope || '').split(' ') });
      return [200, { token_type: 'Bearer', access_token: t, expires_in: 31536000 }];
    }
    const auth = token && this.tokens.get(token);
    if (is('DELETE', /^\/api\/token$/)) { this.tokens.delete(token); res.writeHead(204, HEADERS); res.end(); return null; }

    if (is('GET', /^\/api\/puzzle\/next$/)) {
      if (token && !auth) return [401, { error: 'No such token' }];
      if (auth && !auth.scopes.includes('puzzle:read')) return [403, { error: 'Missing scope: puzzle:read' }];
      return [200, puzzle('next' + ++this.puzzleNo)];
    }
    if (is('GET', /^\/api\/puzzle\/daily$/)) return [200, puzzle('daily')];
    if (is('GET', /^\/api\/tv\/(\w+\/)?feed$/)) {
      const s = new Stream(this, res, 'tv', {});
      s.send({ t: 'featured', d: { id: 'tvgame01', orientation: 'white', players: [{ color: 'white', user: { name: 'WhiteTv', id: 'whitetv' }, rating: 2900, seconds: 60 }, { color: 'black', user: { name: 'BlackTv', id: 'blacktv' }, rating: 2890, seconds: 60 }], fen: START_FEN } });
      return null;
    }

    if (!auth) return [401, { error: 'No such token' }];
    const me = auth.user;
    if (is('GET', /^\/api\/account$/)) return [200, this.users[me]];
    if (is('GET', /^\/api\/account\/playing$/)) return [200, { nowPlaying: [...this.games.values()].filter(g => !g.over && g.colorOf(me)).map(g => g.info(me)) }];
    if (is('GET', /^\/api\/stream\/event$/)) {
      for (const s of [...this.streams]) if (s.kind === 'event' && s.token === token) s.end(); // only one per token
      const s = new Stream(this, res, 'event', { token, user: me });
      for (const c of this.challenges.values()) if (c.challenger.id === me || c.destUser?.id === me) s.send({ type: 'challenge', challenge: c, compat: { board: true } });
      for (const g of this.games.values()) if (!g.over && g.colorOf(me)) s.send({ type: 'gameStart', game: g.info(me) });
      return null;
    }
    if (is('POST', /^\/api\/board\/seek$/)) { const s = new Stream(this, res, 'seek', { token, user: me, body }); this.seeks.add(s); res.on('close', () => this.seeks.delete(s)); return null; }
    if ((m = is('GET', /^\/api\/board\/game\/stream\/(\w+)$/))) {
      const g = this.games.get(m[1]); if (!g || !g.colorOf(me)) return [404, { error: 'No such game' }];
      if (this.oneStreamPerGame) for (const s of [...this.streams]) if (s.kind === 'game' && s.gameId === g.id && s.user === me) s.end();
      const s = new Stream(this, res, 'game', { token, user: me, gameId: g.id });
      s.send(g.full()); if (g.over) s.end();
      return null;
    }
    if ((m = is('POST', /^\/api\/board\/game\/(\w+)\/(.+)$/))) {
      const g = this.games.get(m[1]), act = m[2]; if (!g || !g.colorOf(me)) return [404, { error: 'No such game' }];
      const mine = g.colorOf(me)[0], theirs = other(g.colorOf(me))[0];
      if (act.startsWith('move/')) { const err = g.play(act.slice(5), { by: me }); return err ? [400, { error: err }] : [200, { ok: true }]; }
      if (g.over) return [400, { error: 'This game is over' }];
      if (act === 'resign') { g.finish('resign', other(g.colorOf(me))); return [200, { ok: true }]; }
      if (act === 'abort') { if (g.moves.length >= 2) return [400, { error: 'This game can no longer be aborted' }]; g.finish('aborted'); return [200, { ok: true }]; }
      if (act === 'claim-victory') { if (!g.goneClaim) return [400, { error: 'Cannot claim' }]; g.finish('timeout', g.colorOf(me)); return [200, { ok: true }]; }
      if ((m = act.match(/^(draw|takeback)\/(yes|no)$/))) {
        const [, kind, yn] = m;
        if (yn === 'no') delete g.offers[theirs + kind];
        else if (g.offers[theirs + kind]) { if (kind === 'draw') { g.finish('draw'); return [200, { ok: true }]; } g.undo(g.turn === g.colorOf(me) ? 1 : 2); return [200, { ok: true }]; }
        else g.offers[mine + kind] = true;
        g.emit(g.state()); return [200, { ok: true }];
      }
      if (act === 'chat') { g.emit({ type: 'chatLine', room: body.room, username: this.users[me].username, text: body.text }); return [200, { ok: true }]; }
      return [404, { error: 'Not found' }];
    }
    if (is('POST', /^\/api\/challenge\/ai$/)) {
      const color = body.color === 'black' ? 'black' : 'white', ai = 'ai' + body.level;
      const g = this.startGame({ [color]: me, [other(color)]: ai, initial: +(body['clock.limit'] || 0) * 1000 || 600000, increment: +(body['clock.increment'] || 0) * 1000, unlimited: !body['clock.limit'], source: 'ai' });
      return [201, { id: g.id }];
    }
    if ((m = is('POST', /^\/api\/challenge\/(\w+)\/(accept|decline|cancel)$/))) {
      const c = this.challenges.get(m[1]); if (!c) return [404, { error: 'Not found' }];
      this.challenges.delete(c.id);
      if (m[2] === 'accept') this.startGame({ id: c.id, white: c.destUser.id, black: c.challenger.id, variant: c.variant.key, rated: c.rated });
      else if (m[2] === 'decline') { entry.reason = body.reason; this.event(c.challenger.id, { type: 'challengeDeclined', challenge: { ...c, declineReason: 'no', declineReasonKey: body.reason || 'generic' } }); }
      return [200, { ok: true }];
    }
    if ((m = is('POST', /^\/api\/challenge\/([\w-]+)$/))) {
      const to = m[1].toLowerCase(); if (!this.users[to]) return [404, { error: 'No such user: ' + m[1] }];
      const c = this.challenge({ over: { challenger: { id: me, name: this.users[me].username }, destUser: { id: to, name: this.users[to].username } } });
      return [200, c];
    }
    return [404, { error: 'Not found: ' + method + ' ' + path }];
  }
}

// Black to play and mate in one: Nf3#
function puzzle(id) {
  return {
    game: { id: 'pzgame01', perf: { key: 'rapid', name: 'Rapid' }, rated: true, players: [], pgn: 'e4 e5 Nf3 Nc6 Bc4 Nd4 Nxe5 Qg5 Nxf7 Qxg2 Rf1 Qxe4+ Be2', clock: '3+0' },
    puzzle: { id, rating: 1500, plays: 100, solution: ['d4f3'], themes: ['mateIn1', 'smotheredMate'], initialPly: 13 },
  };
}

module.exports = { FakeLichess, START_FEN };
