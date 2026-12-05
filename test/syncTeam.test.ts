// Team sync: two people syncing one Team Create place. Rojo's Studio plugin lets one person per Team
// Create place sync (ServerStorage.__Rojo_SessionLock); Forge Bridge v18 reports who holds it with each
// poll, and while someone else does, Forge ('forge' engine) pushes this person's disk edits to Studio
// through the bridge itself.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { StudioBridge } from '../src/main/services/studio/bridge.ts'
import { SyncEngine } from '../src/main/services/sync/engine.ts'
import { loadPlaces, placeFor } from '../src/main/services/sync/mapping.ts'
import { SyncService } from '../src/main/services/sync/service.ts'
import { PLUGIN_VERSION, pluginSource, TEAM_SYNC_PLUGIN_VERSION } from '../src/shared/studio/plugin.ts'
import { parsePollSync, parsePollTeam } from '../src/shared/sync/protocol.ts'
import { SYNC_TEAM_SETTING } from '../src/shared/sync/types.ts'

const dirs: string[] = []
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

function put(root: string, rel: string, text: string): void {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, text, 'utf8')
}

const PLACE = 4242
const NAME = 'TeamGame'
const read = (root: string, rel: string) => readFileSync(join(root, rel), 'utf8')

test('parsePollTeam: Team Create members and Rojo lock from a v18 poll; junk names dropped', () => {
  assert.equal(parsePollTeam(new URLSearchParams('tm=Bob')), undefined)
  assert.deepEqual(parsePollTeam(new URLSearchParams('tc=1&tm=')), { others: [] })
  assert.deepEqual(parsePollTeam(new URLSearchParams('tc=1&tm=Jarlespa02,DaniDuveeet,Jarlespa02,bad%20name,..%2F&rl=Jarlespa02')), { others: ['Jarlespa02', 'DaniDuveeet'], rojoHolder: 'Jarlespa02' })
  assert.deepEqual(parsePollTeam(new URLSearchParams('tc=1&tm=Jarlespa02&rm=1&rl=Jarlespa02')), { others: ['Jarlespa02'], rojoMine: true })
  assert.deepEqual(parsePollTeam(new URLSearchParams('tc=1&tm=A&rl=not%20a%20name')), { others: ['A'] })
  const many = Array.from({ length: 40 }, (_, i) => `u${i}`).join(',')
  assert.equal(parsePollTeam(new URLSearchParams(`tc=1&tm=${many}`))!.others.length, 16)
  const info = parsePollSync(new URLSearchParams(`v=18&placeId=${PLACE}&sync=&tc=1&tm=Jarlespa02&rl=Jarlespa02`))
  assert.deepEqual(info?.team, { others: ['Jarlespa02'], rojoHolder: 'Jarlespa02' })
})

test('plugin template reports Team Create members and the Rojo lock with each poll (v18)', () => {
  assert.ok(PLUGIN_VERSION >= TEAM_SYNC_PLUGIN_VERSION)
  const template = readFileSync(join(import.meta.dirname, '..', 'resources', 'studio', 'ForgeBridge.luau'), 'utf8')
  assert.match(template, /forge-bridge-template: 18/)
  const src = pluginSource(template, { port: 1234 })
  assert.match(src, /__Rojo_SessionLock/)
  assert.match(src, /query \.\.= teamQuery\(\)/)
  // Only reads the lock: never creates, claims or clears it.
  assert.doesNotMatch(src, /Instance\.new\("ObjectValue"\)/)
  assert.doesNotMatch(src, /lock\.Value\s*=/)
})

interface Env {
  root: string
  // Moves Forge's clock (the echo window) forward.
  skew: { ms: number }
  service: SyncService
  base: string
  settings: Map<string, unknown>
  close: () => Promise<void>
}

async function env(opts: { ignoreUnknown?: boolean } = {}): Promise<Env> {
  const root = mkdtempSync(join(tmpdir(), 'forge-team-'))
  dirs.push(root)
  put(root, 'default.project.json', JSON.stringify({ name: NAME, servePlaceIds: [PLACE], tree: { $className: 'DataModel', ReplicatedStorage: { Shared: { $path: 'src/shared', ...(opts.ignoreUnknown ? { $ignoreUnknownInstances: true } : {}) } } } }))
  put(root, 'src/shared/Same.luau', 'return "v1"\n')
  const settings = new Map<string, unknown>()
  const skew = { ms: 0 }
  const service = new SyncService({
    root,
    now: () => Date.now() + skew.ms,
    engine: new SyncEngine({ root }),
    mapping: { loadPlaces, placeFor },
    // 'forge' (Rojo) engine: the default.
    settings: { get: <T>(k: string, fb: T) => (settings.has(k) ? settings.get(k) : fb) as T },
    git: async () => ({ code: 1, stdout: '', stderr: '' }),
    pluginsDir: () => null,
    emit: () => undefined
  })
  const bridge = new StudioBridge({ port: 0, holdMs: 50 })
  bridge.setSyncHandler(service.handler)
  await service.start()
  await bridge.start()
  return {
    root,
    skew,
    service,
    settings,
    base: `http://127.0.0.1:${bridge.port}/forge-bridge`,
    close: async () => {
      service.close()
      await bridge.stop()
    }
  }
}

const json = async <T>(r: Promise<Response>) => (await (await r).json()) as T
const post = (url: string, body: unknown) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

// One Studio check: config + a one-chunk snapshot of the place as Studio has it.
async function check(e: Env, probe: string, nodes: unknown[]): Promise<string> {
  const cfg = await json<{ enabled: boolean; sessionToken: string }>(fetch(`${e.base}/sync/config?placeId=${PLACE}&place=${NAME}&probe=${probe}&mode=edit`))
  assert.equal(cfg.enabled, true)
  const reply = await json<{ ok: boolean }>(post(`${e.base}/sync/snapshot`, { mode: 'edit', session: cfg.sessionToken, place: { placeId: PLACE, name: NAME }, seq: 0, final: true, nodes }))
  assert.deepEqual(reply, { ok: true })
  return cfg.sessionToken
}

const poll = (e: Env, session: string, probe: string, team: string, v = PLUGIN_VERSION) => json<{ idle?: boolean; resync?: boolean; pushPending?: boolean }>(fetch(`${e.base}/poll?v=${v}&place=${NAME}&placeId=${PLACE}&sync=${session}&probe=${probe}${team}`))
const pull = (e: Env, session: string) => json<{ batch?: { batchId: string; ops: { kind: string; file?: string; source?: string }[] } }>(fetch(`${e.base}/sync/push?session=${session}`))
// The push engine's disk scan, at once (fs.watch timing varies between machines).
const rescan = (e: Env) => (e.service as unknown as { syncDirectPush(pk: string): Promise<void> }).syncDirectPush(String(PLACE))
const scriptSource = (b: { ops: { kind: string; source?: string }[] } | undefined) => b?.ops.find((o) => o.kind === 'upsert-script')?.source
const ack = (e: Env, session: string, batchId: string, applied: string[]) => json<{ ok: boolean }>(post(`${e.base}/sync/push-ack`, { session, batchId, applied }))
const changes = (e: Env, session: string, list: unknown[]) => json<{ ok: boolean }>(post(`${e.base}/sync/changes`, { mode: 'edit', session, place: { placeId: PLACE, name: NAME }, changes: list }))

const ROOT_NODE = { id: 'r1', path: ['ReplicatedStorage', 'Shared'], className: 'Folder' }
const SAME_NODE = { id: 'r2', path: ['ReplicatedStorage', 'Shared', 'Same'], className: 'ModuleScript', source: 'return "v1"\n' }
const HOLDER = '&tc=1&tm=Jarlespa02,DaniDuveeet&rl=Jarlespa02'

test('Team sync: someone else holds the Rojo lock -> disk edits reach Studio through the bridge; own Rojo takes it back', async () => {
  const e = await env()
  try {
    const probe = 'probe-team-0001'
    let session = await check(e, probe, [ROOT_NODE, SAME_NODE])
    // Rojo mode, nobody else syncing: Forge pushes nothing (Rojo's job).
    put(e.root, 'src/shared/Mine.luau', 'return "mine"\n')
    assert.deepEqual(await poll(e, session, probe, '&tc=1&tm=Jarlespa02'), { idle: true })
    assert.deepEqual(await pull(e, session), {})
    let place = (await e.service.status()).places.find((p) => p.projectFile === 'default.project.json')!
    assert.deepEqual(place.team, { others: ['Jarlespa02'], teamSync: false })

    // Jarlespa02's Rojo holds the lock: Team sync on. The check was taken for Rojo, so Studio checks again.
    const answer = await poll(e, session, probe, HOLDER)
    assert.equal(answer.resync, true)
    session = await check(e, probe, [ROOT_NODE, SAME_NODE])
    const got = await pull(e, session)
    assert.ok(got.batch, 'a push batch for the disk-only file')
    const op = got.batch!.ops.find((o) => o.kind === 'upsert-script')
    assert.equal(op?.file, 'src/shared/Mine.luau')
    assert.equal(op?.source, 'return "mine"\n')
    assert.deepEqual(await ack(e, session, got.batch!.batchId, ['src/shared/Mine.luau']), { ok: true })
    place = (await e.service.status()).places.find((p) => p.projectFile === 'default.project.json')!
    assert.equal(place.team?.teamSync, true)
    assert.equal(place.team?.rojoHolder, 'Jarlespa02')
    assert.deepEqual(place.team?.others, ['Jarlespa02', 'DaniDuveeet'])
    assert.equal(place.pushStats?.pushed, 1)
    // No drift line ("Rojo not connected") while Team sync carries the disk edits.
    assert.equal(place.drift, undefined)

    // A teammate's Studio edit still lands on disk.
    assert.deepEqual(await changes(e, session, [{ kind: 'source', node: { ...SAME_NODE, source: 'return "from Jarlespa02"\n' } }]), { ok: true })
    assert.equal(read(e.root, 'src/shared/Same.luau'), 'return "from Jarlespa02"\n')
    // ...and is not echoed back to Studio.
    assert.deepEqual(await pull(e, session), {})

    // The other person stops (lock free): this person's Rojo is still not connected, so Team sync stays.
    await poll(e, session, probe, '&tc=1&tm=Jarlespa02')
    place = (await e.service.status()).places.find((p) => p.projectFile === 'default.project.json')!
    assert.equal(place.team?.teamSync, true)

    // This person's own Rojo connects (holds the lock): Rojo carries disk edits again, Forge stops pushing.
    await poll(e, session, probe, '&tc=1&tm=Jarlespa02&rm=1')
    put(e.root, 'src/shared/Later.luau', 'return "later"\n')
    await rescan(e)
    assert.deepEqual(await pull(e, session), {})
    place = (await e.service.status()).places.find((p) => p.projectFile === 'default.project.json')!
    assert.equal(place.team?.teamSync, false)
    assert.equal(place.team?.rojoMine, true)
  } finally {
    await e.close()
  }
})

test('Team sync: an older copy echoed back by the other person\'s Rojo is not written; the newer disk copy is pushed again', async () => {
  const e = await env()
  try {
    const probe = 'probe-team-0002'
    let session = await check(e, probe, [ROOT_NODE, SAME_NODE])
    assert.equal((await poll(e, session, probe, HOLDER)).resync, true)
    session = await check(e, probe, [ROOT_NODE, SAME_NODE])
    assert.deepEqual(await pull(e, session), {})

    // Save v2, pushed and applied in Studio.
    put(e.root, 'src/shared/Same.luau', 'return "v2"\n')
    await rescan(e)
    let got = await pull(e, session)
    assert.equal(scriptSource(got.batch), 'return "v2"\n')
    await ack(e, session, got.batch!.batchId, ['src/shared/Same.luau'])
    // Save v3 right away, pushed and applied too.
    put(e.root, 'src/shared/Same.luau', 'return "v3"\n')
    await rescan(e)
    got = await pull(e, session)
    assert.equal(scriptSource(got.batch), 'return "v3"\n')
    await ack(e, session, got.batch!.batchId, ['src/shared/Same.luau'])

    // The other person's Rojo now writes v2 (their Forge had just put it on their disk) back into Studio.
    assert.deepEqual(await changes(e, session, [{ kind: 'source', node: { ...SAME_NODE, source: 'return "v2"\n' } }]), { ok: true })
    assert.equal(read(e.root, 'src/shared/Same.luau'), 'return "v3"\n', 'the stale echo never reaches disk')
    assert.deepEqual(e.service.conflicts(), [], 'healed without a conflict to click')
    got = await pull(e, session)
    assert.equal(scriptSource(got.batch), 'return "v3"\n', 'v3 is sent to Studio again')
  } finally {
    await e.close()
  }
})

test('Team sync off in Settings, or an older plugin: nothing is pushed, and the row says why', async () => {
  const e = await env()
  try {
    e.settings.set(SYNC_TEAM_SETTING, false)
    const probe = 'probe-team-0003'
    const session = await check(e, probe, [ROOT_NODE, SAME_NODE])
    put(e.root, 'src/shared/Mine.luau', 'return "mine"\n')
    assert.deepEqual(await poll(e, session, probe, HOLDER), { idle: true })
    await rescan(e)
    assert.deepEqual(await pull(e, session), {})
    let place = (await e.service.status()).places.find((p) => p.projectFile === 'default.project.json')!
    assert.equal(place.team?.teamSync, false)
    assert.equal(place.team?.teamSyncOff, true)

    // Setting on, but Studio still runs plugin v17 (not restarted): its team parameters are not trusted.
    e.settings.set(SYNC_TEAM_SETTING, true)
    assert.deepEqual(await poll(e, session, probe, HOLDER, TEAM_SYNC_PLUGIN_VERSION - 1), { idle: true })
    assert.deepEqual(await pull(e, session), {})

    // Forge Direct Sync already pushes everything: Team sync does not apply.
    place = (await e.service.status()).places.find((p) => p.projectFile === 'default.project.json')!
    assert.notEqual(place.team?.teamSync, true)
  } finally {
    await e.close()
  }
})

// Team sync on for the place (someone else's Rojo holds the lock) and Studio re-checked: the session.
async function teamOn(e: Env, probe: string, nodes: unknown[]): Promise<string> {
  const first = await check(e, probe, nodes)
  assert.equal((await poll(e, first, probe, HOLDER)).resync, true)
  return check(e, probe, nodes)
}

test('Team sync never deletes a teammate\'s Studio-only instance under an $ignoreUnknownInstances root', async () => {
  const e = await env({ ignoreUnknown: true })
  try {
    const probe = 'probe-team-0004'
    const part = { id: 'p1', path: ['ReplicatedStorage', 'Shared', 'BobsPart'], className: 'Part', properties: {} }
    const session = await teamOn(e, probe, [ROOT_NODE, SAME_NODE, part])
    await rescan(e)
    const got = await pull(e, session)
    assert.ok(!got.batch?.ops.some((o) => o.kind === 'delete'), `no delete: ${JSON.stringify(got.batch?.ops)}`)
  } finally {
    await e.close()
  }
})

test('Team sync: a file deleted on disk after it synced is deleted in Studio', async () => {
  const e = await env()
  try {
    const probe = 'probe-team-0005'
    const session = await teamOn(e, probe, [ROOT_NODE, SAME_NODE])
    rmSync(join(e.root, 'src/shared/Same.luau'))
    await rescan(e)
    const got = await pull(e, session)
    assert.ok(got.batch?.ops.some((o) => o.kind === 'delete' && o.file === 'src/shared/Same.luau'), JSON.stringify(got.batch?.ops))
  } finally {
    await e.close()
  }
})

test('Team sync: engine off and back on (or the setting) never pushes from an old picture of Studio', async () => {
  const e = await env()
  try {
    const probe = 'probe-team-0006'
    let session = await teamOn(e, probe, [ROOT_NODE, SAME_NODE])
    for (const [key, off, on] of [['sync.engine', 'off', 'forge'], [SYNC_TEAM_SETTING, false, true]] as const) {
      e.settings.set(key, off)
      await e.service.onSettingsChanged()
      // While off, a teammate changes Same in Studio and this person edits it on disk.
      put(e.root, 'src/shared/Same.luau', `return "mine while ${String(off)}"\n`)
      e.settings.set(key, on)
      await e.service.onSettingsChanged()
      await poll(e, session, probe, HOLDER)
      await rescan(e)
      assert.deepEqual(await pull(e, session), {}, 'nothing pushed before Studio checks again')
      // Studio's fresh check sees the teammate's edit: held, never overwritten.
      session = await check(e, probe, [ROOT_NODE, { ...SAME_NODE, source: `return "teammate while ${String(off)}"\n` }])
      await poll(e, session, probe, HOLDER)
      await rescan(e)
      const got = await pull(e, session)
      assert.ok(!scriptSource(got.batch), `the teammate's edit is not overwritten: ${JSON.stringify(got.batch?.ops)}`)
      assert.ok(e.service.conflicts().some((c) => c.file === 'src/shared/Same.luau'))
      await e.service.resolve(String(PLACE), 'src/shared/Same.luau', 'studio')
    }
  } finally {
    await e.close()
  }
})

test('Team sync: polls from a playtest copy or another window do not switch it', async () => {
  const e = await env()
  try {
    const probe = 'probe-team-0007'
    const session = await teamOn(e, probe, [ROOT_NODE, SAME_NODE])
    // A Run-mode copy (own run id, no session, no Team Create players).
    await poll(e, '', 'probe-team-play1', '')
    await poll(e, '', 'probe-team-play1', '&tc=1&tm=AcidgorgonQ')
    put(e.root, 'src/shared/Mine.luau', 'return "mine"\n')
    await rescan(e)
    const got = await pull(e, session)
    assert.equal(got.batch?.ops.find((o) => o.kind === 'upsert-script')?.file, 'src/shared/Mine.luau')
    const place = (await e.service.status()).places.find((p) => p.projectFile === 'default.project.json')!
    assert.equal(place.team?.teamSync, true)
    assert.deepEqual(place.team?.others, ['Jarlespa02', 'DaniDuveeet'])
  } finally {
    await e.close()
  }
})

test('Team sync: an older copy brought back later (a revert, not an echo) stays a conflict', async () => {
  const e = await env()
  try {
    const probe = 'probe-team-0008'
    const session = await teamOn(e, probe, [ROOT_NODE, SAME_NODE])
    put(e.root, 'src/shared/Same.luau', 'return "v2"\n')
    await rescan(e)
    const got = await pull(e, session)
    await ack(e, session, got.batch!.batchId, ['src/shared/Same.luau'])
    e.skew.ms = 5 * 60_000
    // Minutes later Studio has v1 again (someone reverted it on purpose).
    await poll(e, session, probe, HOLDER)
    assert.deepEqual(await changes(e, session, [{ kind: 'source', node: { ...SAME_NODE, source: 'return "v1"\n' } }]), { ok: true })
    assert.equal(read(e.root, 'src/shared/Same.luau'), 'return "v2"\n')
    assert.ok(e.service.conflicts().some((c) => c.file === 'src/shared/Same.luau'), 'held for the user, not healed')
  } finally {
    await e.close()
  }
})
