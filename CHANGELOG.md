# Changelog

## 1.2.0

- New `requestsPerMinute` option (30 by default): `$playTrack` and `$searchTrack` error when a guild loads more than that from Lavalink in a rolling minute, so one guild cannot flood a shared Lavalink server. `0` turns it off.
- `$playTrack` errors when the bot is already in a voice channel of the guild that the extension did not join, such as with DefeatScript's `$joinVC`, instead of taking over that connection and breaking both. Use `$leaveVC` first.
- When joining fails after the bot entered the voice channel, `$playTrack` leaves it again instead of staying there without a player.

## 1.1.0

- Security: the `source` argument of `$playTrack` and `$searchTrack` must be a search source (letters ending in `search`, or the `search` option). `http`, `https`, `local` and anything with `:` or `/` are refused, so they can no longer get around the network policy.
- New `maxQueue` option (1000 by default): a playlist is cut to fit, and `$playTrack` errors when the queue is full.
- `client.destroy()` now closes the Lavalink connection and cancels the reconnect; logging in again reconnects, without a second gateway listener.
- A failed connection is reported to `onError`. When Lavalink refuses the password (401 or 403), the extension reports it and stops reconnecting.
- Two `$playTrack` at once on an idle guild share one join instead of both failing.
- Moving to another voice channel no longer times out when Discord sends no new voice server.
- Players are set up again after a reconnect even when the session update fails.
- `$pauseTrack`, `$resumeTrack`, `$seekTrack` and `$setVolume` error when Lavalink is not connected, and change the player only after Lavalink accepted the change.
- With loop `queue`: a track that failed to load or got stuck is not queued again (it looped forever), `$skipTrack[n]` and `$skipTo` move the skipped tracks to the end instead of dropping them, and `$playPrevious` no longer duplicates the track.
- `$queueHistory[0]` returns nothing instead of the whole history, and a negative `limit` in `$queue`, `$searchTrack` and `$queueHistory` returns nothing instead of cutting from the end.
- `$setLoopMode` needs a player instead of creating one without joining, and `$leaveMusic` without a player no longer sends a voice state.
- The player is removed when the bot is removed from its guild.
- The voice update no longer sends `?noReplace=false`.

## 1.0.0

First stable release. Needs `@bydefeat/defeatscript` 1.x (a peer dependency) and a Lavalink v4 server.

- Playback from Lavalink: URLs, playlists and searches (`ytsearch` by default, any source a plugin adds), with `$playTrack`, `$searchTrack`, skip, skip to, previous, stop, pause, seek and volume.
- A queue per guild: loop a track or the queue, shuffle, move, remove, clear, its length and duration, and a history of the last 50 tracks.
- Filter presets (`nightcore`, `vaporwave`, `bassboost`, `8d`, `karaoke`, `tremolo`, `vibrato`, `lowpass`) and every raw Lavalink filter with `$setFilter`.
- `trackStart`, `trackEnd`, `trackError`, `queueEnd` and `playerDisconnect` events, read with `$event`.
- Reconnects with backoff and resumes the Lavalink session; players Lavalink lost are set up again at the same track and position.
- URLs follow DefeatScript's network policy. No dependencies; runs on Bun and Node 22.13+.
