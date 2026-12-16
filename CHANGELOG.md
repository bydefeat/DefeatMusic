# Changelog

## 1.0.0

First stable release. Needs `@bydefeat/defeatscript` 1.x (a peer dependency) and a Lavalink v4 server.

- Playback from Lavalink: URLs, playlists and searches (`ytsearch` by default, any source a plugin adds), with `$playTrack`, `$searchTrack`, skip, skip to, previous, stop, pause, seek and volume.
- A queue per guild: loop a track or the queue, shuffle, move, remove, clear, its length and duration, and a history of the last 50 tracks.
- Filter presets (`nightcore`, `vaporwave`, `bassboost`, `8d`, `karaoke`, `tremolo`, `vibrato`, `lowpass`) and every raw Lavalink filter with `$setFilter`.
- `trackStart`, `trackEnd`, `trackError`, `queueEnd` and `playerDisconnect` events, read with `$event`.
- Reconnects with backoff and resumes the Lavalink session; players Lavalink lost are set up again at the same track and position.
- URLs follow DefeatScript's network policy. No dependencies; runs on Bun and Node 22.13+.
