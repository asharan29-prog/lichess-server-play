'use strict';
const { test, expect, PAGE } = require('./harness.js');

test.describe('test bench', () => {
  test('lichess.org is the fake server and no other host can be reached', async ({ open }) => {
    const app = await open({ token: null });
    const seen = await app.page.evaluate(async () => (await fetch('https://lichess.org/api/puzzle/daily')).json());
    expect(seen.puzzle.id).toBe('daily');
    for (const url of ['https://example.com/', 'https://lichess1.org/', 'https://fonts.googleapis.com/']) {
      const other = await app.context.newPage();
      await expect(other.goto(url)).rejects.toThrow(/ERR_TUNNEL_CONNECTION_FAILED/);
    }
    expect(app.errors).toEqual([]);
  });

  test('the page runs at its production address under its own security policy', async ({ open }) => {
    const app = await open({ token: null });
    expect(app.page.url()).toBe(PAGE);
    const blocked = await app.page.evaluate(() => fetch('https://asharan29-prog.github.io/x').then(() => 'allowed', () => 'blocked'));
    expect(blocked).toBe('blocked'); // connect-src allows lichess.org only
    expect(app.errors).toEqual([]);
  });
});
