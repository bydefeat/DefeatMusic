import assert from "node:assert/strict"
import { Container, compile, DefeatClient, run } from "@bydefeat/defeatscript"
import { defeatMusic, MUSIC_EVENTS } from "../dist/index.js"

const ext = defeatMusic({ url: "http://localhost:2333", password: "pw" })
const client = new DefeatClient({ token: "t", extensions: [ext] })
const exec = (code) =>
  run(compile(code, client.registry), {
    data: {
      client,
      container: new Container(),
      message: { id: "m", channel_id: "c", guild_id: "g", author: { id: "u" } },
      args: [],
    },
  })

const names = new Set(client.registry.names())
for (const name of ["$playTrack", "$skipTrack", "$queue", "$trackInfo", "$toggleFilters", "$leaveMusic"])
  assert.ok(names.has(name), name)
assert.deepEqual(MUSIC_EVENTS, ["trackStart", "trackEnd", "trackError", "queueEnd", "playerDisconnect"])
assert.equal(await exec("$musicConnected|$hasPlayer|$queueLength|$getVolume|$getLoopMode"), "false|false|0|100|none")
console.log(`${"Deno" in globalThis ? `deno ${Deno.version.deno}` : `node ${process.version}`} smoke ok`)
