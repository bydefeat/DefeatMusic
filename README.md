<p align="center">
  <img src=".github/icon.svg" alt="DefeatMusic" width="128" height="128">
</p>

<h1 align="center">@bydefeat/defeat.music</h1>

<p align="center">
  The official music extension for <a href="https://github.com/bydefeat/DefeatScript">DefeatScript</a>.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@bydefeat/defeat.music"><img alt="npm version" src="https://img.shields.io/npm/v/%40bydefeat%2Fdefeat.music?style=for-the-badge&labelColor=18181b&color=ff1f7a&logo=npm&label=npm"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/bydefeat/DefeatMusic?style=for-the-badge&labelColor=18181b&color=71717a"></a>
  <a href="https://discord.defeat.vn"><img alt="Discord" src="https://img.shields.io/badge/Discord-Join%20us-5865F2?style=for-the-badge&labelColor=18181b&logo=discord&logoColor=white"></a>
</p>

<p align="center">
  <a href="https://docs.defeat.vn/defeat-music">Documentation</a> ·
  <a href="https://www.npmjs.com/package/@bydefeat/defeat.music">npm</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

- Plays from a [Lavalink](https://lavalink.dev) v4 server: YouTube, SoundCloud, Bandcamp, Twitch, HTTP streams and whatever its plugins add. The bot only sends voice credentials and commands; Lavalink does the audio.
- A queue per guild: skip, skip to, previous, move, remove, shuffle, loop a track or the whole queue, and a history of the last 50 tracks.
- Pause, seek, volume, and filter presets (`nightcore`, `vaporwave`, `bassboost`, `8d`, `karaoke`, `tremolo`, `vibrato`, `lowpass`) next to every raw Lavalink filter.
- Lyrics with synced lines (LavaLyrics plugin), autoplay of related tracks, 24/7 mode and leaving when idle.
- `trackStart`, `trackEnd`, `trackError`, `queueEnd`, `playerDisconnect` and `idleLeave` events, which reply in the channel the music was started from.
- Survives restarts of the connection: the session is resumed, and when Lavalink lost it the players are set up again at the same track, position, volume and filters.
- No dependencies: the built-in `fetch` and `WebSocket`. Works on Bun and Node 22.13+.

## Install

```sh
bun add @bydefeat/defeatscript @bydefeat/defeat.music
```

## Lavalink

Lavalink is a Java program (Java 17 or later). Download `Lavalink.jar` from its [releases](https://github.com/lavalink-devs/Lavalink/releases) and put an `application.yml` next to it:

```yaml
server:
  port: 2333
lavalink:
  plugins:
    - dependency: "dev.lavalink.youtube:youtube-plugin:<version>"
  server:
    password: "change me"
    sources:
      youtube: false
plugins:
  youtube:
    enabled: true
```

Then run `java -jar Lavalink.jar`. Lavalink's own YouTube source no longer works: YouTube needs the [youtube-source](https://github.com/lavalink-devs/youtube-source) plugin, as above (take `<version>` from its releases). Without it, set `search: "scsearch"` to search SoundCloud.

## Quick start

```ts
import { DefeatClient } from "@bydefeat/defeatscript"
import { defeatMusic } from "@bydefeat/defeat.music"

const client = new DefeatClient({
  token: process.env.TOKEN!,
  prefixes: ["!"],
  extensions: [defeatMusic({ url: "http://localhost:2333", password: process.env.LAVALINK_PASSWORD! })],
  commands: [
    {
      name: "play",
      code: "$onlyIf[$voiceID;Join a voice channel first]$playTrack[$voiceID;$message]Queued **$trackInfo[title;-1]**",
    },
    { name: "skip", code: "$skipTrack" },
    { name: "leave", code: "$leaveMusic" },
    { type: "trackStart", code: "Now playing **$event.track.title** by $event.track.author" },
  ],
})
await client.login()
```

The client already asks Discord for voice states, which the extension needs. Its functions act on the player of the current guild, so each guild has its own queue.

A queue command:

```nginx
$onlyIf[$hasPlayer;Nothing is playing]
$title[Queue]
$description[Now: **$trackInfo[title]** by $trackInfo[author]
$loop[$min[$queueLength;10];$get[i]. $trackInfo[title;$get[i]]
;i;true]]
$footer[$queueLength tracks, loop: $getLoopMode]
```

Events are commands too:

```ts
{ type: "trackError", code: "**$event.track.title** failed: $event.error" },
{ type: "queueEnd", code: "The queue is empty, add more with !play" },
```

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `url` | required | Lavalink's address, such as `http://localhost:2333` (`https://` for TLS). |
| `password` | required | `lavalink.server.password` from `application.yml`. |
| `search` | `ytsearch` | Search source for queries that are not URLs: `ytsearch`, `ytmsearch`, `scsearch`, or one a plugin adds (`spsearch`, ...). |
| `resumeTimeout` | `60000` | Milliseconds Lavalink keeps the players playing after the connection drops, waiting for the bot to resume. |
| `maxQueue` | `1000` | Most tracks a guild's queue holds. A playlist is cut to fit, and `$playTrack` errors when the queue is full. |
| `requestsPerMinute` | `30` | Most `$playTrack`, `$searchTrack`, `$skipTrack`, `$skipTo`, `$playPrevious` and `$seekTrack` calls a guild (a user outside a guild) makes in a rolling minute, so one guild cannot flood the shared Lavalink server. Over it they error, saying how many seconds to wait, without asking Lavalink. `0` turns it off. |
| `idleTimeout` | `0` | Milliseconds the bot stays in voice after the queue ended or every listener (bots do not count) left, then it leaves and runs `idleLeave`. `0` never leaves. |

`defeatMusic()` returns the extension with `lavalink`, the JavaScript side (`players`, `connected`, `load`, `rest`, ...). The connection opens when the bot logs in and reconnects with backoff (up to 30 seconds); each failed attempt is reported to the client's `onError`. If Lavalink refuses the password (401 or 403), it is reported and the extension stops reconnecting until the next `login()`. `client.destroy()` closes the connection and cancels the reconnect. A player is removed when the bot is removed from its guild.

The extension and DefeatScript's own voice functions (`$joinVC`, `$playAudio`, ...) cannot share a guild: the bot has one voice connection per guild. While the bot is in a voice channel of a guild that the extension did not join (with `$joinVC`, for example), `$playTrack` there errors and asks for `$leaveVC` first. While a music player exists in a guild, `$joinVC` and `$leaveVC` there error and ask for `$leaveMusic` first. If joining fails after the bot entered the channel, `$playTrack` leaves it again.

`definitions()` returns the extension's functions without connecting, for tools such as the language server.

## Functions

Arguments with `?` are optional. Positions in the queue start at 1. Times are in milliseconds.

### Playback

| Function | |
| --- | --- |
| `$playTrack[voice channel;query;source?]` | joins the channel and queues a URL (a playlist queues all its tracks) or the first search result; plays it if nothing is playing. `source` overrides the `search` option and must be a search source such as `ytsearch` or `scsearch` (letters ending in `search`) or the `search` option itself. URLs follow DefeatScript's network policy. Errors when the bot is in voice through `$joinVC` in this guild, and over `requestsPerMinute` |
| `$searchTrack[query;limit?;source?]` | up to `limit` (10) tracks, without queueing them. Counts toward `requestsPerMinute` |
| `$skipTrack[amount?]` `$skipTo[position]` | skip to the next track, or to a position |
| `$playPrevious` | plays the last track again; the current one goes back to the front of the queue |
| `$stopTrack` | stops and clears the queue, but stays in the channel |
| `$leaveMusic` | leaves the channel and removes the player; does nothing without a player |
| `$pauseTrack` `$resumeTrack` `$isPaused` `$isTrackPlaying` `$hasPlayer` | |
| `$seekTrack[ms]` `$playerPosition` | |
| `$setVolume[volume]` `$getVolume` | 0 to 1000, 100 is normal |
| `$setLoopMode[none\|track\|queue]` `$getLoopMode` | `$setLoopMode` needs a player. With `queue`, skipped tracks go round to the end of the queue, and a track that failed to load or got stuck is dropped |

### Queue

| Function | |
| --- | --- |
| `$queue[start?;limit?]` | the queued tracks, from `start` (1) |
| `$queueLength` `$queueDuration` | the duration counts what is left of the current track; streams count 0 |
| `$queueHistory[limit?]` | the tracks played before, newest first (the last 50 are kept) |
| `$trackInfo[property?;position?]` | the current track (`position` 0, the default), a queued one, or the last queued (`-1`); `null` if there is none |
| `$shuffleQueue` `$clearQueue` | the current track keeps playing |
| `$removeTrack[position]` | returns the track removed |
| `$moveTrack[from;to]` | |

A track is an object with `title`, `author`, `uri`, `identifier`, `length`, `isStream`, `isSeekable`, `artworkUrl`, `isrc`, `sourceName` and `requester` (the user who queued it).

### Filters

| Function | |
| --- | --- |
| `$toggleFilters[preset;...]` | turns presets on or off: `nightcore` `vaporwave` `bassboost` `8d` `karaoke` `tremolo` `vibrato` `lowpass` |
| `$setFilter[name;json?]` | sets a Lavalink filter (`volume` `equalizer` `karaoke` `timescale` `tremolo` `vibrato` `rotation` `distortion` `channelMix` `lowPass` `pluginFilters`), such as `$setFilter[timescale;{"speed":1.2}]`; without JSON it is removed. It wins over a preset that sets the same filter |
| `$clearFilters` | |
| `$getFilters` `$isFilterEnabled[preset]` | the presets turned on |

### Lyrics, autoplay and 24/7

| Function | |
| --- | --- |
| `$lyrics[query?]` | the lyrics of the playing track, or of the first result for `query`, as text; empty when none were found |
| `$trackLyrics[query?]` | the same as an object with `sourceName`, `provider`, `text`, `synced` and `lines` (`timestamp`, `duration`, `line`) |
| `$lyricsLine[position?]` | the synced line at `position`, the player's position by default |
| `$setAutoplay[on\|off]` `$autoplay` | when the queue runs out, play a related track not played recently: the YouTube mix of the last track, Spotify recommendations (`sprec:`, LavaSrc), otherwise a search for its artist |
| `$set247[on\|off]` `$is247` | never leave the voice channel for being idle |
| `$setIdleTimeout[duration]` `$idleTimeout` | this server's idle timeout (`5m`, `30000`, `0` never), over the `idleTimeout` option |

Lyrics need the [LavaLyrics](https://github.com/topi314/LavaLyrics) plugin and a lyrics source such as [LavaSrc](https://github.com/topi314/LavaSrc) on the Lavalink server; without LavaLyrics they error. In `application.yml`:

```yaml
lavalink:
  plugins:
    - dependency: "com.github.topi314.lavalyrics:lavalyrics-plugin:<version>"
      repository: "https://maven.lavalink.dev/releases"
    - dependency: "com.github.topi314.lavasrc:lavasrc-plugin:<version>"
      repository: "https://maven.lavalink.dev/releases"
plugins:
  lavalyrics:
    sources:
      - youtube
  lavasrc:
    lyrics-sources:
      youtube: true
```

Autoplay, 24/7 and the idle timeout are saved per server in the client's `store` under `music:<guild id>`, read the first time a server needs them. With a lasting store such as `sqliteStore()` they survive restarts, and a server with 24/7 on whose player was in a voice channel when the bot stopped joins that channel again once Lavalink and the server are ready. With the default `memoryStore()` they last while the bot runs.

### Connection

| Function | |
| --- | --- |
| `$musicConnected` | whether Lavalink is connected |
| `$musicPing` | Lavalink's ping to Discord's voice server for this guild, `-1` before it is known |

## Events

Events are normal command types: put them in `commands` or your commands folder. Their data is read with `$event`, and what they output is sent to the channel where `$playTrack` last ran.

| Event | When | `$event` |
| --- | --- | --- |
| `trackStart` | a track starts playing | `track` |
| `trackEnd` | a track ends | `track`, `reason` (`finished`, `loadFailed`, `stopped`, `replaced` or `cleanup`) |
| `trackError` | a track fails or gets stuck (a stuck track is skipped) | `track`, `error` |
| `queueEnd` | the last track of the queue ended | |
| `playerDisconnect` | the bot was disconnected from the voice channel; the player is removed | |
| `idleLeave` | the bot leaves because it was idle for the idle timeout | `reason` (`queueEnd` or `empty`) |

Every event also has `guild_id`, `channel_id` (the text channel) and `voice_channel_id`.

## Development

```sh
bun test
bun run typecheck
bun run lint
bun run build && bun run smoke
```

## License

[LGPL-3.0-or-later](LICENSE): the GNU Lesser General Public License, version 3 or (at your option) any later version. It adds permissions to the GNU General Public License version 3, in [COPYING](COPYING).
