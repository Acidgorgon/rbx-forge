// The published name of a Studio place, for telling open windows apart in Studio sync. Studio's
// game.Name is not that name: a place made as "Place2" and published as "Linkfall" still reports
// "Place2" (seen 2026-12-06), so every published place can look the same in the Link prompt.
//
//  GET https://games.roblox.com/v1/games?universeIds=1,2,...
//      -> { data: [{ id, rootPlaceId, name, ... }] }
//  No cookie needed, and it answers for private experiences too (checked live 2026-12-06 on a
//  private, never-played universe). The plugin sends the GameId (universe id) with every config
//  request, so no extra round trip is needed. See also analytics/publicStats.ts (same endpoint).
//
// Lookups are cached for the app run, batched (one request for every id asked within a tick) and
// never block: lookup() answers from the cache and starts a fetch for a miss; onResolved fires when
// a name arrives so the caller can push a fresh status.

import type { FetchLike } from '../release/types.ts'

export const GAMES_URL = 'https://games.roblox.com/v1/games'
// A failed lookup (offline, rate limited) is tried again after this long.
export const PLACE_NAME_RETRY_MS = 60_000
const BATCH_MAX = 50

export interface PublishedName {
  // The experience (universe) name, e.g. "Linkfall".
  name: string
  // The experience's start place: a place with another PlaceId is a sub-place of it.
  rootPlaceId?: number
}

export interface PlaceNameLookup {
  // The published name for this GameId when known; undefined while it is being fetched or unknown.
  lookup(gameId: number): PublishedName | undefined
}

export interface PlaceNamesOptions {
  fetch?: FetchLike
  now?: () => number
  onResolved?: () => void
  log?: (line: string) => void
}

export class PlaceNames implements PlaceNameLookup {
  private known = new Map<number, PublishedName>()
  private failedAt = new Map<number, number>()
  private inFlight = new Set<number>()
  private queued = new Set<number>()
  private timer: ReturnType<typeof setTimeout> | null = null

  private readonly opts: PlaceNamesOptions

  constructor(opts: PlaceNamesOptions = {}) {
    this.opts = opts
  }

  lookup(gameId: number): PublishedName | undefined {
    if (!Number.isSafeInteger(gameId) || gameId <= 0) return undefined
    const hit = this.known.get(gameId)
    if (hit) return hit
    if (this.inFlight.has(gameId) || this.queued.has(gameId)) return undefined
    const failed = this.failedAt.get(gameId)
    if (failed !== undefined && this.now() - failed < PLACE_NAME_RETRY_MS) return undefined
    this.queued.add(gameId)
    if (!this.timer) this.timer = setTimeout(() => void this.flush(), 0)
    return undefined
  }

  // Tests: wait for every queued lookup to finish.
  async settle(): Promise<void> {
    while (this.timer || this.inFlight.size) {
      if (this.timer) {
        clearTimeout(this.timer)
        this.timer = null
        await this.flush()
      } else await new Promise((r) => setTimeout(r, 1))
    }
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now()
  }

  private async flush(): Promise<void> {
    this.timer = null
    const ids = [...this.queued].slice(0, BATCH_MAX)
    for (const id of ids) {
      this.queued.delete(id)
      this.inFlight.add(id)
    }
    if (this.queued.size && !this.timer) this.timer = setTimeout(() => void this.flush(), 0)
    if (!ids.length) return
    let found = 0
    try {
      const fetch = this.opts.fetch ?? (globalThis.fetch as unknown as FetchLike)
      const res = await fetch(`${GAMES_URL}?universeIds=${ids.join(',')}`, { method: 'GET', headers: { accept: 'application/json' } })
      if (!res.ok) throw new Error(`games.roblox.com returned ${res.status}`)
      const body = JSON.parse(await res.text()) as { data?: unknown }
      for (const g of Array.isArray(body.data) ? body.data : []) {
        const row = g as Record<string, unknown>
        const id = Number(row.id)
        const name = typeof row.name === 'string' ? row.name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 100) : ''
        if (!ids.includes(id) || !name) continue
        this.known.set(id, { name, ...(typeof row.rootPlaceId === 'number' ? { rootPlaceId: row.rootPlaceId } : {}) })
        this.failedAt.delete(id)
        found++
      }
      for (const id of ids) if (!this.known.has(id)) this.failedAt.set(id, this.now())
    } catch (e) {
      for (const id of ids) this.failedAt.set(id, this.now())
      this.opts.log?.(`sync: could not look up the published name of Studio place${ids.length === 1 ? '' : 's'} (game ${ids.join(', ')}): ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      for (const id of ids) this.inFlight.delete(id)
    }
    if (found) this.opts.onResolved?.()
  }
}

// What Source Control calls a Studio place: its published name when known ("Linkfall", or
// "Linkfall / Lobby" for a sub-place whose own name differs), else Studio's name for it.
export function displayPlaceName(studioName: string, placeId: number, published: PublishedName | undefined): string {
  if (!published || placeId <= 0) return studioName
  const sub = published.rootPlaceId !== undefined && published.rootPlaceId !== placeId
  return sub && studioName && studioName !== published.name ? `${published.name} / ${studioName}` : published.name
}

// A place opened from a .rbxl / .rbxlx file on disk (Studio names it after the file; PlaceId 0).
export function isLocalFileName(studioName: string, placeId: number): boolean {
  return placeId <= 0 && /\.rbxlx?$/i.test(studioName.trim())
}
