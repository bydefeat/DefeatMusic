import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Container, compile, DefeatClient, memoryStore, run, type Store } from "@bydefeat/defeatscript"
import { defeatMusic, type MusicOptions } from "@/index"

const BOT = { id: "900", username: "bot", discriminator: "0", global_name: null, avatar: null }
const MSG = {
  id: "m1",
  channel_id: "c1",
  guild_id: "g1",
  author: { id: "175928847299117063", username: "alice", global_name: "Alice" },
}

const track = (id: string, length = 180_000, isStream = false) => ({
  encoded: `enc:${id}`,
  info: {
    identifier: id,
    isSeekable: !isStream,
    author: "artist",
    length,
    isStream,
    position: 0,
    title: id,
    uri: `https://tracks.test/${id}`,
    artworkUrl: null,
    isrc: null,
    sourceName: "youtube",
  },
  pluginInfo: {},
  userData: {},
})

const load = (identifier: string, base: string) => {
  if (identifier === `${base}/playlist`)
    return {
      loadType: "playlist",
      data: {
        info: { name: "Mix", selectedTrack: -1 },
        pluginInfo: {},
        tracks: ["p1", "p2", "p3"].map((t) => track(t)),
      },
    }
  const mix = identifier.match(/^https:\/\/www\.youtube\.com\/watch\?v=(.+)&list=RD\1$/)?.[1]
  if (mix)
    return {
      loadType: "playlist",
      data: {
        info: { name: "Mix", selectedTrack: 0 },
        pluginInfo: {},
        tracks: [mix, "a", `${mix}+`].map((t) => track(t)),
      },
    }
  if (identifier.startsWith(`${base}/track/`))
    return { loadType: "track", data: track(identifier.split("/").at(-1) ?? "") }
  if (identifier.endsWith(":empty")) return { loadType: "empty", data: {} }
  if (identifier.endsWith(":fail"))
    return { loadType: "error", data: { message: "boom", severity: "common", cause: "x" } }
  const q = identifier.slice(identifier.indexOf(":") + 1)
  if (q.startsWith("live")) return { loadType: "search", data: [track(q, 9_999_999, true)] }
  const length = Number(q.match(/\d+$/)?.[0] ?? 180) * 1000
  return { loadType: "search", data: [track(q, length), track(`${q}-b`), track(`${q}-c`)] }
}

interface Req {
  method: string
  path: string
  query: string
  body: Record<string, unknown> | undefined
}

const until = async (cond: () => unknown, ms = 3000) => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting")
    await Bun.sleep(5)
  }
}

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

const LYRICS = {
  sourceName: "youtube",
  provider: "test",
  text: null,
  lines: [
    { timestamp: 0, duration: 4000, line: "first line", plugin: {} },
    { timestamp: 5000, duration: 4000, line: "second line", plugin: {} },
  ],
  plugin: {},
}

const setup = async (
  options: {
    failSession?: boolean
    attach?: boolean
    noLyrics?: boolean
    music?: Partial<MusicOptions>
    store?: Store
    mixDelay?: number
  } = {},
) => {
  const requests: Req[] = []
  const handshakes: Headers[] = []
  const sockets: Bun.ServerWebSocket<unknown>[] = []
  let sessions = 0
  let resumed = false
  let attempts = 0
  let failPlayers = false
  const server = Bun.serve({
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url)
      if (url.pathname === "/v4/websocket") {
        attempts++
        if (req.headers.get("authorization") !== "pw") return new Response("no", { status: 401 })
        handshakes.push(req.headers)
        return srv.upgrade(req) ? undefined : new Response("no upgrade", { status: 400 })
      }
      if (req.headers.get("authorization") !== "pw") return Response.json({ message: "Unauthorized" }, { status: 401 })
      const text = await req.text()
      requests.push({
        method: req.method,
        path: url.pathname,
        query: url.search,
        body: text ? JSON.parse(text) : undefined,
      })
      if (options.mixDelay && (url.searchParams.get("identifier") ?? "").includes("list=RD"))
        await Bun.sleep(options.mixDelay)
      if (url.pathname === "/v4/loadtracks")
        return Response.json(load(url.searchParams.get("identifier") ?? "", `http://localhost:${srv.port}`))
      if (url.pathname === "/v4/info")
        return Response.json({ plugins: options.noLyrics ? [] : [{ name: "lavalyrics-plugin", version: "1.1.0" }] })
      if (url.pathname === "/v4/lyrics") {
        if (options.noLyrics)
          return Response.json({ status: 404, error: "Not Found", path: url.pathname }, { status: 404 })
        if (url.searchParams.get("track") === "enc:silent")
          return Response.json({ message: "Lyrics not found" }, { status: 404 })
        return Response.json(LYRICS)
      }
      if (req.method === "DELETE") return new Response(null, { status: 204 })
      if (failPlayers && url.pathname.includes("/players/"))
        return Response.json({ message: "player broke" }, { status: 500 })
      if (options.failSession && /^\/v4\/sessions\/[^/]+$/.test(url.pathname))
        return Response.json({ message: "session broke" }, { status: 500 })
      return Response.json({})
    },
    websocket: {
      open(ws) {
        sockets.push(ws)
        ws.send(JSON.stringify({ op: "ready", resumed, sessionId: `s${++sessions}` }))
      },
      message() {},
    },
  })
  const base = `http://localhost:${server.port}`
  const ext = defeatMusic({ url: `${base}/`, password: "pw", ...options.music })
  const errors: unknown[] = []
  const client = new DefeatClient({
    token: "t",
    extensions: [ext],
    store: options.store,
    onError: (e) => errors.push(e),
  })
  cleanups.push(() => {
    ext.lavalink.close()
    server.stop(true)
  })
  const events: { type: string; event: Record<string, unknown> }[] = []
  client.emit = (type, data) => {
    events.push({ type, event: data?.event as Record<string, unknown> })
  }
  const dispatch = (event: string, data: unknown) => {
    for (const l of client.listeners) l(event, data, 0)
  }
  const gateway: { op: number; d: { guild_id: string; channel_id: string | null; self_deaf: boolean } }[] = []
  client.gatewaySend = (op, d) => {
    const v = d as (typeof gateway)[number]["d"]
    gateway.push({ op, d: v })
    if (op !== 4 || !v.channel_id) return
    setTimeout(() => {
      dispatch("VOICE_STATE_UPDATE", {
        guild_id: v.guild_id,
        channel_id: v.channel_id,
        user_id: BOT.id,
        session_id: "vs1",
      })
      dispatch("VOICE_SERVER_UPDATE", { guild_id: v.guild_id, token: "vt", endpoint: "voice.test:443" })
    }, 1)
  }
  if (options.attach !== false) {
    client.user = BOT as never
    ext.lavalink.attach(client)
    await until(() => ext.lavalink.connected)
  }
  const exec = async (code: string) =>
    (await run(compile(code, client.registry), {
      data: { client, container: new Container(), message: MSG, args: [] },
      net: { allowPrivate: true },
    })) ?? ""
  const push = (m: Record<string, unknown>) => sockets.at(-1)?.send(JSON.stringify({ guildId: "g1", ...m }))
  const playerPatches = () => requests.filter((r) => r.method === "PATCH" && r.path.includes("/players/"))
  const lastBody = () => playerPatches().at(-1)?.body
  const p = () => ext.lavalink.players.get("g1")
  const current = () => p()?.current?.info.title
  const titles = () => p()?.queue.map((t) => t.info.title)
  const end = (id: string, reason = "finished") =>
    push({ op: "event", type: "TrackEndEvent", track: track(id), reason })
  const typed = (type: string) => events.filter((e) => e.type === type)
  return {
    ext,
    client,
    server,
    base,
    requests,
    handshakes,
    sockets,
    events,
    errors,
    gateway,
    dispatch,
    exec,
    push,
    playerPatches,
    lastBody,
    p,
    current,
    titles,
    end,
    typed,
    setResumed: (v: boolean) => {
      resumed = v
    },
    attempts: () => attempts,
    setFailPlayers: (v: boolean) => {
      failPlayers = v
    },
  }
}

describe("connection", () => {
  test("opens the websocket with the Lavalink headers and sets up resuming", async () => {
    const t = await setup()
    const h = t.handshakes[0]
    expect(h?.get("authorization")).toBe("pw")
    expect(h?.get("user-id")).toBe(BOT.id)
    expect(h?.get("client-name")).toBe("defeat.music/1.0.0")
    expect(h?.get("session-id")).toBeNull()
    expect(t.ext.lavalink.sessionId).toBe("s1")
    await until(() => t.requests.some((r) => r.path === "/v4/sessions/s1"))
    expect(t.requests.find((r) => r.path === "/v4/sessions/s1")).toMatchObject({
      method: "PATCH",
      body: { resuming: true, timeout: 60 },
    })
    expect(await t.exec("$musicConnected")).toBe("true")
  })

  test("connects on a READY dispatch", async () => {
    const t = await setup({ attach: false })
    t.ext.lavalink.attach(t.client)
    expect(t.ext.lavalink.connected).toBe(false)
    t.dispatch("READY", { user: BOT })
    await until(() => t.ext.lavalink.connected)
    expect(t.handshakes[0]?.get("user-id")).toBe(BOT.id)
  })

  test("reports a failing session update instead of leaving it unhandled", async () => {
    const t = await setup({ failSession: true })
    await until(() => t.errors.length > 0)
    expect(String(t.errors[0])).toContain("session broke")
  })

  test("restores the players even when the session update fails", async () => {
    const t = await setup({ failSession: true })
    await t.exec("$playTrack[v1;song]")
    t.sockets[0]?.close()
    await until(() => t.requests.some((r) => r.path === "/v4/sessions/s2/players/g1"), 4000)
  })

  test("reports a refused password and stops reconnecting", async () => {
    const t = await setup({ attach: false, music: { password: "bad" } })
    t.client.user = BOT as never
    t.ext.lavalink.attach(t.client)
    await until(() => t.errors.length > 0)
    expect(String(t.errors[0])).toContain("Lavalink refused the password (401)")
    await Bun.sleep(1500)
    expect(t.attempts()).toBe(1)
  })

  test("destroy closes the connection and stops reconnecting, and attach is idempotent", async () => {
    const t = await setup()
    const listeners = t.client.listeners.size
    t.ext.lavalink.attach(t.client)
    expect(t.client.listeners.size).toBe(listeners)
    t.sockets[0]?.close()
    await until(() => !t.ext.lavalink.connected)
    t.ext.destroy(t.client)
    await Bun.sleep(1500)
    expect(t.attempts()).toBe(1)
    t.ext.lavalink.attach(t.client)
    await until(() => t.ext.lavalink.connected)
    expect(t.attempts()).toBe(2)
  })

  test("reconnects with its session and restores every player", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;song]")
    await t.exec("$setVolume[50]$toggleFilters[nightcore]")
    Object.assign(t.p() ?? {}, { position: 30_000, positionAt: Date.now() })
    t.sockets[0]?.close()
    await until(() => t.ext.lavalink.sessionId === "s2", 4000)
    expect(t.handshakes[1]?.get("session-id")).toBe("s1")
    await until(() => t.requests.some((r) => r.path === "/v4/sessions/s2/players/g1"))
    const restore = t.requests.find((r) => r.path === "/v4/sessions/s2/players/g1")?.body
    expect(restore).toMatchObject({
      voice: { sessionId: "vs1", token: "vt", endpoint: "voice.test:443", channelId: "v1" },
      track: { encoded: "enc:song" },
      volume: 50,
      paused: false,
      filters: { timescale: { speed: 1.25, pitch: 1.25, rate: 1 } },
    })
    expect(restore?.position).toBeGreaterThanOrEqual(30_000)
    expect(restore?.position).toBeLessThan(40_000)
  })
})

describe("$playTrack", () => {
  test("joins voice, sends the voice state and plays the first search result", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;hello world]")
    expect(t.gateway).toEqual([
      { op: 4, d: { guild_id: "g1", channel_id: "v1", self_mute: false, self_deaf: true } as never },
    ])
    expect(t.requests.find((r) => r.path === "/v4/loadtracks")?.query).toBe(
      `?identifier=${encodeURIComponent("ytsearch:hello world")}`,
    )
    const [voice, play] = t.playerPatches()
    expect(voice?.path).toBe("/v4/sessions/s1/players/g1")
    expect(voice?.query).toBe("")
    expect(voice?.body).toEqual({
      voice: { sessionId: "vs1", token: "vt", endpoint: "voice.test:443", channelId: "v1" },
    })
    expect(play?.body).toEqual({ track: { encoded: "enc:hello world" }, paused: false })
    expect(t.current()).toBe("hello world")
    expect(t.titles()).toEqual([])
    expect(await t.exec("$trackInfo[requester]")).toBe(MSG.author.id)
    expect(await t.exec("$hasPlayer|$isTrackPlaying")).toBe("true|true")
  })

  test("uses the given search engine", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;x;scsearch]")
    expect(t.requests.find((r) => r.path === "/v4/loadtracks")?.query).toBe("?identifier=scsearch%3Ax")
  })

  test("refuses a source that is not a search source", async () => {
    const t = await setup({ music: { search: "dzisrc" } })
    for (const source of ["http", "https", "local", "yt:search", "a/search", "HTTPsearch"])
      await expect(t.exec(`$playTrack[v1;//169.254.169.254/x;${source}]`)).rejects.toThrow("is not a search source")
    await expect(t.exec("$searchTrack[//169.254.169.254/x;1;http]")).rejects.toThrow("is not a search source")
    expect(t.requests.filter((r) => r.path === "/v4/loadtracks")).toEqual([])
    await t.exec("$searchTrack[x;1;ytmsearch]$searchTrack[x;1;dzisrc]")
    expect(t.requests.filter((r) => r.path === "/v4/loadtracks").map((r) => r.query)).toEqual([
      "?identifier=ytmsearch%3Ax",
      "?identifier=dzisrc%3Ax",
    ])
  })

  test("two plays at once on an idle guild share one join", async () => {
    const t = await setup()
    await Promise.all([t.exec("$playTrack[v1;a]"), t.exec("$playTrack[v1;b]")])
    expect(t.gateway.length).toBe(1)
    expect([t.current(), ...(t.titles() ?? [])].toSorted()).toEqual(["a", "b"])
  })

  test("switching channels does not wait for a new voice server", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]")
    t.client.gatewaySend = (op, d) => {
      const v = d as { guild_id: string; channel_id: string }
      t.gateway.push({ op, d: v as never })
      setTimeout(
        () =>
          t.dispatch("VOICE_STATE_UPDATE", {
            guild_id: v.guild_id,
            channel_id: v.channel_id,
            user_id: BOT.id,
            session_id: "vs1",
          }),
        1,
      )
    }
    await t.exec("$playTrack[v2;b]")
    expect(t.gateway.at(-1)?.d.channel_id).toBe("v2")
    expect(t.playerPatches().find((r) => (r.body?.voice as { channelId?: string })?.channelId === "v2")?.body).toEqual({
      voice: { sessionId: "vs1", token: "vt", endpoint: "voice.test:443", channelId: "v2" },
    })
  })

  test("the queue stops at maxQueue", async () => {
    const t = await setup({ music: { maxQueue: 2 } })
    await t.exec("$playTrack[v1;a]$playTrack[v1;b]")
    await t.exec(`$playTrack[v1;${t.base}/playlist]`)
    expect(t.titles()).toEqual(["b", "p1"])
    await expect(t.exec("$playTrack[v1;c]")).rejects.toThrow("The queue is full (2 tracks)")
  })

  test("adds every track of a playlist", async () => {
    const t = await setup()
    await t.exec(`$playTrack[v1;${t.base}/playlist]`)
    expect(t.current()).toBe("p1")
    expect(t.titles()).toEqual(["p2", "p3"])
  })

  test("loads a URL as one track", async () => {
    const t = await setup()
    await t.exec(`$playTrack[v1;${t.base}/track/abc]`)
    expect(t.requests.find((r) => r.path === "/v4/loadtracks")?.query).toBe(
      `?identifier=${encodeURIComponent(`${t.base}/track/abc`)}`,
    )
    expect(t.current()).toBe("abc")
  })

  test("joins only once and queues while a track plays", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$playTrack[v1;b]$playTrack[v1;c]")
    expect(t.gateway.length).toBe(1)
    expect(t.current()).toBe("a")
    expect(t.titles()).toEqual(["b", "c"])
  })

  test("errors on empty and failed loads without joining", async () => {
    const t = await setup()
    await expect(t.exec("$playTrack[v1;empty]")).rejects.toThrow('Nothing found for "empty"')
    await expect(t.exec("$playTrack[v1;fail]")).rejects.toThrow('Could not load "fail": boom')
    await expect(t.exec("$playTrack[v1; ]")).rejects.toThrow("needs something to search for")
    expect(t.gateway).toEqual([])
    expect(t.p()).toBeUndefined()
  })

  test("limits Lavalink loads per server per minute", async () => {
    const t = await setup({ music: { requestsPerMinute: 2 } })
    await t.exec("$searchTrack[a]$playTrack[v1;b]")
    const n = t.requests.length
    await expect(t.exec("$searchTrack[c]")).rejects.toThrow(
      "$searchTrack: this server made 2 music requests in the last minute, try again in 60s",
    )
    await expect(t.exec("$playTrack[v1;c]")).rejects.toThrow("$playTrack: this server made 2 music requests")
    expect(t.requests.length).toBe(n)
    expect(t.titles()).toEqual([])
    const now = Date.now()
    const spy = spyOn(Date, "now").mockReturnValue(now + 60_001)
    try {
      await t.exec("$searchTrack[c]")
    } finally {
      spy.mockRestore()
    }
  })

  test("requestsPerMinute 0 turns the limit off", async () => {
    const t = await setup({ music: { requestsPerMinute: 0 } })
    for (let i = 0; i < 35; i++) await t.exec("$searchTrack[a]")
  })

  test("refuses to play while the bot is in voice outside the extension", async () => {
    const t = await setup()
    t.dispatch("VOICE_STATE_UPDATE", { guild_id: "g1", channel_id: "v9", user_id: BOT.id, session_id: "core" })
    await expect(t.exec("$playTrack[v1;a]")).rejects.toThrow(
      "outside the music extension (such as with $joinVC), use $leaveVC first",
    )
    expect(t.gateway).toEqual([])
    expect(t.p()).toBeUndefined()
    expect(t.requests.some((r) => r.path === "/v4/loadtracks")).toBe(false)
    t.dispatch("VOICE_STATE_UPDATE", { guild_id: "g1", channel_id: null, user_id: BOT.id, session_id: "core" })
    await t.exec("$playTrack[v1;a]")
    expect(t.current()).toBe("a")
  })

  test("a failed join leaves the voice channel it entered", async () => {
    const t = await setup()
    t.setFailPlayers(true)
    await expect(t.exec("$playTrack[v1;a]")).rejects.toThrow("player broke")
    expect(t.gateway.at(-1)?.d.channel_id).toBeNull()
    t.setFailPlayers(false)
    await t.exec("$playTrack[v1;a]")
    expect(t.current()).toBe("a")
  })

  test("its own voice channel and $leaveMusic do not count as outside voice", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$playTrack[v1;b]$leaveMusic$playTrack[v1;c]")
    expect(t.current()).toBe("c")
  })

  test("$joinVC and $leaveVC are refused while a player owns the voice connection", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]")
    await expect(t.exec("$joinVC[v2]")).rejects.toThrow("through @bydefeat/defeat.music")
    await expect(t.exec("$leaveVC")).rejects.toThrow("through @bydefeat/defeat.music")
    await t.exec("$leaveMusic")
    t.ext.lavalink.close()
    expect(t.client.voiceGuards.size).toBe(0)
  })

  test("$searchTrack lists results", async () => {
    const t = await setup()
    expect(JSON.parse(await t.exec("$searchTrack[q;2]")).map((x: { title: string }) => x.title)).toEqual(["q", "q-b"])
    expect(await t.exec("$searchTrack[q;-1]")).toBe("[]")
  })
})

describe("queue", () => {
  test("$queue, $queueLength, $trackInfo and $queueDuration", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a100]$playTrack[v1;b20]$playTrack[v1;c30]$playTrack[v1;d40]")
    expect(await t.exec("$queueLength")).toBe("3")
    expect(JSON.parse(await t.exec("$queue")).map((x: { title: string }) => x.title)).toEqual(["b20", "c30", "d40"])
    expect(JSON.parse(await t.exec("$queue[2;1]")).map((x: { title: string }) => x.title)).toEqual(["c30"])
    expect(await t.exec("$queue[1;-1]")).toBe("[]")
    expect(await t.exec("$trackInfo[title]|$trackInfo[title;1]|$trackInfo[title;3]|$trackInfo[title;-1]")).toBe(
      "a100|b20|d40|d40",
    )
    expect(await t.exec("$trackInfo[title;9]")).toBe("")
    expect(JSON.parse(await t.exec("$trackInfo"))).toMatchObject({
      title: "a100",
      length: 100_000,
      requester: MSG.author.id,
    })
    const left = Number(await t.exec("$queueDuration"))
    expect(left).toBeLessThanOrEqual(190_000)
    expect(left).toBeGreaterThan(189_000)
  })

  test("$trackInfo[;-1] falls back to the current track and streams count no duration", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;live]")
    expect(await t.exec("$trackInfo[title;-1]|$queueDuration")).toBe("live|0")
  })

  test("a finished track starts the next one, and queueEnd follows the last", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$playTrack[v1;b]")
    t.push({ op: "event", type: "TrackStartEvent", track: track("a") })
    await until(() => t.typed("trackStart").length === 1)
    expect(t.typed("trackStart")[0]?.event).toMatchObject({
      guild_id: "g1",
      channel_id: "c1",
      voice_channel_id: "v1",
      track: { title: "a" },
    })
    t.end("a")
    await until(() => t.current() === "b")
    expect(t.lastBody()).toEqual({ track: { encoded: "enc:b" }, paused: false })
    expect(t.typed("trackEnd")[0]?.event).toMatchObject({ track: { title: "a" }, reason: "finished" })
    t.end("b")
    await until(() => t.typed("queueEnd").length === 1)
    expect(t.current()).toBeUndefined()
    expect(JSON.parse(await t.exec("$queueHistory")).map((x: { title: string }) => x.title)).toEqual(["b", "a"])
    expect(JSON.parse(await t.exec("$queueHistory[1]")).map((x: { title: string }) => x.title)).toEqual(["b"])
    expect(await t.exec("$queueHistory[0]|$queueHistory[-1]")).toBe("[]|[]")
  })

  test("loop track replays the track and loop queue cycles it", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$playTrack[v1;b]$setLoopMode[track]")
    expect(await t.exec("$getLoopMode")).toBe("track")
    const before = t.playerPatches().length
    t.end("a")
    await until(() => t.playerPatches().length > before)
    expect(t.current()).toBe("a")
    expect(t.lastBody()).toEqual({ track: { encoded: "enc:a" }, paused: false })
    await t.exec("$setLoopMode[queue]")
    t.end("a")
    await until(() => t.current() === "b")
    expect(t.titles()).toEqual(["a"])
    t.end("b")
    await until(() => t.current() === "a")
    expect(t.titles()).toEqual(["b"])
    expect(t.typed("queueEnd")).toEqual([])
  })

  test("a track that fails to load is not replayed by loop track", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$playTrack[v1;b]$setLoopMode[track]")
    t.end("a", "loadFailed")
    await until(() => t.current() === "b")
  })

  test("loop queue does not requeue a track that failed to load or got stuck", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$playTrack[v1;b]$playTrack[v1;c]$setLoopMode[queue]")
    t.end("a", "loadFailed")
    await until(() => t.current() === "b")
    t.push({ op: "event", type: "TrackStuckEvent", track: track("b"), thresholdMs: 1000 })
    await until(() => t.current() === "c")
    expect(t.titles()).toEqual([])
  })

  test("loop queue rotates skipped tracks and $playPrevious does not duplicate", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$playTrack[v1;b]$playTrack[v1;c]$playTrack[v1;d]$setLoopMode[queue]")
    await t.exec("$skipTrack[2]")
    expect(t.current()).toBe("c")
    expect(t.titles()).toEqual(["d", "a", "b"])
    await t.exec("$skipTo[2]")
    expect(t.current()).toBe("a")
    expect(t.titles()).toEqual(["b", "c", "d"])
    await t.exec("$playPrevious")
    expect(t.current()).toBe("c")
    expect(t.titles()).toEqual(["a", "b", "d"])
  })

  test("trackError on exceptions, and a stuck track moves on", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$playTrack[v1;b]")
    t.push({
      op: "event",
      type: "TrackExceptionEvent",
      track: track("a"),
      exception: { message: "bad", severity: "common" },
    })
    await until(() => t.typed("trackError").length === 1)
    expect(t.typed("trackError")[0]?.event).toMatchObject({ track: { title: "a" }, error: "bad" })
    expect(t.current()).toBe("a")
    t.push({ op: "event", type: "TrackStuckEvent", track: track("a"), thresholdMs: 1000 })
    await until(() => t.current() === "b")
    expect(t.typed("trackError")[1]?.event).toMatchObject({ error: "The track got stuck" })
  })

  test("playerUpdate sets the position and ping", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$pauseTrack")
    t.push({ op: "playerUpdate", state: { time: Date.now(), position: 12_345, connected: true, ping: 42 } })
    await until(() => t.p()?.ping === 42)
    expect(await t.exec("$playerPosition|$musicPing")).toBe("12345|42")
  })

  test("$removeTrack, $moveTrack, $clearQueue and $shuffleQueue", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$playTrack[v1;b]$playTrack[v1;c]$playTrack[v1;d]")
    expect(JSON.parse(await t.exec("$removeTrack[2]")).title).toBe("c")
    await t.exec("$moveTrack[2;1]")
    expect(t.titles()).toEqual(["d", "b"])
    await t.exec("$shuffleQueue")
    expect(t.titles()?.toSorted()).toEqual(["b", "d"])
    await expect(t.exec("$removeTrack[5]")).rejects.toThrow("no track at position 5, the queue has 2")
    await t.exec("$clearQueue")
    expect(await t.exec("$queueLength")).toBe("0")
  })
})

describe("controls", () => {
  test("$skipTrack plays the next track and emits trackEnd for the replaced one", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$playTrack[v1;b]$playTrack[v1;c]$playTrack[v1;d]")
    await t.exec("$skipTrack")
    expect(t.current()).toBe("b")
    expect(t.lastBody()).toEqual({ track: { encoded: "enc:b" }, paused: false })
    t.end("a", "replaced")
    await until(() => t.typed("trackEnd").length === 1)
    expect(t.typed("trackEnd")[0]?.event).toMatchObject({ track: { title: "a" }, reason: "replaced" })
    expect(t.current()).toBe("b")
    await t.exec("$skipTrack[2]")
    expect(t.current()).toBe("d")
    await expect(t.exec("$skipTrack[0]")).rejects.toThrow("amount must be 1 or more")
  })

  test("$skipTrack past the end stops the player and ends the queue", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$skipTrack")
    expect(t.current()).toBeUndefined()
    expect(t.lastBody()).toEqual({ track: { encoded: null } })
    expect(t.typed("queueEnd").length).toBe(1)
    await expect(t.exec("$skipTrack")).rejects.toThrow("$skipTrack needs a track to be playing")
  })

  test("$skipTo jumps to a queue position", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$playTrack[v1;b]$playTrack[v1;c]$playTrack[v1;d]")
    await t.exec("$skipTo[3]")
    expect(t.current()).toBe("d")
    expect(t.titles()).toEqual([])
    await expect(t.exec("$skipTo[1]")).rejects.toThrow("no track at position 1")
  })

  test("$playPrevious plays the last track again and requeues the current one", async () => {
    const t = await setup()
    await expect(t.exec("$playPrevious")).rejects.toThrow("needs a music player")
    await t.exec("$playTrack[v1;a]$playTrack[v1;b]$skipTrack")
    await t.exec("$playPrevious")
    expect(t.current()).toBe("a")
    expect(t.titles()).toEqual(["b"])
    expect(t.lastBody()).toEqual({ track: { encoded: "enc:a" }, paused: false })
    await expect(t.exec("$playPrevious")).rejects.toThrow("no track has played yet")
  })

  test("$stopTrack clears the queue and stops", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$playTrack[v1;b]$stopTrack")
    expect(t.current()).toBeUndefined()
    expect(t.titles()).toEqual([])
    expect(t.lastBody()).toEqual({ track: { encoded: null } })
    expect(t.p()).toBeDefined()
  })

  test("$leaveMusic leaves voice and destroys the player", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$leaveMusic")
    expect(t.gateway.at(-1)).toEqual({
      op: 4,
      d: { guild_id: "g1", channel_id: null, self_mute: false, self_deaf: false } as never,
    })
    expect(t.requests.at(-1)).toMatchObject({ method: "DELETE", path: "/v4/sessions/s1/players/g1" })
    expect(await t.exec("$hasPlayer")).toBe("false")
  })

  test("$leaveMusic without a player sends nothing", async () => {
    const t = await setup()
    await t.exec("$leaveMusic")
    expect(t.gateway).toEqual([])
  })

  test("$setLoopMode needs a player and does not create one", async () => {
    const t = await setup()
    await expect(t.exec("$setLoopMode[queue]")).rejects.toThrow("$setLoopMode needs a music player")
    expect(await t.exec("$hasPlayer")).toBe("false")
  })

  test("the player is destroyed when the bot leaves the guild", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]")
    t.dispatch("GUILD_DELETE", { id: "g1", unavailable: true })
    expect(t.p()).toBeDefined()
    t.dispatch("GUILD_DELETE", { id: "g1" })
    expect(t.p()).toBeUndefined()
    await until(() => t.requests.some((r) => r.method === "DELETE"))
  })

  test("pause, seek and volume change nothing when Lavalink refuses or is not connected", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]")
    t.setFailPlayers(true)
    for (const code of ["$pauseTrack", "$seekTrack[60000]", "$setVolume[50]"])
      await expect(t.exec(code)).rejects.toThrow("player broke")
    t.setFailPlayers(false)
    t.ext.lavalink.sessionId = undefined
    const n = t.requests.length
    for (const code of ["$pauseTrack", "$seekTrack[60000]", "$setVolume[50]"])
      await expect(t.exec(code)).rejects.toThrow("Lavalink is not connected")
    expect(t.requests.length).toBe(n)
    expect(await t.exec("$isPaused|$getVolume")).toBe("false|100")
    expect(Number(await t.exec("$playerPosition"))).toBeLessThan(60_000)
  })

  test("pause, resume, seek and volume", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$pauseTrack")
    expect(t.lastBody()).toEqual({ paused: true })
    expect(t.playerPatches().at(-1)?.query).toBe("")
    expect(await t.exec("$isPaused|$isTrackPlaying")).toBe("true|false")
    const n = t.playerPatches().length
    await t.exec("$pauseTrack")
    expect(t.playerPatches().length).toBe(n)
    await t.exec("$resumeTrack")
    expect(t.lastBody()).toEqual({ paused: false })
    await t.exec("$seekTrack[60000]")
    expect(t.lastBody()).toEqual({ position: 60_000 })
    await t.exec("$seekTrack[999999999]")
    expect(t.lastBody()).toEqual({ position: 180_000 })
    await t.exec("$seekTrack[-5]")
    expect(t.lastBody()).toEqual({ position: 0 })
    await t.exec("$setVolume[250]")
    expect(t.lastBody()).toEqual({ volume: 250 })
    expect(await t.exec("$getVolume")).toBe("250")
    await expect(t.exec("$setVolume[1001]")).rejects.toThrow("from 0 to 1000, got 1001")
    await expect(t.exec("$setVolume[-1]")).rejects.toThrow("from 0 to 1000")
    await expect(t.exec("$setVolume[1.5]")).rejects.toThrow("whole number")
  })

  test("a stream cannot be seeked", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;live]")
    await expect(t.exec("$seekTrack[10]")).rejects.toThrow("cannot be seeked")
  })

  test("playerDisconnect when the bot leaves the voice channel", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]")
    t.dispatch("VOICE_STATE_UPDATE", { guild_id: "g1", channel_id: null, user_id: BOT.id, session_id: "vs1" })
    expect(t.typed("playerDisconnect")[0]?.event).toMatchObject({ guild_id: "g1", voice_channel_id: "v1" })
    expect(t.p()).toBeUndefined()
    await until(() => t.requests.some((r) => r.method === "DELETE"))
  })

  test("other users' voice states are ignored", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]")
    t.dispatch("VOICE_STATE_UPDATE", { guild_id: "g1", channel_id: null, user_id: "1", session_id: "x" })
    expect(t.typed("playerDisconnect")).toEqual([])
    expect(t.p()).toBeDefined()
  })
})

describe("filters", () => {
  test("$toggleFilters, $setFilter and $clearFilters send the merged filters", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$toggleFilters[nightcore;8d]")
    expect(t.lastBody()).toEqual({
      filters: { timescale: { speed: 1.25, pitch: 1.25, rate: 1 }, rotation: { rotationHz: 0.2 } },
    })
    expect(await t.exec("$getFilters|$isFilterEnabled[8d]|$isFilterEnabled[karaoke]")).toBe(
      '["nightcore","8d"]|true|false',
    )
    await t.exec("$toggleFilters[nightcore]")
    expect(t.lastBody()).toEqual({ filters: { rotation: { rotationHz: 0.2 } } })
    await t.exec('$setFilter[timescale;{"speed":1.1}]')
    expect(t.lastBody()).toEqual({ filters: { rotation: { rotationHz: 0.2 }, timescale: { speed: 1.1 } } })
    await t.exec("$setFilter[timescale]")
    expect(t.lastBody()).toEqual({ filters: { rotation: { rotationHz: 0.2 } } })
    await expect(t.exec("$setFilter[volume;nope]")).rejects.toThrow("volume needs JSON")
    await t.exec("$setFilter[volume;0.5]$clearFilters")
    expect(t.lastBody()).toEqual({ filters: {} })
    expect(await t.exec("$getFilters")).toBe("[]")
  })
})

describe("edge cases", () => {
  test("trackEnd after $playPrevious reports the replaced track", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$playTrack[v1;b]$skipTrack$playPrevious")
    t.end("b", "replaced")
    await until(() => t.typed("trackEnd").length === 1)
    expect(t.typed("trackEnd")[0]?.event).toMatchObject({ track: { title: "b" }, reason: "replaced" })
  })

  test("$stopTrack runs trackEnd with the track Lavalink stopped", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$stopTrack")
    t.end("a", "stopped")
    await until(() => t.typed("trackEnd").length === 1)
    expect(t.typed("trackEnd")[0]?.event).toMatchObject({ track: { title: "a", requester: null }, reason: "stopped" })
  })

  test("a late stuck event for an old track does not skip the playing one", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]$playTrack[v1;b]$playTrack[v1;c]$skipTrack")
    t.push({ op: "event", type: "TrackStuckEvent", track: track("a"), thresholdMs: 1000 })
    await until(() => t.typed("trackError").length === 1)
    expect(t.typed("trackError")[0]?.event).toMatchObject({ track: { title: "a" } })
    expect(t.current()).toBe("b")
    expect(t.titles()).toEqual(["c"])
  })

  test("filters Lavalink refused are not kept", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]")
    t.setFailPlayers(true)
    await expect(t.exec('$setFilter[timescale;{"speed":-1}]')).rejects.toThrow("player broke")
    await expect(t.exec("$toggleFilters[8d]")).rejects.toThrow("player broke")
    t.setFailPlayers(false)
    expect(await t.exec("$getFilters")).toBe("[]")
    await t.exec("$toggleFilters[nightcore]")
    expect(t.lastBody()).toEqual({ filters: { timescale: { speed: 1.25, pitch: 1.25, rate: 1 } } })
  })

  test("a restore after a long outage resumes at the last known position", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;song]")
    Object.assign(t.p() ?? {}, { position: 30_000, positionAt: Date.now() - 600_000 })
    t.sockets[0]?.close()
    await until(() => t.requests.some((r) => r.path === "/v4/sessions/s2/players/g1"), 4000)
    expect(t.requests.find((r) => r.path === "/v4/sessions/s2/players/g1")?.body?.position).toBe(30_000)
    const now = Number(await t.exec("$playerPosition"))
    expect(now).toBeGreaterThanOrEqual(30_000)
    expect(now).toBeLessThan(40_000)
  })

  test("the rate limit forgets keys idle for a minute", async () => {
    const t = await setup()
    const requests = (t.ext.lavalink as unknown as { requests: Map<string, number[]> }).requests
    t.ext.lavalink.limit("u1", "$searchTrack")
    t.ext.lavalink.limit("u2", "$searchTrack")
    const spy = spyOn(Date, "now").mockReturnValue(Date.now() + 60_001)
    try {
      t.ext.lavalink.limit("u3", "$searchTrack")
    } finally {
      spy.mockRestore()
    }
    expect([...requests.keys()]).toEqual(["u3"])
  })

  test("skips, $playPrevious and seeks count toward the rate limit", async () => {
    const t = await setup({ music: { requestsPerMinute: 4 } })
    await t.exec(`$playTrack[v1;${t.base}/playlist]$skipTrack$skipTo[1]$playPrevious`)
    for (const code of ["$skipTrack", "$skipTo[1]", "$playPrevious", "$seekTrack[1000]"])
      await expect(t.exec(code)).rejects.toThrow("this server made 4 music requests")
    expect(t.current()).toBe("p2")
    await t.exec("$pauseTrack$setVolume[50]$stopTrack")
  })

  test("a voice leave that arrives after a new join does not destroy the new player", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]")
    const send = t.client.gatewaySend
    let left: string | undefined
    t.client.gatewaySend = (op, d) => {
      const v = d as { guild_id: string; channel_id: string | null }
      const guild = left
      if (guild)
        setTimeout(() =>
          t.dispatch("VOICE_STATE_UPDATE", { guild_id: guild, channel_id: null, user_id: BOT.id, session_id: "vs1" }),
        )
      left = v.channel_id ? undefined : v.guild_id
      send.call(t.client, op, d)
    }
    await t.exec("$leaveMusic$playTrack[v1;b]")
    await Bun.sleep(20)
    expect(t.current()).toBe("b")
    expect(t.typed("playerDisconnect")).toEqual([])
  })
})

describe("lyrics", () => {
  test("$lyrics, $trackLyrics and $lyricsLine for the current track, fetched once", async () => {
    const t = await setup()
    await t.exec("$playTrack[v1;a]")
    expect(await t.exec("$lyrics")).toBe("first line\nsecond line")
    expect(JSON.parse(await t.exec("$trackLyrics"))).toEqual({
      sourceName: "youtube",
      provider: "test",
      text: "first line\nsecond line",
      synced: true,
      lines: [
        { timestamp: 0, duration: 4000, line: "first line" },
        { timestamp: 5000, duration: 4000, line: "second line" },
      ],
    })
    expect(await t.exec("$lyricsLine|$lyricsLine[6000]")).toBe("first line|second line")
    const asked = t.requests.filter((r) => r.path === "/v4/lyrics")
    expect(asked.map((r) => r.query)).toEqual(["?track=enc%3Aa&skipTrackSource=false"])
  })

  test("$lyrics with a query loads the first result, and a track without lyrics gives nothing", async () => {
    const t = await setup()
    expect(await t.exec("$lyrics[some song]")).toBe("first line\nsecond line")
    expect(t.requests.find((r) => r.path === "/v4/lyrics")?.query).toContain("enc%3Asome%20song")
    expect(await t.exec("$lyrics[silent]|$trackLyrics[silent]")).toBe("|")
    await expect(t.exec("$lyrics")).rejects.toThrow("$lyrics needs a music player")
  })

  test("a clear error without the LavaLyrics plugin", async () => {
    const t = await setup({ noLyrics: true })
    await t.exec("$playTrack[v1;a]")
    await expect(t.exec("$lyrics")).rejects.toThrow("Lyrics need the LavaLyrics plugin")
  })
})

describe("autoplay", () => {
  test("plays a related track from the YouTube mix when the queue ends, without repeats", async () => {
    const t = await setup()
    expect(await t.exec("$autoplay")).toBe("false")
    await t.exec("$playTrack[v1;a]$setAutoplay[on]")
    expect(await t.exec("$autoplay")).toBe("true")
    t.end("a")
    await until(() => t.current() === "a+")
    expect(t.requests.filter((r) => r.path === "/v4/loadtracks").at(-1)?.query).toBe(
      `?identifier=${encodeURIComponent("https://www.youtube.com/watch?v=a&list=RDa")}`,
    )
    expect(await t.exec("$trackInfo[requester]")).toBe("")
    t.end("a+")
    await until(() => t.current() === "a++")
    expect(t.typed("queueEnd")).toEqual([])
    await t.exec("$setAutoplay[off]")
    t.end("a++")
    await until(() => t.typed("queueEnd").length === 1)
  })

  const looking = async () => {
    const t = await setup({ mixDelay: 100 })
    await t.exec("$playTrack[v1;a]$setAutoplay[on]")
    t.end("a")
    await until(() => t.requests.some((r) => r.query.includes("RD")))
    return t
  }
  const mixes = (t: Awaited<ReturnType<typeof setup>>) => t.requests.filter((r) => r.query.includes("RD")).length

  test("$stopTrack during the lookup keeps the player stopped", async () => {
    const t = await looking()
    await t.exec("$stopTrack")
    await Bun.sleep(150)
    expect(t.current()).toBeUndefined()
    expect(t.lastBody()).toEqual({ track: { encoded: null } })
  })

  test("$leaveMusic during the lookup sends nothing after the player is deleted", async () => {
    const t = await looking()
    await t.exec("$leaveMusic")
    await Bun.sleep(150)
    expect(t.p()).toBeUndefined()
    expect(t.requests.at(-1)?.method).toBe("DELETE")
  })

  test("$playTrack during the lookup plays its track and drops the related one", async () => {
    const t = await looking()
    await t.exec("$playTrack[v1;b]")
    await Bun.sleep(150)
    expect(t.current()).toBe("b")
    expect(t.titles()).toEqual([])
    expect(t.playerPatches().some((r) => JSON.stringify(r.body).includes("enc:a+"))).toBe(false)
  })

  test("$skipTrack during the lookup does not look up again", async () => {
    const t = await looking()
    await expect(t.exec("$skipTrack")).rejects.toThrow("needs a track to be playing")
    await until(() => t.current() === "a+")
    expect(t.p()?.history.map((x) => x.info.title)).toEqual(["a"])
    expect(mixes(t)).toBe(1)
  })
})

describe("24/7 and idle leave", () => {
  test("leaves after the queue ended for idleTimeout and emits idleLeave", async () => {
    const t = await setup({ music: { idleTimeout: 30 } })
    await t.exec("$playTrack[v1;a]")
    t.end("a")
    await until(() => t.typed("idleLeave").length === 1)
    expect(t.typed("idleLeave")[0]?.event).toMatchObject({ guild_id: "g1", voice_channel_id: "v1", reason: "queueEnd" })
    expect(t.gateway.at(-1)?.d.channel_id).toBeNull()
    expect(t.p()).toBeUndefined()
  })

  test("$set247 keeps the bot in voice and $setIdleTimeout overrides the option", async () => {
    const t = await setup({ music: { idleTimeout: 30 } })
    await t.exec("$playTrack[v1;a]$set247[on]")
    expect(await t.exec("$is247|$idleTimeout")).toBe("true|30")
    t.end("a")
    await until(() => t.typed("queueEnd").length === 1)
    await Bun.sleep(80)
    expect(t.p()).toBeDefined()
    await t.exec("$setIdleTimeout[0]$set247[off]")
    await Bun.sleep(80)
    expect(t.p()).toBeDefined()
    await t.exec("$setIdleTimeout[20ms]")
    expect(await t.exec("$idleTimeout")).toBe("20")
    await until(() => t.p() === undefined)
    await expect(t.exec("$setIdleTimeout[30d]")).rejects.toThrow("longer than about 24.8 days")
  })

  test("leaves a voice channel that stayed empty, and a listener coming back cancels it", async () => {
    const t = await setup({ music: { idleTimeout: 60 } })
    const voice = [
      { channel_id: "v1", user_id: BOT.id },
      { channel_id: "v1", user_id: "u1", member: { user: { bot: false } } },
      { channel_id: "v1", user_id: "b2", member: { user: { bot: true } } },
    ]
    t.client.cache.raw.guilds.set("g1", { id: "g1", voice_states: voice } as never)
    await t.exec("$playTrack[v1;a]")
    const away = () => {
      t.client.cache.raw.guilds.set("g1", { id: "g1", voice_states: voice.filter((v) => v.user_id !== "u1") } as never)
      t.dispatch("VOICE_STATE_UPDATE", { guild_id: "g1", channel_id: null, user_id: "u1", session_id: "x" })
    }
    away()
    await Bun.sleep(20)
    t.client.cache.raw.guilds.set("g1", { id: "g1", voice_states: voice } as never)
    t.dispatch("VOICE_STATE_UPDATE", { guild_id: "g1", channel_id: "v1", user_id: "u1", session_id: "x" })
    await Bun.sleep(80)
    expect(t.p()).toBeDefined()
    away()
    await until(() => t.typed("idleLeave").length === 1)
    expect(t.typed("idleLeave")[0]?.event).toMatchObject({ reason: "empty" })
    expect(t.p()).toBeUndefined()
  })

  test("no idle leave after close", async () => {
    const t = await setup({ music: { idleTimeout: 30 } })
    await t.exec("$playTrack[v1;a]")
    t.end("a")
    await until(() => t.typed("queueEnd").length === 1)
    t.ext.lavalink.close()
    t.dispatch("VOICE_STATE_UPDATE", { guild_id: "g1", channel_id: "v1", user_id: "555", session_id: "x" })
    await Bun.sleep(80)
    expect(t.typed("idleLeave")).toEqual([])
    expect(t.gateway.some((g) => g.d.channel_id === null)).toBe(false)
  })
})

describe("saved settings", () => {
  test("settings changed at once are all kept", async () => {
    const store = memoryStore()
    const t = await setup({ store })
    await Promise.all([t.exec("$setAutoplay[on]"), t.exec("$set247[on]"), t.exec("$setIdleTimeout[5s]")])
    expect(await t.exec("$autoplay|$is247|$idleTimeout")).toBe("true|true|5000")
    expect(store.get("music:g1")).toEqual({ autoplay: true, stay: true, idleTimeout: 5000 })
  })

  test("survive a new client and extension on the same store, loaded once per server", async () => {
    const store = memoryStore()
    const first = await setup({ store })
    await first.exec("$setAutoplay[on]$setIdleTimeout[30s]")
    expect(store.get("music:g1")).toEqual({ autoplay: true, stay: false, idleTimeout: 30_000 })
    let gets = 0
    const slow: Store = {
      ...store,
      get: async (key) => {
        gets++
        await Bun.sleep(10)
        return store.get(key)
      },
    }
    const second = await setup({ store: slow, music: { idleTimeout: 5 } })
    expect(await Promise.all([second.exec("$autoplay"), second.exec("$is247"), second.exec("$idleTimeout")])).toEqual([
      "true",
      "false",
      "30000",
    ])
    expect(gets).toBe(1)
    await second.exec("$setIdleTimeout[0]$setAutoplay[off]")
    expect(store.get("music:g1")).toEqual({ autoplay: false, stay: false, idleTimeout: 0 })
  })

  test("24/7 saves the voice channel and joins it again once the server is ready", async () => {
    const store = memoryStore()
    const first = await setup({ store })
    await first.exec("$set247[on]$playTrack[v1;a]")
    await until(() => (store.get("music:g1") as { voice?: string } | undefined)?.voice === "v1")
    first.ext.lavalink.close()
    const second = await setup({ store })
    await Bun.sleep(30)
    expect(second.gateway).toEqual([])
    second.dispatch("GUILD_CREATE", { id: "g1" })
    await until(() => second.playerPatches().length > 0)
    expect(second.gateway).toEqual([
      { op: 4, d: { guild_id: "g1", channel_id: "v1", self_mute: false, self_deaf: true } as never },
    ])
    expect(second.lastBody()).toMatchObject({ voice: { channelId: "v1" } })
    expect(await second.exec("$is247|$hasPlayer")).toBe("true|true")
    await second.exec("$leaveMusic")
    await until(() => (store.get("music:g1") as { voice?: string } | undefined)?.voice === undefined)
    const third = await setup({ store })
    third.client.cache.raw.guilds.set("g1", { id: "g1" } as never)
    third.sockets[0]?.close()
    await until(() => third.ext.lavalink.sessionId === "s2", 4000)
    await Bun.sleep(30)
    expect(third.gateway).toEqual([])
  })

  test("a server already in the cache is joined when Lavalink is ready, and a failed join keeps the channel", async () => {
    const store = memoryStore()
    store.set("music:g1", { autoplay: false, stay: true, voice: "v9" })
    const t = await setup({ store, attach: false })
    t.client.cache.raw.guilds.set("g1", { id: "g1" } as never)
    t.client.gatewaySend = () => {}
    t.client.user = { id: "900" } as never
    t.ext.lavalink.attach(t.client)
    await until(() => t.p() !== undefined)
    expect(t.p()?.joining?.channel).toBe("v9")
    t.p()?.joining?.reject(new Error("gone"))
    await until(() => t.p() === undefined)
    await Bun.sleep(20)
    expect(store.get("music:g1")).toEqual({ autoplay: false, stay: true, voice: "v9" })
    expect(t.ext.lavalink.settings.get("g1")?.voice).toBe("v9")
  })
})
