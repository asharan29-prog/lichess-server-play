'use strict';
/*
 * Runs the real, unmodified page in a real browser at its production address, with the network rewired:
 *   lichess.org                      -> the fake server in fake-lichess.js
 *   asharan29-prog.github.io         -> the files of this repository, as GitHub Pages serves them
 *   cdn.jsdelivr.net                 -> the vendored libraries (used only when the page is a local file)
 *   everything else                  -> refused by gateway.js
 * So no test can reach the real lichess.org, and the page's strict Content-Security-Policy stays in force.
 * Before the first page opens, the browser must prove on a neutral host name that this wiring holds.
 */
const { test: base, expect } = require('playwright/test');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http2 = require('node:http2');
const { FakeLichess } = require('./fake-lichess.js');
const { Gateway } = require('./gateway.js');

const ROOT = path.resolve(process.env.SITE_ROOT || path.join(__dirname, '../..'));
const SITE = 'https://asharan29-prog.github.io', PAGE = SITE + '/lichess-server-play/';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.md': 'text/markdown' };
const CDN = {
  '/npm/chessground@9.2.1/dist/chessground.min.js': 'chessground.min.js', '/npm/chess.js@1.4.0/dist/esm/chess.js': 'chess.js',
  '/npm/stockfish@10.0.2/src/stockfish.asm.js': 'stockfish.asm.js',
  ...Object.fromEntries(['base', 'brown', 'cburnett'].map(n => [`/npm/chessground@9.2.1/assets/chessground.${n}.css`, `chessground.${n}.css`])),
};

function certificate() {
  // Made on the spot and thrown away: no key belongs in a public repository.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-lichess-'));
  const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const pair = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  fs.rmSync(dir, { recursive: true });
  return pair;
}

function siteServer(pair) {
  const server = http2.createSecureServer({ ...pair, allowHTTP1: true }, (req, res) => {
    const host = (req.headers[':authority'] || req.headers.host || '').split(':')[0], p = decodeURIComponent(req.url.split('?')[0]);
    let file = null;
    if (host === 'wiring.test') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('local'); }
    if (host === 'cdn.jsdelivr.net') file = CDN[p] && path.join(ROOT, 'vendor', CDN[p]);
    else if (p.startsWith('/lichess-server-play/')) {
      const rel = p.slice('/lichess-server-play/'.length) || 'index.html';
      if (!/(^|\/)(\.git|\.github)(\/|$)|\.\./.test(rel)) file = path.join(ROOT, rel); // Pages leaves those two out
    }
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'access-control-allow-origin': '*' });
    res.end(fs.readFileSync(file));
  });
  server.on('sessionError', () => {});
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

/** What a player does and sees on one page. */
class App {
  constructor(page) { this.page = page; this.errors = []; page.on('pageerror', e => this.errors.push(e.message)); }
  $(sel) { return this.page.locator(sel); }
  /** Pieces the player sees, e.g. { e4: 'white pawn' }, read from the drawn board. */
  position(board = '#board') {
    return this.page.evaluate(b => Object.fromEntries([...document.querySelectorAll(b + ' cg-board piece')]
      .filter(p => p.cgKey && !p.classList.contains('fading')).map(p => [p.cgKey, p.className.replace(/ (anim|dragging)/g, '')])), board);
  }
  async pieceAt(sq, board) { return (await this.position(board))[sq] || null; }
  async expectPiece(sq, piece, o = {}) { await expect.poll(() => this.pieceAt(sq, o.board), { message: `piece on ${sq}`, timeout: o.timeout ?? 5000 }).toBe(piece); }
  /** Centre of a square on the screen, from where the board is drawn right now. */
  async xy(sq, board = '#board') {
    return this.page.evaluate(([b, sq]) => {
      const r = document.querySelector(b + ' cg-board').getBoundingClientRect();
      const black = document.querySelector(b).classList.contains('orientation-black');
      let f = sq.charCodeAt(0) - 97, k = 8 - +sq[1]; if (black) { f = 7 - f; k = 7 - k; }
      return { x: r.left + (f + .5) * r.width / 8, y: r.top + (k + .5) * r.height / 8 };
    }, [board, sq]);
  }
  async click(sq, board) { const { x, y } = await this.xy(sq, board); await this.page.mouse.click(x, y); }
  async tap(sq, board) { const { x, y } = await this.xy(sq, board); await this.page.touchscreen.tap(x, y); }
  async move(from, to, board) { await this.click(from, board); await this.click(to, board); }
  async drag(from, to, board) {
    const a = await this.xy(from, board), b = await this.xy(to, board);
    await this.page.mouse.move(a.x, a.y); await this.page.mouse.down(); await this.page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 3 });
    await this.page.mouse.move(b.x, b.y, { steps: 3 }); await this.page.mouse.up();
  }
  /** The player's own clock, in seconds. */
  async clock(which = '#botPl') {
    const t = (await this.$(which + ' .clock').textContent()).trim(); const p = t.split(':').map(Number);
    return p.some(Number.isNaN) ? t : p.reduce((a, x) => a * 60 + x, 0);
  }
}

const test = base.extend({
  net: [async ({}, use) => {
    const { Chess } = await import('data:text/javascript;base64,' + fs.readFileSync(path.join(ROOT, 'vendor/chess.js')).toString('base64'));
    const pair = certificate(), lichess = await new FakeLichess({ ...pair, Chess }).start(), site = await siteServer(pair);
    const at = site.address().port;
    const gateway = await new Gateway({ 'lichess.org': lichess.port, 'asharan29-prog.github.io': at, 'cdn.jsdelivr.net': at, 'wiring.test': at }).start();
    await use({ lichess, gateway });
    await gateway.stop(); await lichess.stop(); site.close();
  }, { scope: 'worker' }],
  browser: [async ({ net, playwright }, use) => {
    const browser = await playwright.chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || undefined,
      proxy: { server: net.gateway.url },
      args: ['--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1', '--ignore-certificate-errors'],
    });
    const probe = await browser.newPage({ ignoreHTTPSErrors: true });
    const local = await probe.goto('https://wiring.test/').then(r => r.text());
    const outside = await probe.goto('https://example.com/').then(() => 'reached', () => 'refused');
    await probe.context().close();
    if (local !== 'local' || outside !== 'refused') { await browser.close(); throw new Error('The test browser is not cut off from the internet. No test was run.'); }
    await use(browser); await browser.close();
  }, { scope: 'worker' }],
  lichess: async ({ net }, use) => { net.lichess.reset(); await use(net.lichess); net.lichess.reset(); },
  /** open({ token, context options }) -> App, already loaded. Several calls give separate browsers; pass `context` to add a tab. */
  open: async ({ browser, lichess }, use, info) => {
    const made = [];
    await use(async ({ token = 'tok-player', context, clock, url = PAGE, wait = true, ...options } = {}) => {
      if (!context) {
        context = await browser.newContext({
          ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 }, ...options,
          storageState: token ? { cookies: [], origins: [{ origin: SITE, localStorage: [{ name: 'lichessToken', value: token }] }] } : undefined,
        });
        made.push(context);
      }
      const app = new App(await context.newPage());
      app.context = context;
      app.page.on('response', r => { if (r.url().startsWith('https://lichess.org/') && r.headers()['x-fake-lichess'] !== '1') app.errors.push('NOT THE FAKE SERVER: ' + r.url()); });
      if (clock) await app.page.clock.install();
      await app.page.goto(url);
      if (wait) await app.page.waitForFunction(() => window.lc && document.querySelector('#lBoard cg-board piece'));
      return app;
    });
    for (const c of made) await c.close();
  },
});

module.exports = { test, expect, PAGE, SITE, ROOT, App };
