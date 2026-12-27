'use strict';
/* A move is sent once, and the player always knows whether it arrived. */
const { test, expect } = require('./harness.js');

const MOVE = 'POST /api/board/game/*/move/*';
const note = app => app.$('#note');

async function myTurn(open, lichess, o = {}) {
  const g = lichess.game({ moves: ['e2e4', 'e7e5'], ...o.game });
  const app = await open(o);
  await app.expectPiece('e5', 'black pawn');
  return { g, app };
}

for (const [name, fault] of [['the server fails', { status: 502 }], ['the connection breaks', { drop: true, times: 9 }]]) {
  test(`when ${name}, the move is shown as not sent and can be sent again`, async ({ open, lichess }) => {
    const { g, app } = await myTurn(open, lichess);
    lichess.fail(MOVE, fault);
    await app.move('g1', 'f3');
    await expect(note(app)).toContainText('Nf3 was not sent', { timeout: 10_000 });
    await app.expectPiece('g1', 'white knight'); // the board shows what Lichess knows
    expect(g.moves).toHaveLength(2);
    lichess.heal();
    await app.page.getByRole('button', { name: 'Send again' }).click();
    await app.expectPiece('f3', 'white knight');
    await expect(note(app)).toBeHidden();
    expect(g.moves).toEqual(['e2e4', 'e7e5', 'g1f3']);
  });
}

test('after a move was not sent, the player can simply play another one', async ({ open, lichess }) => {
  const { g, app } = await myTurn(open, lichess);
  lichess.fail(MOVE, { status: 500 });
  await app.move('g1', 'f3');
  await expect(note(app)).toContainText('Nf3 was not sent');
  await app.move('f1', 'c4');
  await expect.poll(() => g.moves.at(-1)).toBe('f1c4');
  await expect(note(app)).toBeHidden();
  expect(g.moves).toHaveLength(3);
});

test('a move that arrived although the answer was lost is neither reported as lost nor sent again', async ({ open, lichess }) => {
  const { g, app } = await myTurn(open, lichess);
  lichess.fail(MOVE, { lostReply: true });
  await app.move('g1', 'f3');
  await app.expectPiece('f3', 'white knight');
  await app.page.waitForTimeout(1500);
  await expect(note(app)).toBeHidden();
  expect(lichess.moves()).toHaveLength(1);
  g.play('b8c6', { by: 'rival' });
  await app.expectPiece('c6', 'black knight');
});

test('a move that Lichess never answers is checked, then reported as not sent', async ({ open, lichess }) => {
  const { g, app } = await myTurn(open, lichess, { clock: true });
  lichess.fail(MOVE, { hang: true });
  await app.move('g1', 'f3');
  await app.expectPiece('f3', 'white knight');
  await app.page.clock.runFor(9_000);
  await expect(note(app)).toContainText('Nf3 was not sent', { timeout: 10_000 });
  await app.expectPiece('g1', 'white knight');
  expect(g.moves).toHaveLength(2);
});

test('while a move is on its way no second one can be sent', async ({ open, lichess }) => {
  const { g, app } = await myTurn(open, lichess);
  lichess.fail(MOVE, { delay: 1200 });
  await app.move('g1', 'f3');
  await app.expectPiece('f3', 'white knight');
  await app.move('d2', 'd4');
  await app.move('f1', 'c4');
  await app.page.waitForTimeout(1800);
  expect(lichess.sentMoves()).toEqual(['g1f3']);
  expect(g.moves).toHaveLength(3);
});

test('a message about the old position does not take back a move that is on its way', async ({ open, lichess }) => {
  const { g, app } = await myTurn(open, lichess);
  lichess.fail(MOVE, { delay: 1500 });
  await app.move('g1', 'f3');
  await app.expectPiece('f3', 'white knight');
  g.offers.bdraw = true; g.emit(g.state()); // the opponent offers a draw meanwhile
  await expect(app.$('#offer')).toBeVisible();
  expect(await app.pieceAt('f3')).toBe('white knight');
  await expect.poll(() => g.moves.length).toBe(3);
  expect(lichess.moves()).toHaveLength(1);
});

test('after a 429 nothing at all is sent for a full minute, and the player is told', async ({ open, lichess }) => {
  const { g, app } = await myTurn(open, lichess, { clock: true });
  lichess.fail(MOVE, { status: 429 });
  await app.move('g1', 'f3');
  await expect(note(app)).toContainText('Nf3 was not sent. Lichess asked this page to pause');
  await expect(note(app).getByRole('link')).toHaveAttribute('href', 'https://lichess.org/' + g.id);
  const sent = lichess.log.length;
  lichess.dropStreams(); // even broken streams have to wait
  await app.page.getByRole('button', { name: 'Puzzles' }).click();
  await app.page.getByRole('button', { name: 'Lichess TV' }).click();
  await app.page.getByRole('button', { name: 'Play online' }).click();
  await app.page.clock.runFor(55_000);
  await expect(app.$('#noteYes')).toBeDisabled();
  await expect(app.$('#status')).toContainText('Paused by Lichess');
  expect(lichess.log.slice(sent).map(e => e.method + ' ' + e.path)).toEqual([]);
  await app.page.clock.runFor(8_000);
  await expect(app.$('#noteYes')).toBeEnabled();
  await app.$('#noteYes').click();
  await expect.poll(() => g.moves.length).toBe(3);
});

test('the pause after a 429 also holds in another tab and after a reload', async ({ open, lichess }) => {
  const app = await open({ clock: true });
  lichess.fail('GET /api/account/playing', { status: 429 });
  await app.page.getByRole('button', { name: 'Play online' }).click();
  await expect(app.$('#status')).toContainText('Paused by Lichess');
  const sent = lichess.log.length;
  const two = await open({ context: app.context });
  await two.page.getByRole('button', { name: 'Puzzles' }).click();
  await app.page.reload();
  await app.page.waitForTimeout(1500);
  expect(lichess.log.slice(sent).map(e => e.method + ' ' + e.path)).toEqual([]);
});

test('castling written as king takes rook is shown correctly', async ({ open, lichess }) => {
  const g = lichess.game({ variant: 'fromPosition', initialFen: 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1', rookCastling: true });
  const app = await open();
  await expect(app.$('#gInfo')).toContainText('From Position');
  await app.move('e1', 'g1');
  await expect.poll(() => g.moves).toEqual(['e1h1']);
  g.play('e8a8', { by: 'rival' });
  await app.expectPiece('c8', 'black king');
  expect(await app.position()).toMatchObject({ g1: 'white king', f1: 'white rook', c8: 'black king', d8: 'black rook' });
  await app.move('d2', 'd4');
  await expect.poll(() => g.moves.length).toBe(3);
});

test('dropping the king on the rook castles, also as a premove', async ({ open, lichess }) => {
  const g = lichess.game({ moves: ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4'] });
  const app = await open();
  await app.expectPiece('c4', 'white bishop');
  await app.move('e1', 'h1');
  g.play('f8c5', { by: 'rival' });
  await expect.poll(() => g.moves.at(-1)).toMatch(/e1[gh]1/);
  await app.expectPiece('g1', 'white king');
});
