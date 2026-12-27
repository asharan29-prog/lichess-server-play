'use strict';
/* The five bugs found by the audit, each reproduced against the real page. */
const { test, expect } = require('./harness.js');

const PROMOTION = '8/P6k/8/8/8/8/7K/8 w - - 0 1';

test.describe('1. the game stream', () => {
  test('reconnects after a network blip and shows the moves played meanwhile', async ({ open, lichess }) => {
    const g = lichess.game({ moves: ['e2e4', 'e7e5'] });
    const app = await open();
    await app.expectPiece('e5', 'black pawn');
    lichess.goDown();
    await app.page.waitForTimeout(300);
    g.play('g1f3', { by: 'player' }); // as if played from another device
    g.play('b8c6', { by: 'rival' });
    lichess.comeBack();
    await app.expectPiece('c6', 'black knight', { timeout: 10_000 });
    await app.expectPiece('f3', 'white knight');
  });
});

test.describe('2. the event stream', () => {
  test('does not pull the player out of a live game when it reconnects', async ({ open, lichess }) => {
    const live = lichess.game({ id: 'livegame', moves: ['e2e4', 'e7e5'] });
    const app = await open();
    await expect(app.$('#gLink')).toHaveAttribute('href', /livegame/);
    lichess.game({ id: 'slowgame', daysPerTurn: 3, speed: 'correspondence', moves: ['d2d4'] }); // another ongoing game, listed on every reconnect
    lichess.dropStreams('event');
    await expect.poll(() => lichess.requests('GET /api/stream/event').length, { timeout: 15_000 }).toBeGreaterThan(1);
    await app.page.waitForTimeout(500);
    await expect(app.$('#gLink')).toHaveAttribute('href', /livegame/);
    live.play('g1f3', { by: 'player' });
    await app.expectPiece('f3', 'white knight');
  });

  test('two open tabs do not take turns throwing each other off', async ({ open, lichess }) => {
    lichess.game({ id: 'livegame', moves: ['e2e4', 'e7e5'] });
    lichess.game({ id: 'slowgame', daysPerTurn: 3, speed: 'correspondence', moves: ['d2d4'] });
    const one = await open();
    const two = await open({ context: one.context });
    await two.page.waitForTimeout(1000);
    const before = lichess.requests('GET /api/stream/event').length;
    await two.page.waitForTimeout(12_000);
    expect(lichess.requests('GET /api/stream/event').length - before).toBeLessThanOrEqual(1);
  });
});

test.describe('3. the promotion picker', () => {
  test('Escape puts the pawn back, sends nothing, and the move can be made again', async ({ open, lichess }) => {
    const g = lichess.game({ variant: 'fromPosition', initialFen: PROMOTION });
    const app = await open();
    await app.expectPiece('a7', 'white pawn');
    await app.move('a7', 'a8');
    await expect(app.$('#promo')).toBeVisible();
    await app.page.keyboard.press('Escape');
    await expect(app.$('#promo')).toBeHidden();
    await app.expectPiece('a7', 'white pawn');
    expect(lichess.sentMoves()).toEqual([]);
    await app.move('a7', 'a8');
    await app.page.getByRole('button', { name: 'Promote to queen' }).click();
    await expect.poll(() => g.moves).toEqual(['a7a8q']);
  });
});

test.describe('4. puzzles for signed-in players', () => {
  test('the login asks for the puzzle:read permission', async ({ open, lichess }) => {
    const app = await open({ token: null });
    await app.page.getByRole('button', { name: 'Play online' }).click();
    await expect(app.$('#tokLink')).toHaveAttribute('href', /scopes\[\]=puzzle:read/);
    await app.page.getByRole('button', { name: 'Log in with Lichess' }).click();
    await expect(app.$('#who')).toHaveText('Player');
    expect(lichess.oauth.requests[0].scope.split(' ')).toContain('puzzle:read');
  });

  test('a login made before that permission existed still gets a new puzzle each time', async ({ open, lichess }) => {
    lichess.tokens.set('tok-old', { user: 'player', scopes: ['board:play', 'challenge:read', 'challenge:write'] });
    const app = await open({ token: 'tok-old' });
    await app.page.getByRole('button', { name: 'Puzzles' }).click();
    const seen = [];
    for (let i = 0; i < 3; i++) {
      await expect(app.$('#pMsg')).toContainText('Your turn');
      seen.push(await app.$('#pLink').getAttribute('href'));
      await app.page.getByRole('button', { name: 'Next puzzle' }).click();
      await app.page.waitForTimeout(200);
    }
    expect(new Set(seen).size).toBe(3);
  });
});

test.describe('5. variants this board cannot play correctly', () => {
  for (const variant of ['chess960', 'crazyhouse', 'antichess', 'atomic', 'horde', 'racingKings']) {
    test(`a ${variant} challenge cannot be accepted here`, async ({ open, lichess }) => {
      const app = await open();
      await app.page.getByRole('button', { name: 'Play online' }).click();
      lichess.challenge({ variant });
      const item = app.$('#incoming .item');
      await expect(item).toContainText('Rival');
      await expect(item.getByRole('button', { name: 'Accept' })).toHaveCount(0);
      await expect(item.getByRole('button', { name: 'Decline' })).toBeVisible();
    });
  }
  for (const variant of ['standard', 'kingOfTheHill', 'threeCheck', 'fromPosition']) {
    test(`a ${variant} challenge can be accepted`, async ({ open, lichess }) => {
      const app = await open();
      await app.page.getByRole('button', { name: 'Play online' }).click();
      const c = lichess.challenge({ variant });
      await app.$('#incoming .item').getByRole('button', { name: 'Accept' }).click();
      await expect(app.$('#gLink')).toHaveAttribute('href', new RegExp(c.id));
    });
  }
  test('an ongoing Chess960 game does not open on a board that would show it wrongly', async ({ open, lichess }) => {
    // White has castled king-to-rook from b1/a1, which chess.js cannot replay
    lichess.game({ id: 'fischer1', variant: 'chess960', initialFen: 'rknbbqnr/pppppppp/8/8/8/8/PPPPPPPP/RKNBBQNR w KQkq - 0 1', moves: ['g1f3', 'g8f6', 'e2e4', 'e7e5'] });
    const app = await open();
    await app.page.getByRole('button', { name: 'Play online' }).click();
    await expect(app.$('#game')).toBeHidden();
    const item = app.$('#ongoing .item');
    await expect(item).toContainText('Chess960');
    await expect(item.getByRole('link', { name: /lichess/i })).toHaveAttribute('href', /lichess\.org\/fischer1/);
  });
});
