import {
  arg,
  type Ctx,
  checkUrl,
  contextChannel,
  contextGuild,
  contextUser,
  type DefeatClient,
  DefeatError,
  defineExtension,
  defineFunction,
  type Extension,
  parseDuration,
  type Value,
} from "@bydefeat/defeatscript"

export interface MusicOptions {
  url: string
  password: string
  search?: string
  resumeTimeout?: number
  maxQueue?: number
  requestsPerMinute?: number
  idleTimeout?: number
}

interface LavalinkTrack {
  encoded: string
  info: {
    identifier: string
    isSeekable: boolean
    author: string
    length: number
    isStream: boolean
    title: string
    uri: string | null
    artworkUrl: string | null
    isrc: string | null
    sourceName: string
  }
}

interface Track extends LavalinkTrack {
  requester: string | null
}

interface Lyrics {
  sourceName: string
  provider: string
  text: string | null
  lines: { timestamp: number; duration: number | null; line: string }[] | null
}

interface GuildSettings {
  autoplay: boolean
  stay: boolean
  idleTimeout?: number
  voice?: string
}

const KEY = (guild: string) => `music:${guild}`

const parseSettings = (v: unknown): GuildSettings => {
  const s = (v && typeof v === "object" ? v : {}) as Record<string, unknown>
  return {
    autoplay: s.autoplay === true,
    stay: s.stay === true,
    idleTimeout: typeof s.idleTimeout === "number" ? s.idleTimeout : undefined,
    voice: typeof s.voice === "string" ? s.voice : undefined,
  }
}

export const LOOP_MODES = ["none", "track", "queue"] as const
type LoopMode = (typeof LOOP_MODES)[number]

interface Player {
  guild: string
  voiceChannel?: string
  textChannel?: string
  voice: { sessionId?: string; token?: string; endpoint?: string }
  joining?: { channel: string; promise: Promise<void>; resolve: () => void; reject: (e: Error) => void }
  current?: Track
  queue: Track[]
  history: Track[]
  loop: LoopMode
  volume: number
  paused: boolean
  presets: Set<Preset>
  custom: Record<string, unknown>
  position: number
  positionAt: number
  ping: number
  idle?: { reason: string; timer: ReturnType<typeof setTimeout> }
  lyrics?: { encoded: string; data: Lyrics | null }
  autoplay?: Promise<Track | undefined>
}

const HISTORY = 50

export const FILTER_PRESETS = {
  nightcore: { timescale: { speed: 1.25, pitch: 1.25, rate: 1 } },
  vaporwave: { timescale: { speed: 0.85, pitch: 0.8, rate: 1 } },
  bassboost: { equalizer: [0.25, 0.2, 0.15, 0.1, 0.05].map((gain, band) => ({ band, gain })) },
  "8d": { rotation: { rotationHz: 0.2 } },
  karaoke: { karaoke: { level: 1, monoLevel: 1, filterBand: 220, filterWidth: 100 } },
  tremolo: { tremolo: { frequency: 4, depth: 0.75 } },
  vibrato: { vibrato: { frequency: 4, depth: 0.75 } },
  lowpass: { lowPass: { smoothing: 20 } },
} as const
type Preset = keyof typeof FILTER_PRESETS
const PRESET_NAMES = Object.keys(FILTER_PRESETS) as Preset[]

const FILTER_KEYS = [
  "volume",
  "equalizer",
  "karaoke",
  "timescale",
  "tremolo",
  "vibrato",
  "rotation",
  "distortion",
  "channelMix",
  "lowPass",
  "pluginFilters",
] as const

export const TRACK_PROPERTIES = [
  "title",
  "author",
  "uri",
  "identifier",
  "length",
  "isStream",
  "isSeekable",
  "artworkUrl",
  "isrc",
  "sourceName",
  "requester",
] as const

export const MUSIC_EVENTS = ["trackStart", "trackEnd", "trackError", "queueEnd", "playerDisconnect", "idleLeave"]

const SWITCH = ["on", "off"] as const

const view = (t: Track): Record<string, Value> => ({ ...t.info, requester: t.requester })

const at = (p: Player, ms: number) => {
  p.position = ms
  p.positionAt = Date.now()
}

const voiceOf = (p: Player) => {
  const { sessionId, token, endpoint } = p.voice
  return sessionId && token && endpoint && p.voiceChannel
    ? { sessionId, token, endpoint, channelId: p.voiceChannel }
    : undefined
}

export class Lavalink {
  readonly players = new Map<string, Player>()
  readonly settings = new Map<string, GuildSettings>()
  private readonly loading = new Map<string, Promise<GuildSettings>>()
  private readonly pending = new Set<string>()
  private readonly inVoice = new Set<string>()
  private readonly requests = new Map<string, number[]>()
  sessionId?: string
  private client?: DefeatClient
  private ws?: WebSocket
  private userId?: string
  private closed = false
  private retry = 0
  private timer?: ReturnType<typeof setTimeout>
  private readonly base: string
  private readonly options: Required<MusicOptions>

  constructor(options: MusicOptions) {
    this.options = {
      search: "ytsearch",
      resumeTimeout: 60_000,
      maxQueue: 1000,
      requestsPerMinute: 30,
      idleTimeout: 0,
      ...options,
    }
    this.base = options.url.replace(/\/+$/, "")
  }

  get connected(): boolean {
    return this.sessionId !== undefined && this.ws?.readyState === WebSocket.OPEN
  }

  private readonly listener = (event: string, data: unknown) => this.dispatch(event, data)
  private readonly guard = (guild: string) => (this.players.has(guild) ? "@bydefeat/defeat.music" : undefined)

  attach(client: DefeatClient): void {
    if (this.client !== client) {
      this.client?.listeners.delete(this.listener)
      this.client?.voiceGuards.delete(this.guard)
      this.client = client
      this.settings.clear()
      this.pending.clear()
    }
    client.listeners.add(this.listener)
    client.voiceGuards.add(this.guard)
    this.closed = false
    if (client.user) this.connect(client.user.id)
  }

  close(): void {
    this.closed = true
    this.client?.listeners.delete(this.listener)
    this.client?.voiceGuards.delete(this.guard)
    clearTimeout(this.timer)
    for (const p of this.players.values()) this.idle(p, true)
    const ws = this.ws
    this.ws = undefined
    ws?.close()
  }

  private connect(userId: string): void {
    if (this.ws || this.closed) return
    this.userId = userId
    const headers: Record<string, string> = {
      Authorization: this.options.password,
      "User-Id": userId,
      "Client-Name": "defeat.music/1.0.0",
    }
    if (this.sessionId) headers["Session-Id"] = this.sessionId
    const ws = new (WebSocket as unknown as new (url: string, init: object) => WebSocket)(
      `${this.base.replace(/^http/, "ws")}/v4/websocket`,
      { headers },
    )
    this.ws = ws
    let opened = false
    ws.onopen = () => {
      opened = true
    }
    ws.onmessage = (m) => {
      try {
        this.message(JSON.parse(String(m.data))).catch((e) => this.client?.report(e))
      } catch (e) {
        this.client?.report(e)
      }
    }
    ws.onclose = () => {
      if (this.ws !== ws) return
      this.ws = undefined
      if (this.closed) return
      const retry = () => {
        if (this.closed) return
        const delay = Math.min(30_000, 1000 * 2 ** this.retry++)
        if (!opened) this.client?.report(new DefeatError(`Could not connect to Lavalink, retrying in ${delay / 1000}s`))
        this.timer = setTimeout(() => this.connect(userId), delay)
      }
      if (opened) return retry()
      fetch(`${this.base}/v4/info`, {
        headers: { Authorization: this.options.password },
        signal: AbortSignal.timeout(15_000),
      }).then((res) => {
        if (res.status !== 401 && res.status !== 403) return retry()
        this.closed = true
        this.client?.report(
          new DefeatError(`Lavalink refused the password (${res.status}), the music extension stopped connecting`),
        )
      }, retry)
    }
  }

  private async message(m: Record<string, unknown>): Promise<void> {
    if (m.op === "ready") {
      this.retry = 0
      this.sessionId = m.sessionId as string
      await this.rest("PATCH", `/v4/sessions/${this.sessionId}`, {
        resuming: true,
        timeout: Math.round(this.options.resumeTimeout / 1000),
      }).catch((e) => this.client?.report(e))
      if (m.resumed) return
      for (const p of this.players.values()) await this.restore(p).catch((e) => this.client?.report(e))
      await this.rejoinAll().catch((e) => this.client?.report(e))
      return
    }
    const p = this.players.get(m.guildId as string)
    if (!p) return
    if (m.op === "playerUpdate") {
      const s = m.state as { position?: number; ping: number }
      at(p, s.position ?? 0)
      p.ping = s.ping
    } else if (m.op === "event") this.event(p, m)
  }

  private event(p: Player, m: Record<string, unknown>): void {
    const sent = m.track as LavalinkTrack | undefined
    const live = !!sent && p.current?.encoded === sent.encoded
    const track = live
      ? p.current
      : ([...p.queue, ...p.history].findLast((t) => t.encoded === sent?.encoded) ??
        (sent && { ...sent, requester: null }))
    switch (m.type) {
      case "TrackStartEvent":
        if (live) at(p, 0)
        if (track) this.emit("trackStart", p, { track: view(track) })
        break
      case "TrackEndEvent": {
        const reason = m.reason as string
        if (track) this.emit("trackEnd", p, { track: view(track), reason })
        if (live && (reason === "finished" || reason === "loadFailed"))
          this.next(p, reason === "loadFailed" ? "fail" : "finish").catch((e) => this.client?.report(e))
        break
      }
      case "TrackExceptionEvent":
      case "TrackStuckEvent": {
        const ex = m.exception as { message?: string } | undefined
        const error = m.type === "TrackStuckEvent" ? "The track got stuck" : (ex?.message ?? "The track failed")
        if (track) this.emit("trackError", p, { track: view(track), error })
        if (m.type === "TrackStuckEvent" && live) this.next(p, "fail").catch((e) => this.client?.report(e))
        break
      }
    }
  }

  private emit(type: string, p: Player, extra: Record<string, unknown>): void {
    this.client?.emit(type, {
      event: { guild_id: p.guild, channel_id: p.textChannel, voice_channel_id: p.voiceChannel, ...extra },
      channel: p.textChannel,
    })
  }

  private dispatch(event: string, data: unknown): void {
    const d = data as Record<string, unknown>
    if (event === "READY") {
      this.connect((d.user as { id: string }).id)
      return
    }
    if (event === "GUILD_CREATE") {
      if (!d.unavailable && this.connected && this.pending.delete(d.id as string)) this.rejoin(d.id as string)
      return
    }
    if (event === "GUILD_DELETE") {
      if (d.unavailable) return
      this.inVoice.delete(d.id as string)
      this.destroy(d.id as string).catch((e) => this.client?.report(e))
      return
    }
    const own = event === "VOICE_STATE_UPDATE" && d.user_id === this.userId
    if (own) {
      if (d.channel_id) this.inVoice.add(d.guild_id as string)
      else this.inVoice.delete(d.guild_id as string)
    }
    const p = this.players.get(d.guild_id as string)
    if (!p) return
    if (own) {
      if (d.channel_id === null) {
        if (!p.voiceChannel) return
        this.destroy(p.guild).catch((e) => this.client?.report(e))
        this.emit("playerDisconnect", p, {})
        return
      }
      p.voiceChannel = d.channel_id as string
      const s = this.settings.get(p.guild)
      if (s?.stay && s.voice !== p.voiceChannel) this.persist(p.guild)
      p.voice.sessionId = d.session_id as string
      this.sendVoice(p)
      this.idle(p)
    } else if (event === "VOICE_STATE_UPDATE") this.idle(p)
    else if (event === "VOICE_SERVER_UPDATE") {
      if (!d.endpoint) return
      p.voice.token = d.token as string
      p.voice.endpoint = d.endpoint as string
      this.sendVoice(p)
    }
  }

  private sendVoice(p: Player): void {
    const voice = voiceOf(p)
    if (!voice) return
    this.update(p, { voice }).then(
      () => {
        if (p.joining?.channel === voice.channelId) p.joining.resolve()
      },
      (e) => {
        if (!p.joining) return this.client?.report(e)
        p.joining.reject(e)
      },
    )
  }

  async rest<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response
    try {
      res = await fetch(this.base + path, {
        method,
        headers: { Authorization: this.options.password, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      })
    } catch (e) {
      throw new DefeatError(`Lavalink is unreachable: ${(e as Error).message}`)
    }
    if (res.status === 204) return undefined as T
    const json = (await res.json().catch(() => null)) as { message?: string } | null
    if (!res.ok) throw new DefeatError(`Lavalink: ${json?.message ?? `${res.status} ${res.statusText}`}`)
    return json as T
  }

  async update(p: Player, body: Record<string, unknown>): Promise<unknown> {
    if (!this.sessionId) throw new DefeatError("Lavalink is not connected")
    return this.rest("PATCH", `/v4/sessions/${this.sessionId}/players/${p.guild}`, body)
  }

  private async restore(p: Player): Promise<void> {
    const voice = voiceOf(p)
    if (!voice) return
    const position = p.position
    await this.update(p, {
      voice,
      volume: p.volume,
      paused: p.paused,
      filters: this.filters(p),
      ...(p.current ? { track: { encoded: p.current.encoded }, position } : {}),
    })
    at(p, position)
  }

  async guildSettings(guild: string): Promise<GuildSettings> {
    const known = this.settings.get(guild)
    if (known) return known
    let load = this.loading.get(guild)
    if (!load) {
      load = this.read(guild).finally(() => this.loading.delete(guild))
      this.loading.set(guild, load)
    }
    return load
  }

  private async read(guild: string): Promise<GuildSettings> {
    const client = this.client
    const s = parseSettings(client ? await client.baseStore.get(KEY(guild)) : undefined)
    if (client === this.client && !this.settings.has(guild)) this.settings.set(guild, s)
    return this.settings.get(guild) ?? s
  }

  async configure(guild: string, change: Partial<GuildSettings>): Promise<void> {
    this.settings.set(guild, Object.assign(await this.guildSettings(guild), change))
    const p = this.players.get(guild)
    if (p) this.idle(p)
    await this.save(guild)
  }

  private async save(guild: string): Promise<void> {
    const s = this.settings.get(guild)
    if (!s || !this.client) return
    s.voice = s.stay ? this.players.get(guild)?.voiceChannel : undefined
    const { autoplay, stay, idleTimeout, voice } = s
    await this.client.baseStore.set(KEY(guild), {
      autoplay,
      stay,
      ...(idleTimeout === undefined ? {} : { idleTimeout }),
      ...(voice ? { voice } : {}),
    })
  }

  private persist(guild: string): void {
    this.save(guild).catch((e) => this.client?.report(e))
  }

  private async rejoinAll(): Promise<void> {
    const client = this.client
    if (!client) return
    for (const [key, value] of await client.baseStore.list(KEY(""))) {
      const guild = key.slice(KEY("").length)
      const s = this.settings.get(guild) ?? parseSettings(value)
      if (!s.stay || !s.voice || this.players.has(guild) || client !== this.client) continue
      this.settings.set(guild, s)
      if (client.cache.guilds.has(guild)) this.rejoin(guild)
      else this.pending.add(guild)
    }
  }

  private rejoin(guild: string): void {
    const s = this.settings.get(guild)
    if (!s?.stay || !s.voice || this.players.has(guild) || this.busy(guild)) return
    const p = this.player(guild)
    this.join(p, s.voice).catch((e) => {
      this.client?.report(e)
      if (this.players.get(guild) !== p || p.joining || p.current || p.queue.length) return
      const end = p.voiceChannel ? this.leave(guild, true) : this.destroy(guild, true)
      end.catch((e) => this.client?.report(e))
    })
  }

  busy(guild: string): boolean {
    return this.inVoice.has(guild) && !this.players.has(guild)
  }

  limit(key: string, fn: string): void {
    const max = this.options.requestsPerMinute
    if (!max) return
    const now = Date.now()
    for (const [k, times] of this.requests) if (now - (times.at(-1) ?? 0) >= 60_000) this.requests.delete(k)
    const recent = (this.requests.get(key) ?? []).filter((t) => now - t < 60_000)
    this.requests.set(key, recent)
    if (recent.length >= max) {
      const wait = Math.ceil((60_000 - (now - (recent[0] ?? now))) / 1000)
      throw new DefeatError(`${fn}: this server made ${max} music requests in the last minute, try again in ${wait}s`)
    }
    recent.push(now)
  }

  player(guild: string): Player {
    let p = this.players.get(guild)
    if (!p) {
      p = {
        guild,
        voice: {},
        queue: [],
        history: [],
        loop: "none",
        volume: 100,
        paused: false,
        presets: new Set(),
        custom: {},
        position: 0,
        positionAt: Date.now(),
        ping: -1,
      }
      this.players.set(guild, p)
    }
    return p
  }

  async join(p: Player, channel: string): Promise<void> {
    if (!this.client) throw new DefeatError("The music extension is not set up on a client")
    if (!this.connected) throw new DefeatError("Lavalink is not connected")
    if (p.joining?.channel === channel) return p.joining.promise
    if (p.voiceChannel === channel && p.voice.token) return
    p.joining?.reject(new DefeatError("Joining was replaced by another channel"))
    const joining = { channel, ...Promise.withResolvers<void>() }
    p.joining = joining
    const timer = setTimeout(
      () => joining.reject(new DefeatError(`Could not join the voice channel ${channel} in 15 seconds`)),
      15_000,
    )
    try {
      this.client.gatewaySend(4, { guild_id: p.guild, channel_id: channel, self_mute: false, self_deaf: true })
      await joining.promise
    } finally {
      clearTimeout(timer)
      if (p.joining === joining) p.joining = undefined
    }
  }

  async load(query: string, engine?: string): Promise<{ tracks: LavalinkTrack[]; playlist?: string }> {
    if (engine && engine !== this.options.search && !/^[a-z]+search$/.test(engine))
      throw new DefeatError(`"${engine}" is not a search source, use one such as ytsearch or scsearch`)
    const url = /^https?:\/\//i.test(query)
    return this.loadIdentifier(url ? query : `${engine || this.options.search}:${query}`, query)
  }

  private async loadIdentifier(
    identifier: string,
    query: string,
  ): Promise<{ tracks: LavalinkTrack[]; playlist?: string }> {
    const r = await this.rest<{ loadType: string; data: unknown }>(
      "GET",
      `/v4/loadtracks?identifier=${encodeURIComponent(identifier)}`,
    )
    switch (r.loadType) {
      case "track":
        return { tracks: [r.data as LavalinkTrack] }
      case "playlist": {
        const d = r.data as { info: { name: string }; tracks: LavalinkTrack[] }
        return { tracks: d.tracks, playlist: d.info.name }
      }
      case "search":
        return { tracks: r.data as LavalinkTrack[] }
      case "error":
        throw new DefeatError(
          `Could not load "${query}": ${(r.data as { message?: string }).message ?? "unknown error"}`,
        )
      default:
        return { tracks: [] }
    }
  }

  async add(p: Player, tracks: Track[]): Promise<void> {
    const room = this.options.maxQueue - p.queue.length
    if (room < 1) throw new DefeatError(`The queue is full (${this.options.maxQueue} tracks)`)
    p.queue.push(...tracks.slice(0, room))
    if (!p.current) await this.next(p)
  }

  async next(p: Player, how: "finish" | "skip" | "fail" = "finish", passed = 0): Promise<void> {
    const prev = p.current
    if (prev && p.loop === "track" && how === "finish") return this.start(p, prev)
    const dropped = p.queue.splice(0, passed)
    if (prev) {
      p.history = [...p.history, prev].slice(-HISTORY)
      if (p.loop === "queue" && how !== "fail") p.queue.push(prev, ...dropped)
    }
    const next = p.queue.shift()
    if (next) return this.start(p, next)
    p.current = undefined
    if (prev && this.settings.get(p.guild)?.autoplay) {
      const lookup = this.related(p, prev)
      p.autoplay = lookup
      const found = await lookup
      if (p.autoplay !== lookup || this.players.get(p.guild) !== p || p.current || p.queue.length) return
      p.autoplay = undefined
      if (found) return this.start(p, found)
    }
    if (how !== "finish") await this.update(p, { track: { encoded: null } })
    if (prev) this.emit("queueEnd", p, {})
    this.idle(p)
  }

  async related(p: Player, prev: Track): Promise<Track | undefined> {
    const { identifier, sourceName, author } = prev.info
    const seen = new Set([...p.history, ...p.queue, prev].map((t) => t.info.identifier))
    const id =
      sourceName === "youtube"
        ? `https://www.youtube.com/watch?v=${identifier}&list=RD${identifier}`
        : sourceName === "spotify"
          ? `sprec:seed_tracks=${identifier}`
          : `${this.options.search}:${author}`
    try {
      const { tracks } = await this.loadIdentifier(id, id)
      const t = tracks.find((t) => !seen.has(t.info.identifier))
      return t && { encoded: t.encoded, info: t.info, requester: null }
    } catch (e) {
      this.client?.report(e)
      return undefined
    }
  }

  async start(p: Player, track: Track): Promise<void> {
    p.autoplay = undefined
    p.current = track
    at(p, 0)
    this.idle(p)
    await this.update(p, { track: { encoded: track.encoded }, paused: p.paused })
  }

  async stop(p: Player): Promise<void> {
    p.queue = []
    p.current = undefined
    p.autoplay = undefined
    this.idle(p)
    await this.update(p, { track: { encoded: null } })
  }

  idle(p: Player, off = false): void {
    const ms = this.idleTimeout(p.guild)
    const reason =
      off || this.closed || this.settings.get(p.guild)?.stay || !ms || this.players.get(p.guild) !== p
        ? undefined
        : !p.current && !p.queue.length
          ? "queueEnd"
          : this.empty(p)
            ? "empty"
            : undefined
    if (p.idle?.reason === reason) return
    clearTimeout(p.idle?.timer)
    p.idle = reason
      ? {
          reason,
          timer: setTimeout(() => {
            if (this.players.get(p.guild) !== p) return
            this.emit("idleLeave", p, { reason })
            this.leave(p.guild).catch((e) => this.client?.report(e))
          }, ms),
        }
      : undefined
  }

  idleTimeout(guild: string): number {
    return this.settings.get(guild)?.idleTimeout ?? this.options.idleTimeout
  }

  private empty(p: Player): boolean {
    const guild = this.client?.cache.guilds.get(p.guild) as
      | { voice_states?: { channel_id: string | null; user_id: string; member?: { user?: { bot?: boolean } } }[] }
      | undefined
    if (!guild?.voice_states || !p.voiceChannel) return false
    return !guild.voice_states.some(
      (v) => v.channel_id === p.voiceChannel && v.user_id !== this.userId && !v.member?.user?.bot,
    )
  }

  async lyrics(track: LavalinkTrack): Promise<Lyrics | null> {
    try {
      return (
        (await this.rest<Lyrics | undefined>(
          "GET",
          `/v4/lyrics?track=${encodeURIComponent(track.encoded)}&skipTrackSource=false`,
        )) ?? null
      )
    } catch (e) {
      const info = await this.rest<{ plugins?: { name: string }[] }>("GET", "/v4/info").catch(() => undefined)
      if (info && !info.plugins?.some((x) => /lyrics/i.test(x.name)))
        throw new DefeatError(
          "Lyrics need the LavaLyrics plugin (com.github.topi314.lavalyrics:lavalyrics-plugin) on the Lavalink server",
        )
      if (/not found/i.test((e as Error).message)) return null
      throw e
    }
  }

  async destroy(guild: string, keep = false): Promise<void> {
    const p = this.players.get(guild)
    if (!p) return
    this.players.delete(guild)
    this.idle(p, true)
    if (!keep && this.settings.get(guild)?.voice) this.persist(guild)
    p.joining?.reject(new DefeatError("The player was destroyed"))
    if (this.sessionId) await this.rest("DELETE", `/v4/sessions/${this.sessionId}/players/${guild}`).catch(() => {})
  }

  async leave(guild: string, keep = false): Promise<void> {
    if (!this.players.has(guild)) return
    this.inVoice.delete(guild)
    this.client?.gatewaySend(4, { guild_id: guild, channel_id: null, self_mute: false, self_deaf: false })
    return this.destroy(guild, keep)
  }

  position(p: Player): number {
    if (!p.current) return 0
    const at = p.paused ? p.position : p.position + (Date.now() - p.positionAt)
    return p.current.info.isStream ? at : Math.min(at, p.current.info.length)
  }

  filters(p: Pick<Player, "presets" | "custom">): Record<string, unknown> {
    return Object.assign({}, ...[...p.presets].map((name) => FILTER_PRESETS[name]), p.custom)
  }

  async applyFilters(p: Player, next: Pick<Player, "presets" | "custom"> = p): Promise<void> {
    await this.update(p, { filters: this.filters(next) })
    p.presets = next.presets
    p.custom = next.custom
  }
}

const functions = (music: Lavalink) => {
  const player = (ctx: Ctx, fn: string): Player => {
    const p = music.players.get(contextGuild(ctx, fn))
    if (!p) throw new DefeatError(`${fn} needs a music player, use $playTrack first`)
    return p
  }
  const playing = (ctx: Ctx, fn: string) => {
    const p = player(ctx, fn)
    if (!p.current) throw new DefeatError(`${fn} needs a track to be playing`)
    return p as Player & { current: Track }
  }
  const optional = <T>(f: () => T): T | undefined => {
    try {
      return f()
    } catch {
      return undefined
    }
  }
  const slot = (p: Player, n: number, fn: string) => {
    if (!Number.isInteger(n) || n < 1 || n > p.queue.length)
      throw new DefeatError(`${fn}: no track at position ${n}, the queue has ${p.queue.length}`)
    return n - 1
  }
  const resolve = async (ctx: Ctx, fn: string, query: string, engine?: string) => {
    if (/^https?:\/\//i.test(query)) await checkUrl(query, ctx.env.net)
    else if (!query.trim()) throw new DefeatError(`${fn} needs something to search for`)
    music.limit(optional(() => contextGuild(ctx, fn)) ?? optional(() => contextUser(ctx, fn)) ?? "", fn)
    return music.load(query, engine)
  }
  const lyrics = async (ctx: Ctx, fn: string, query?: string) => {
    if (query) {
      const [t] = (await resolve(ctx, fn, query)).tracks
      if (!t) throw new DefeatError(`Nothing found for "${query}"`)
      return music.lyrics(t)
    }
    const p = playing(ctx, fn)
    const { encoded } = p.current
    if (p.lyrics?.encoded === encoded) return p.lyrics.data
    music.limit(p.guild, fn)
    const data = await music.lyrics(p.current)
    p.lyrics = { encoded, data }
    return data
  }
  const text = (l: Lyrics) => l.text ?? l.lines?.map((x) => x.line).join("\n") ?? ""
  const setting = (ctx: Ctx, fn: string, change: Partial<GuildSettings>) =>
    music.configure(contextGuild(ctx, fn), change)
  const settings = (ctx: Ctx, fn: string) => music.guildSettings(contextGuild(ctx, fn))

  return [
    defineFunction({
      name: "$playTrack",
      args: [arg.string(), arg.string(), arg.string().optional()],
      run: async (ctx, channel, query, engine) => {
        const guild = contextGuild(ctx, "$playTrack")
        const busy = () => {
          if (music.busy(guild))
            throw new DefeatError(
              "$playTrack: the bot is already in a voice channel in this server outside the music extension (such as with $joinVC), use $leaveVC first",
            )
        }
        busy()
        await music.guildSettings(guild)
        const { tracks, playlist } = await resolve(ctx, "$playTrack", query, engine)
        if (!tracks.length) throw new DefeatError(`Nothing found for "${query}"`)
        busy()
        const p = music.player(guild)
        p.textChannel = optional(() => contextChannel(ctx, "$playTrack")) ?? p.textChannel
        try {
          await music.join(p, channel)
        } catch (e) {
          if (!p.joining && !p.current && !p.queue.length)
            await (p.voiceChannel ? music.leave(p.guild) : music.destroy(p.guild))
          throw e
        }
        const requester = optional(() => contextUser(ctx, "$playTrack")) ?? null
        await music.add(
          p,
          (playlist ? tracks : tracks.slice(0, 1)).map((t) => ({ encoded: t.encoded, info: t.info, requester })),
        )
      },
    }),
    defineFunction({
      name: "$searchTrack",
      args: [arg.string(), arg.number().optional(), arg.string().optional()],
      run: async (ctx, query, limit, engine) => {
        const { tracks } = await resolve(ctx, "$searchTrack", query, engine)
        return tracks.slice(0, Math.max(0, limit ?? 10)).map((t) => ({ ...t.info }) as Value)
      },
    }),
    defineFunction({
      name: "$skipTrack",
      args: [arg.number().optional()],
      run: async (ctx, amount) => {
        const p = playing(ctx, "$skipTrack")
        const n = amount ?? 1
        if (!Number.isInteger(n) || n < 1) throw new DefeatError(`$skipTrack: amount must be 1 or more, got ${n}`)
        music.limit(p.guild, "$skipTrack")
        await music.next(p, "skip", n - 1)
      },
    }),
    defineFunction({
      name: "$skipTo",
      args: [arg.number()],
      run: async (ctx, position) => {
        const p = playing(ctx, "$skipTo")
        const passed = slot(p, position, "$skipTo")
        music.limit(p.guild, "$skipTo")
        await music.next(p, "skip", passed)
      },
    }),
    defineFunction({
      name: "$playPrevious",
      run: async (ctx) => {
        const p = player(ctx, "$playPrevious")
        const prev = p.history.at(-1)
        if (!prev) throw new DefeatError("$playPrevious: no track has played yet")
        music.limit(p.guild, "$playPrevious")
        p.history.pop()
        if (p.loop === "queue") {
          const i = p.queue.lastIndexOf(prev)
          if (i >= 0) p.queue.splice(i, 1)
        }
        if (p.current) p.queue.unshift(p.current)
        await music.start(p, prev)
      },
    }),
    defineFunction({
      name: "$stopTrack",
      run: async (ctx) => {
        await music.stop(player(ctx, "$stopTrack"))
      },
    }),
    defineFunction({
      name: "$leaveMusic",
      run: async (ctx) => {
        await music.leave(contextGuild(ctx, "$leaveMusic"))
      },
    }),
    ...(["$pauseTrack", "$resumeTrack"] as const).map((name) =>
      defineFunction({
        name,
        run: async (ctx) => {
          const p = playing(ctx, name)
          const paused = name === "$pauseTrack"
          if (p.paused === paused) return
          const position = music.position(p)
          await music.update(p, { paused })
          at(p, position)
          p.paused = paused
        },
      }),
    ),
    defineFunction({
      name: "$isPaused",
      run: (ctx) => music.players.get(contextGuild(ctx, "$isPaused"))?.paused ?? false,
    }),
    defineFunction({
      name: "$isTrackPlaying",
      run: (ctx) => {
        const p = music.players.get(contextGuild(ctx, "$isTrackPlaying"))
        return !!p?.current && !p.paused
      },
    }),
    defineFunction({
      name: "$hasPlayer",
      run: (ctx) => music.players.has(contextGuild(ctx, "$hasPlayer")),
    }),
    defineFunction({
      name: "$seekTrack",
      args: [arg.number()],
      run: async (ctx, ms) => {
        const p = playing(ctx, "$seekTrack")
        if (!p.current.info.isSeekable) throw new DefeatError("$seekTrack: this track cannot be seeked")
        music.limit(p.guild, "$seekTrack")
        const position = Math.max(0, Math.min(Math.round(ms), p.current.info.length))
        await music.update(p, { position })
        at(p, position)
      },
    }),
    defineFunction({
      name: "$playerPosition",
      run: (ctx) => {
        const p = music.players.get(contextGuild(ctx, "$playerPosition"))
        return p ? music.position(p) : 0
      },
    }),
    defineFunction({
      name: "$setVolume",
      args: [arg.number()],
      run: async (ctx, volume) => {
        if (!Number.isInteger(volume) || volume < 0 || volume > 1000)
          throw new DefeatError(`$setVolume: volume must be a whole number from 0 to 1000, got ${volume}`)
        const p = player(ctx, "$setVolume")
        await music.update(p, { volume })
        p.volume = volume
      },
    }),
    defineFunction({
      name: "$getVolume",
      run: (ctx) => music.players.get(contextGuild(ctx, "$getVolume"))?.volume ?? 100,
    }),
    defineFunction({
      name: "$setLoopMode",
      args: [arg.enum(LOOP_MODES)],
      run: (ctx, mode) => {
        player(ctx, "$setLoopMode").loop = mode as LoopMode
      },
    }),
    defineFunction({
      name: "$getLoopMode",
      run: (ctx) => music.players.get(contextGuild(ctx, "$getLoopMode"))?.loop ?? "none",
    }),
    defineFunction({
      name: "$shuffleQueue",
      run: (ctx) => {
        const q = player(ctx, "$shuffleQueue").queue
        for (let i = q.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1))
          ;[q[i], q[j]] = [q[j] as Track, q[i] as Track]
        }
      },
    }),
    defineFunction({
      name: "$clearQueue",
      run: (ctx) => {
        player(ctx, "$clearQueue").queue = []
      },
    }),
    defineFunction({
      name: "$removeTrack",
      args: [arg.number()],
      run: (ctx, position) => {
        const p = player(ctx, "$removeTrack")
        return view(p.queue.splice(slot(p, position, "$removeTrack"), 1)[0] as Track)
      },
    }),
    defineFunction({
      name: "$moveTrack",
      args: [arg.number(), arg.number()],
      run: (ctx, from, to) => {
        const p = player(ctx, "$moveTrack")
        const [t] = p.queue.splice(slot(p, from, "$moveTrack"), 1)
        p.queue.splice(Math.max(0, Math.min(Math.round(to) - 1, p.queue.length)), 0, t as Track)
      },
    }),
    defineFunction({
      name: "$queue",
      args: [arg.number().optional(), arg.number().optional()],
      run: (ctx, start, limit) => {
        const q = music.players.get(contextGuild(ctx, "$queue"))?.queue ?? []
        const from = Math.max(0, (start ?? 1) - 1)
        return q.slice(from, limit === undefined ? undefined : from + Math.max(0, limit)).map(view)
      },
    }),
    defineFunction({
      name: "$queueLength",
      run: (ctx) => music.players.get(contextGuild(ctx, "$queueLength"))?.queue.length ?? 0,
    }),
    defineFunction({
      name: "$queueDuration",
      run: (ctx) => {
        const p = music.players.get(contextGuild(ctx, "$queueDuration"))
        if (!p) return 0
        const left = p.current && !p.current.info.isStream ? p.current.info.length - music.position(p) : 0
        return p.queue.reduce((sum, t) => sum + (t.info.isStream ? 0 : t.info.length), left)
      },
    }),
    defineFunction({
      name: "$queueHistory",
      args: [arg.number().optional()],
      run: (ctx, limit) => {
        const h = music.players.get(contextGuild(ctx, "$queueHistory"))?.history ?? []
        return h
          .toReversed()
          .slice(0, Math.max(0, limit ?? HISTORY))
          .map(view)
      },
    }),
    defineFunction({
      name: "$trackInfo",
      args: [arg.enum(TRACK_PROPERTIES).optional(), arg.number().optional()],
      run: (ctx, property, position) => {
        const p = music.players.get(contextGuild(ctx, "$trackInfo"))
        const n = position ?? 0
        const t = !p ? undefined : n === 0 ? p.current : n === -1 ? (p.queue.at(-1) ?? p.current) : p.queue[n - 1]
        if (!t) return null
        return property ? (view(t)[property] ?? null) : view(t)
      },
    }),
    defineFunction({
      name: "$toggleFilters",
      args: [arg.enum(PRESET_NAMES).rest()],
      run: async (ctx, names) => {
        const p = player(ctx, "$toggleFilters")
        const presets = new Set(p.presets)
        for (const n of names as Preset[]) if (!presets.delete(n)) presets.add(n)
        await music.applyFilters(p, { presets, custom: p.custom })
      },
    }),
    defineFunction({
      name: "$setFilter",
      args: [arg.enum(FILTER_KEYS), arg.string().optional()],
      run: async (ctx, key, json) => {
        const p = player(ctx, "$setFilter")
        const custom = { ...p.custom }
        if (json === undefined || json === "") delete custom[key]
        else {
          try {
            custom[key] = JSON.parse(json)
          } catch {
            throw new DefeatError(`$setFilter: ${key} needs JSON, such as {"speed":1.2}`)
          }
        }
        await music.applyFilters(p, { presets: p.presets, custom })
      },
    }),
    defineFunction({
      name: "$clearFilters",
      run: async (ctx) => {
        await music.applyFilters(player(ctx, "$clearFilters"), { presets: new Set(), custom: {} })
      },
    }),
    defineFunction({
      name: "$getFilters",
      run: (ctx) => [...(music.players.get(contextGuild(ctx, "$getFilters"))?.presets ?? [])],
    }),
    defineFunction({
      name: "$isFilterEnabled",
      args: [arg.enum(PRESET_NAMES)],
      run: (ctx, name) =>
        music.players.get(contextGuild(ctx, "$isFilterEnabled"))?.presets.has(name as Preset) ?? false,
    }),
    defineFunction({
      name: "$musicPing",
      run: (ctx) => music.players.get(contextGuild(ctx, "$musicPing"))?.ping ?? -1,
    }),
    defineFunction({ name: "$musicConnected", run: () => music.connected }),
    defineFunction({
      name: "$lyrics",
      args: [arg.string().optional()],
      run: async (ctx, query) => {
        const l = await lyrics(ctx, "$lyrics", query)
        return l ? text(l) : null
      },
    }),
    defineFunction({
      name: "$trackLyrics",
      args: [arg.string().optional()],
      run: async (ctx, query) => {
        const l = await lyrics(ctx, "$trackLyrics", query)
        if (!l) return null
        const lines = (l.lines ?? []).map(({ timestamp, duration, line }) => ({ timestamp, duration, line }))
        return { sourceName: l.sourceName, provider: l.provider, text: text(l), synced: lines.length > 0, lines }
      },
    }),
    defineFunction({
      name: "$lyricsLine",
      args: [arg.number().optional()],
      run: async (ctx, position) => {
        const l = await lyrics(ctx, "$lyricsLine")
        const p = playing(ctx, "$lyricsLine")
        const ms = position ?? music.position(p)
        return l?.lines?.findLast((x) => x.timestamp <= ms)?.line ?? null
      },
    }),
    defineFunction({
      name: "$setAutoplay",
      args: [arg.enum(SWITCH)],
      run: (ctx, on) => setting(ctx, "$setAutoplay", { autoplay: on === "on" }),
    }),
    defineFunction({
      name: "$autoplay",
      run: async (ctx) => (await settings(ctx, "$autoplay")).autoplay,
    }),
    defineFunction({
      name: "$set247",
      args: [arg.enum(SWITCH)],
      run: (ctx, on) => setting(ctx, "$set247", { stay: on === "on" }),
    }),
    defineFunction({
      name: "$is247",
      run: async (ctx) => (await settings(ctx, "$is247")).stay,
    }),
    defineFunction({
      name: "$setIdleTimeout",
      args: [arg.string()],
      run: (ctx, duration) => {
        const ms = parseDuration(duration)
        if (ms > 2_147_483_647) throw new DefeatError(`$setIdleTimeout: "${duration}" is longer than about 24.8 days`)
        return setting(ctx, "$setIdleTimeout", { idleTimeout: Math.round(ms) })
      },
    }),
    defineFunction({
      name: "$idleTimeout",
      run: async (ctx) => {
        const guild = contextGuild(ctx, "$idleTimeout")
        await music.guildSettings(guild)
        return music.idleTimeout(guild)
      },
    }),
  ]
}

export function defeatMusic(
  options: MusicOptions,
): Extension & { lavalink: Lavalink; destroy: (client: DefeatClient) => void } {
  const lavalink = new Lavalink(options)
  return {
    lavalink,
    destroy: () => lavalink.close(),
    ...defineExtension({
      name: "@bydefeat/defeat.music",
      functions: functions(lavalink),
      events: MUSIC_EVENTS,
      setup: (client) => lavalink.attach(client),
    }),
  }
}

export const definitions = (): Extension => defeatMusic({ url: "http://localhost:2333", password: "" })
