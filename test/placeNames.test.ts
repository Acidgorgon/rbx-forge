// Published place names in Studio sync: Studio reports game.Name "Place2" for a place published as
// "Linkfall" (2026-12-06), so the Link prompt showed "Place2 #1 / #2". Forge looks the experience name
// up by GameId on games.roblox.com and shows it with the PlaceId, or "local file" / "unpublished".

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { SyncEngine } from '../src/main/services/sync/engine.ts'
import { loadPlaces, placeFor } from '../src/main/services/sync/mapping.ts'
import { displayPlaceName, isLocalFileName, PLACE_NAME_RETRY_MS, PlaceNames } from '../src/main/services/sync/placeNames.ts'
import { SyncService } from '../src/main/services/sync/service.ts'
import type { FetchLike } from '../src/main/services/release/types.ts'

const dirs: string[] = []
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const GAMES: Record<number, { rootPlaceId: number; name: string }> = {
  10781658706: { rootPlaceId: 80610456051823, name: 'Linkfall' },
  10773930166: { rootPlaceId: 79156410860737, name: 'BuildPlace' }
}

function fakeFetch(calls: string[], fail = { on: false }): FetchLike {
  return async (url) => {
    calls.push(url)
    if (fail.on) return { status: 503, ok: false, headers: { get: () => null }, text: async () => '' }
    const ids = new URL(url).searchParams.get('universeIds')!.split(',').map(Number)
    const data = ids.filter((id) => GAMES[id]).map((id) => ({ id, ...GAMES[id], description: '' }))
    return { status: 200, ok: true, headers: { get: () => null }, text: async () => JSON.stringify({ data }) }
  }
}

test('displayPlaceName / isLocalFileName', () => {
  const linkfall = { name: 'Linkfall', rootPlaceId: 80610456051823 }
  assert.equal(displayPlaceName('Place2', 80610456051823, linkfall), 'Linkfall')
  assert.equal(displayPlaceName('Place2', 80610456051823, undefined), 'Place2')
  assert.equal(displayPlaceName('Lobby', 123, linkfall), 'Linkfall / Lobby', 'a sub-place keeps its own name')
  assert.equal(displayPlaceName('Linkfall', 123, linkfall), 'Linkfall')
  assert.equal(displayPlaceName('Place1', 0, linkfall), 'Place1', 'unpublished: never a published name')
  assert.equal(isLocalFileName('Place_16146832113.rbxlx', 0), true)
  assert.equal(isLocalFileName('Arena.RBXL', 0), true)
  assert.equal(isLocalFileName('Place2', 0), false)
  assert.equal(isLocalFileName('odd.rbxlx', 99), false, 'a published place is not a local file')
})

test('PlaceNames: one batched request, cached, failures retried after a while', async () => {
  const calls: string[] = []
  const fail = { on: true }
  let t = 1_000
  let resolved = 0
  const names = new PlaceNames({ fetch: fakeFetch(calls, fail), now: () => t, onResolved: () => resolved++ })
  assert.equal(names.lookup(10781658706), undefined)
  assert.equal(names.lookup(10773930166), undefined)
  await names.settle()
  assert.equal(calls.length, 1)
  assert.equal(resolved, 0)
  // Failed: not asked again right away.
  assert.equal(names.lookup(10781658706), undefined)
  await names.settle()
  assert.equal(calls.length, 1)
  fail.on = false
  t += PLACE_NAME_RETRY_MS
  names.lookup(10781658706)
  names.lookup(10773930166)
  names.lookup(0)
  names.lookup(-4)
  await names.settle()
  assert.equal(calls.length, 2)
  assert.match(calls[1], /universeIds=10781658706,10773930166$/)
  assert.equal(resolved, 1)
  assert.deepEqual(names.lookup(10781658706), { name: 'Linkfall', rootPlaceId: 80610456051823 })
  assert.equal(names.lookup(10773930166)?.name, 'BuildPlace')
  await names.settle()
  assert.equal(calls.length, 2, 'cached')
})

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'forge-placenames-'))
  dirs.push(root)
  const put = (rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), text)
  }
  put('default.project.json', JSON.stringify({ name: 'Hub', tree: { $className: 'DataModel', ServerScriptService: { Server: { $path: 'src/server' } } } }))
  put('linkfall.project.json', JSON.stringify({ name: 'Linkfall', servePort: 34880, tree: { $className: 'DataModel', ServerScriptService: { Server: { $path: 'lf/server' } } } }))
  put('src/server/Main.server.luau', 'print("hub")\n')
  put('lf/server/Main.server.luau', 'print("linkfall")\n')
  put('.gitignore', '.forge/sync/\n')
  return root
}

test('Studio sync: published "Place2" windows show their experience names, PlaceIds and local files apart', async () => {
  const root = project()
  const calls: string[] = []
  let refreshed = 0
  let service: SyncService | null = null
  const names = new PlaceNames({ fetch: fakeFetch(calls), onResolved: () => { refreshed++; service?.refresh() } })
  service = new SyncService({
    root,
    engine: new SyncEngine({ root }),
    mapping: { loadPlaces, placeFor },
    settings: { get: <T>(_k: string, fb: T) => fb },
    git: async () => ({ code: 1, stdout: '', stderr: '' }),
    pluginsDir: () => null,
    emit: () => undefined,
    onGate: () => undefined,
    placeNames: names
  })
  await service.start()
  try {
    const LINKFALL = { placeId: 80610456051823, gameId: 10781658706, place: 'Place2', probe: 'probe-linkfall-01', fp: { workspace: ['Town'], workspaceCount: 1, scripts: 3 } }
    const BUILD = { placeId: 79156410860737, gameId: 10773930166, place: 'Place2', probe: 'probe-build-00002' }
    const FILE = { placeId: 0, place: 'Place_16146832113.rbxlx', probe: 'probe-file-000003' }
    await service.handler.config(LINKFALL)
    await service.handler.config(BUILD)
    await service.handler.config(FILE)
    // Before the names arrive: Studio's names, numbered as before.
    let status = await service.status()
    assert.deepEqual(status.unlinked!.map((u) => u.label), ['Place2 #1', 'Place2 #2', 'Place_16146832113.rbxlx'])
    await names.settle()
    assert.equal(refreshed, 1)
    assert.equal(calls.length, 1, 'one request for both games')
    status = await service.status()
    assert.deepEqual(
      status.unlinked!.map((u) => [u.label, u.name, u.placeId, u.gameName, !!u.localFile]),
      [
        ['Linkfall', 'Place2', 80610456051823, 'Linkfall', false],
        ['BuildPlace', 'Place2', 79156410860737, 'BuildPlace', false],
        ['Place_16146832113.rbxlx', 'Place_16146832113.rbxlx', 0, undefined, true]
      ]
    )
    // The one-click Link matches the place file named like the experience.
    assert.equal(status.unlinked![0].suggest, 'linkfall.project.json')
    // The rojo wait line names them by their published names.
    assert.match(status.places.find((p) => p.waitReason === 'unlinked')?.gateDetail ?? '', /"Linkfall", "BuildPlace" and 1 more/)
    // Identify shows the published name in that window.
    assert.deepEqual(service.identifyPlace('place:80610456051823'), { label: 'Linkfall' })

    // Linked: the row carries the published name too.
    await service.linkPlace('place:80610456051823', 'linkfall.project.json')
    status = await service.status()
    assert.deepEqual(status.unlinked!.map((u) => u.label), ['BuildPlace', 'Place_16146832113.rbxlx'])
    const links = JSON.parse((await import('node:fs')).readFileSync(join(root, '.forge', 'sync', 'links.json'), 'utf8'))
    assert.equal(JSON.stringify(links).includes('"Linkfall"'), true, 'links.json keeps the published name')
  } finally {
    service.close()
  }
})
