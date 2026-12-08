# Lichess Board Client

Play real Lichess games in your browser through the official [Lichess Board API](https://lichess.org/api#tag/Board).
The board, clocks, chat and game controls run on this page; moves are sent straight to lichess.org.

**Live page:** https://asharan29-prog.github.io/lichess-server-play/

## Features
- **No account needed:** play Stockfish (levels 1–8, runs in your browser), solve endless Lichess puzzles, watch Lichess TV live
- **With a Lichess login:** play real people (rated/casual), challenges, ongoing games
- One-click "Log in with Lichess" (OAuth PKCE), or a personal API token
- Quick pairing (rapid / classical), play Stockfish levels 1–8, challenge friends
- Live incoming challenges and ongoing-games list
- Drag-and-drop board with premoves, promotion picker, clocks, move list, chat
- Draw offers, takebacks, abort, resign, claim victory

## Notes
Lichess limits third-party apps (Board API) to rapid and classical for seeks against random opponents.
Blitz works vs Stockfish and in direct challenges.

## Use it as a local file
Download `index.html`, open it in your browser and click **Log in with Lichess**. A Lichess window opens; approve once and the file
logs in automatically every time you open it after that. (The login window hands back through `callback.html` on this site, so the
GitHub Pages site must be switched on.)
