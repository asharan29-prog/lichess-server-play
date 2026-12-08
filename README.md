# Lichess Board Client

Play real Lichess games in your browser through the official [Lichess Board API](https://lichess.org/api#tag/Board).
The board, clocks, chat and game controls run on this page; moves are sent straight to lichess.org.

**Live page:** https://asharan29-prog.github.io/lichess-server-play/

## Features
- One-click "Log in with Lichess" (OAuth PKCE), or a personal API token
- Quick pairing (rapid / classical), play Stockfish levels 1–8, challenge friends
- Live incoming challenges and ongoing-games list
- Drag-and-drop board with premoves, promotion picker, clocks, move list, chat
- Draw offers, takebacks, abort, resign, claim victory

## Notes
Lichess limits third-party apps (Board API) to rapid and classical for seeks against random opponents.
Blitz works vs Stockfish and in direct challenges.
