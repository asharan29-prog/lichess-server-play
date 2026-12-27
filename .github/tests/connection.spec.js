'use strict';
/* The connection breaks in every way a real one does, and the board ends up right. */
const { test, expect } = require('./harness.js');

const note = app => app.$('#note');
const STREAM = 'GET /api/board/game/stream/*', EVENTS = 'GET /api/stream/event';

async function playing(open, lichess, o = {}) {
  const g = lichess.game({ moves: ['e2e4', 'e7e5'], ...o.game });
  const app = await open(o);
  await app.expectPiece('e5', 'black pawn');
  return { g, app };
}

test('a lost connection is shown plainly, and cleared when it is back', async ({ open, lichess }) => {
  const { app } = await playing(open, lichess);
  await expect(app.$('#status')).toHaveText('Connected');
  lichess.goDown();
  await expect(note(app)).toContainText('Connection lost');
  await expect(app.$('#status')).toHaveText('Reconnecting…');
  await expect(app.$('#boardWrap')).toHaveClass(/stale/);
  lichess.comeBack();
  await expect(note(app)).toBeHidden({ timeout: 12_000 });
  await expect(app.$('#status')).toHaveText('Connected', { timeout: 12_000 });
  await expect(app.$('#boardWrap')).not.toHaveClass(/stale/);
});

test('clocks come from the server again after an outage', async ({ open, lichess }) => {
  const { g, app } = await playing(open, lichess);
  lichess.goDown();
  g.play('g1f3', { by: 'player' }); g.play('b8c6', { by: 'rival' });
  g.time.white = 125_000; g.time.black = 300_000; // much time has passed
  lichess.comeBack();
  await app.expectPiece('c6', 'black knight', { timeout: 12_000 });
  expect(Math.abs(await app.clock('#botPl') - g.remaining('white') / 1000)).toBeLessThan(1.6);
  expect(await app.clock('#topPl')).toBe(300);
});

test('a connection that has gone silent is replaced', async ({ open, lichess }) => {
  const { g, app } = await playing(open, lichess, { clock: true });
  const before = lichess.requests(STREAM).length;
  lichess.muted = true; // nothing arrives any more, but nothing is closed either
  g.play('g1f3', { by: 'player' }); g.play('b8c6', { by: 'rival' });
  await app.page.clock.runFor(17_000);
  await expect.poll(() => lichess.requests(STREAM).length).toBeGreaterThan(before);
  lichess.muted = false; lichess.dropStreams('game');
  await app.page.clock.runFor(10_000);
  await app.expectPiece('c6', 'black knight');
});

test('empty keep-alive lines are enough to keep a quiet game connected', async ({ open, lichess }) => {
  lichess.keepAliveMs = 200; // real time: the page's clock runs faster below
  const { app } = await playing(open, lichess, { clock: true });
  const before = lichess.requests(STREAM).length;
  for (let i = 0; i < 10; i++) { await app.page.clock.runFor(5_000); await app.page.waitForTimeout(250); }
  expect(lichess.requests(STREAM).length).toBe(before);
  await expect(note(app)).toBeHidden();
});

test('a server that sends no keep-alive lines is not asked again and again', async ({ open, lichess }) => {
  lichess.keepAliveMs = 1e9;
  const { app } = await playing(open, lichess, { clock: true });
  const before = lichess.requests(STREAM).length;
  for (let i = 0; i < 30; i++) { await app.page.clock.runFor(10_000); await app.page.waitForTimeout(20); } // five quiet minutes
  expect(lichess.requests(STREAM).length - before).toBeLessThan(6);
});

test('a computer that slept reconnects at once', async ({ open, lichess }) => {
  const { g, app } = await playing(open, lichess, { clock: true });
  lichess.muted = true;
  g.play('g1f3', { by: 'player' }); g.play('b8c6', { by: 'rival' });
  const asleep = lichess.requests(STREAM).length;
  await app.page.clock.fastForward(300_000); // timers fire once, as after opening the lid
  lichess.muted = false;
  await expect.poll(() => lichess.requests(STREAM).length).toBeGreaterThan(asleep);
  await app.page.clock.runFor(2_000);
  await app.expectPiece('c6', 'black knight');
});

test('reconnecting slows down while the server stays broken', async ({ open, lichess }) => {
  const { g, app } = await playing(open, lichess, { clock: true });
  lichess.fail(STREAM, { status: 503, times: 999 });
  const before = lichess.requests(STREAM).length;
  lichess.dropStreams('game');
  for (let i = 0; i < 60; i++) { await app.page.clock.runFor(1_000); await app.page.waitForTimeout(15); }
  const tries = lichess.requests(STREAM).length - before;
  expect(tries).toBeGreaterThan(5); expect(tries).toBeLessThan(16); // a minute of outage
  lichess.heal();
  g.play('g1f3', { by: 'player' });
  await app.page.clock.runFor(10_000);
  await app.expectPiece('f3', 'white knight');
});

test('half a line, a repeated state and an outdated state do no harm', async ({ open, lichess }) => {
  const { g, app } = await playing(open, lichess);
  const old = g.state();
  g.play('g1f3', { by: 'player' }); g.play('b8c6', { by: 'rival' });
  await app.expectPiece('c6', 'black knight');
  g.emit(g.state()); g.emit(g.state());  // repeated
  g.emit(old);                           // outdated: two moves short, with no takeback behind it
  await app.page.waitForTimeout(300);
  expect(await app.pieceAt('c6')).toBe('black knight');
  const s = lichess.stream('game'), text = JSON.stringify({ ...g.state(), moves: g.moves.join(' ') + ' f1c4' });
  g.play('f1c4', { by: 'player', silent: true });
  s.write(text.slice(0, 40)); await app.page.waitForTimeout(200); s.write(text.slice(40) + '\n'); // one line in two pieces
  await app.expectPiece('c4', 'white bishop');
  g.play('f8c5', { by: 'rival', silent: true });
  lichess.stream('game').write('{"type":"gameState","moves":"e2e4 e7'); lichess.dropStreams('game');  // cut off in the middle
  await app.expectPiece('c5', 'black bishop');
});

test('a page opened during an outage finds the running game as soon as Lichess answers', async ({ open, lichess }) => {
  lichess.game({ id: 'livegame', moves: ['e2e4', 'e7e5'] });
  lichess.goDown();
  const app = await open();
  await expect(app.$('#status')).toHaveText('No connection. Trying again…');
  lichess.comeBack();
  await expect(app.$('#gLink')).toHaveAttribute('href', /livegame/, { timeout: 12_000 });
  await app.expectPiece('e5', 'black pawn');
});

test('a game that starts while the event stream is down is still opened', async ({ open, lichess }) => {
  const app = await open();
  await app.page.getByRole('button', { name: 'Play online' }).click();
  await app.page.getByRole('button', { name: /10\+0/ }).click();
  await expect.poll(() => lichess.seeks.size).toBe(1);
  lichess.fail(EVENTS, { status: 502, times: 2 });
  lichess.dropStreams('event');
  await app.page.waitForTimeout(100);
  const g = lichess.startGame({ source: 'lobby' }); for (const s of lichess.seeks) s.end();
  await expect(app.$('#gLink')).toHaveAttribute('href', new RegExp(g.id), { timeout: 10_000 });
  await expect(app.$('#seeking')).toBeHidden();
});

test('the end of a game is shown even if the last message was lost', async ({ open, lichess }) => {
  const { g, app } = await playing(open, lichess);
  lichess.muted = true; g.finish('resign', 'white'); lichess.muted = false; // the stream ends without the final state
  await expect(app.$('#resTxt')).toContainText('You won', { timeout: 10_000 });
  const after = lichess.requests(STREAM).length;
  await app.page.waitForTimeout(2500);
  expect(lichess.requests(STREAM).length).toBe(after); // a finished game is left alone
});

test('when the login expires during a game, the player learns how to go on', async ({ open, lichess }) => {
  const { g, app } = await playing(open, lichess);
  lichess.tokens.clear(); lichess.dropStreams();
  await expect(app.$('#oauthNote')).toContainText('no longer accepts this login', { timeout: 10_000 });
  await expect(app.$('#oauthNote').getByRole('link')).toHaveAttribute('href', 'https://lichess.org/' + g.id);
  await expect(app.$('#login')).toBeVisible();
  const n = lichess.log.length; await app.page.waitForTimeout(3000);
  expect(lichess.log.length).toBe(n); // no hammering with a dead login
});
