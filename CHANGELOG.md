# Changelog

## 1.5.1

- Fixed: `$stopTrack`, `$leaveMusic` or `$playTrack` while autoplay looked up a related track no longer has the related track start anyway, recreate the left player on Lavalink or play before the new track. `$skipTrack` during the lookup errors instead of looking up twice and adding the finished track to the history again.
- Fixed: a failed join after a restart no longer forgets the saved 24/7 voice channel; `$leaveMusic`, `$set247[off]` and a disconnect still do.
- Fixed: no idle leave after the extension was closed.
- Fixed: settings changed at the same time, such as `$setAutoplay` and `$set247` in parallel commands, are all kept instead of one overwriting the other.

## 1.5.0

- Autoplay, 24/7 and the idle timeout are saved per server in the client's store under `music:<guild id>` instead of being lost on restart. They are read once per server, the first time a function or `$playTrack` needs them. A server with 24/7 on remembers the voice channel of its player and, after a restart, joins it again once Lavalink is ready and the server is available; `$leaveMusic`, `$set247[off]`, a disconnect or a failed join forget it.

## 1.4.0

- Lyrics: `$lyrics[query?]` (plain text), `$trackLyrics[query?]` (with `synced` and timed `lines`) and `$lyricsLine[position?]` (the synced line at a time of the playing track). They need the LavaLyrics plugin on the Lavalink server and error with `Lyrics need the LavaLyrics plugin` without it. The playing track's lyrics are fetched once; each fetch counts toward `requestsPerMinute`.
- Autoplay: `$setAutoplay[on|off]` and `$autoplay`. When the queue runs out, a related track that is not in the history or the queue plays instead of `queueEnd`: the YouTube mix of the last track, Spotify recommendations through LavaSrc, otherwise a search for its artist.
- 24/7 and idle leave: new `idleTimeout` option (`0`, never, by default), `$setIdleTimeout[duration]` and `$idleTimeout` per server, `$set247[on|off]` and `$is247`. The bot leaves when the queue has been over, or the voice channel has had no listeners but bots, for that long, after the new `idleLeave` event with `reason` `queueEnd` or `empty`.

## 1.3.0

- `$skipTrack`, `$skipTo`, `$playPrevious` and `$seekTrack` count toward `requestsPerMinute`, like `$playTrack` and `$searchTrack`: each makes Lavalink fetch audio again, so skipping through a long playlist in a loop got around the limit.
- `trackEnd` and `trackError` carry the track Lavalink reports. After `$playPrevious`, `trackEnd` gave the track now playing instead of the replaced one, and `$stopTrack` ran no `trackEnd`.
- A late `TrackStuckEvent` for a track that was already skipped no longer skips the track playing now.
- `$setFilter`, `$toggleFilters` and `$clearFilters` change the filters only after Lavalink accepted them. A filter Lavalink refused was kept and made every later filter change, and the player restore after a reconnect, fail.
- A player Lavalink lost is restored at the last position Lavalink reported, instead of the time since then added to it, which after a long outage started the track at its end.
- A voice disconnect that Discord reports after `$leaveMusic` no longer destroys the player of a `$playTrack` that started right after it.
- The `requestsPerMinute` counter forgets guilds and users idle for a minute instead of keeping every one forever.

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
