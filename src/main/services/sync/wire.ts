// createSync: Forge Sync wiring for main/index.ts. One SyncService per open project, the bridge
// SyncHandler (stable across projects), IPC handlers (SyncApi), the gate hookup to the supervisor and
// the git-pull guard. The engine and place mapping are passed in (engine worker's modules) so this
// file builds before they land. No electron imports.

import { cleanTarget } from '../../../shared/studio/target.ts'
import type { StudioConflict } from '../../../shared/types.ts'
import type { SyncStatus, GateState, RojoServeState, WaitReason } from '../../../shared/sync/types.ts'
import { isForgeSyncEngine, SYNC_ENGINE_SETTING, SYNC_GATE_SETTING, SYNC_TEAM_SETTING } from '../../../shared/sync/types.ts'
import type { ForgeSyncSettings, SyncCommitResult } from '../../../shared/sync/api.ts'
import type { ServiceState } from '../../../shared/types.ts'
import { findTool, run, toolEnv } from '../tools.ts'
import { deleteInStudio, deleteManyInStudio, deleteUnavailable, type DeleteBridge } from '../studio/deleteInstance.ts'
import { engineSetting, SyncService, type LiveStudioNode, type StudioWindow, type SyncEngineLike, type SyncHandler, type SyncMapping } from './service.ts'
import { PlaceNames, type PlaceNameLookup } from './placeNames.ts'

export interface SyncWireDeps {
  settings: { get<T>(key: string, fallback: T): T; set(key: string, value: unknown): void }
  emit: (event: 'sync:status' | 'sync:entry' | 'studio:conflicts', payload: unknown) => void
  log?: (text: string, stream?: 'info' | 'stderr') => void
  supervisor: {
    setGate(file: string, gate: GateState, detail?: string, reason?: WaitReason): void
    applyGates(): void
    setSyncSummary(state: ServiceState, detail: string): void
    stopRojo?(): Promise<void> | void
  }
  pluginsDir: () => string | null
  // Look up published place names on games.roblox.com (the app; tests leave it off: no network).
  placeNames?: boolean | PlaceNameLookup
  studio?: () => { placeId?: number; place?: string; pluginVersion?: number; connected: boolean } | null
  // Every Studio window polling the bridge right now (and its plugin version, v12: its sync session).
  studios?: () => StudioWindow[]
  // rojo serve for a place file right now (supervisor.rojoState), and its "reconnect Rojo" notice.
  rojo?: (projectFile: string) => RojoServeState
  rojoReconnect?: (projectFile: string) => { port: number; at: number } | null
  rojoConnected?: (projectFile: string) => void
  plugin?: () => Promise<{ installed: boolean; version?: number } | null>
  // The engine worker's SyncEngine and mapping.ts (loadPlaces / placeFor). Absent: Forge Sync stays
  // off for the plugin and every place serves normally.
  engine?: (root: string) => SyncEngineLike
  mapping?: SyncMapping
  git?: (root: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>
  // The open project's active place file (Game tab "Save to repo" acts on that place).
  activePlace?: () => string | null
  // The live Studio tree changed shape (throttled): the Game tab re-reads liveTree().
  onStudioTree?: () => void
  // The Forge Bridge (Game tab "Delete in Studio" queues a delete job for the plugin, and wakes polls for Direct Push).
  bridge?: () => (DeleteBridge & { wakeForPush?: (match: (info: StudioWindow) => boolean) => boolean }) | null
  // SyncServiceDeps.statusDelayMs: the app coalesces status pushes (STATUS_DELAY_MS); tests leave it 0.
  statusDelayMs?: number
}

export interface GitLike {
  syncNow(): Promise<{ error?: string }>
  refresh(fetch?: boolean): Promise<unknown>
}

export interface SyncWiring {
  service(): SyncService | null
  // For bridge.setSyncHandler: answers for whichever project is open.
  handler: SyncHandler
  handlers: Record<string, (...args: any[]) => unknown>
  onProjectOpen(root: string): Promise<void>
  onProjectClose(): void
  onPlacesChanged(): void
  // Forge Sync conflicts as the Studio-conflict shape the editor tabs use; null when the setting
  // is not 'forge' (the project's studio-sync.py conflicts apply then).
  studioConflicts(): StudioConflict[] | null
  resolveStudioConflict(path: string, take: 'studio' | 'repo', placeKey?: string): Promise<void>
  // Wraps GitSync so every Forge-initiated pull / branch switch (syncNow, and pull: Source control's
  // Pull button) checks for uncommitted Studio edits. autoCommit false: warn instead of committing.
  guardGit<G extends GitLike>(git: G, autoCommit: () => boolean | Promise<boolean>): G
  // Game tab: the live Studio tree of a place file, or null (no Studio session / Forge Sync off).
  liveTree(projectFile: string): { nodes: LiveStudioNode[]; truncated: boolean } | null
}

function defaultGit(root: string, args: string[]) {
  const git = findTool('git') || 'git'
  return run(git, args, root, { ...toolEnv(), GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' })
}

export function syncSummary(status: SyncStatus): { state: ServiceState; detail: string } {
  if (!isForgeSyncEngine(status.engine)) return { state: 'stopped', detail: status.engine === 'off' ? 'off' : 'project script' }
  const label = status.engine === 'forge-direct' ? 'Forge Direct Sync' : 'Forge Sync'
  const live = status.places.filter((p) => p.connected)
  const blocked = status.places.filter((p) => p.gate === 'blocked')
  const checking = status.places.filter((p) => p.gate === 'checking')
  if (checking.length) return { state: 'starting', detail: `${label}: checking ${checking.map((p) => p.projectFile.replace(/\.project\.json$/, '')).join(', ')}` }
  if (blocked.length) {
    const n = blocked.reduce((sum, p) => sum + p.conflicts, 0)
    const only = blocked.reduce((sum, p) => sum + (p.studioOnly?.holds ? p.studioOnly.count : 0), 0)
    const parts = [...(n || !only ? [`${n} conflict${n === 1 ? '' : 's'} held`] : []), ...(only ? [`${only} Studio-only script${only === 1 ? '' : 's'} not on disk`] : [])]
    return { state: 'running', detail: `${label}: ${parts.join(', ')}` }
  }
  // An open Studio place is behind disk (not linked, not syncing, its rojo not serving or not connected).
  const drift = [...status.places.map((p) => p.drift), ...(status.unlinked ?? []).map((u) => u.drift)].filter((d) => !!d)
  if (drift.length) return { state: 'starting', detail: `${label}: ${drift[0]!.text}${drift.length > 1 ? ` (+${drift.length - 1} more)` : ''}` }
  // Studio edits are not reaching disk (no plugin, place refused, mapped folders missing ...): not green.
  if (status.notice?.level === 'warn') return { state: 'starting', detail: status.notice.text }
  const waiting = status.places.filter((p) => p.gate === 'waiting')
  if (waiting.length) {
    const waitDetail =
      status.engine === 'forge-direct'
        ? `${label}: waiting for Studio's first sync check`
        : `${label}: rojo serve waits for Studio's first sync check`
    return { state: 'starting', detail: `${waitDetail} (${waiting.map((p) => p.projectFile.replace(/\.project\.json$/, '')).join(', ')})` }
  }
  return { state: 'running', detail: live.length ? `${label}: ${live.length} Studio session${live.length === 1 ? '' : 's'}` : `${label}: waiting for Studio` }
}

// An instance path from the renderer: 1-64 non-empty names.
function cleanPath(v: unknown): string[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > 64 || !v.every((n) => typeof n === 'string' && n.length > 0 && n.length <= 256)) throw new Error('Invalid instance path')
  return v as string[]
}

export function createSync(deps: SyncWireDeps): SyncWiring {
  let current: SyncService | null = null
  // One cache for the app run (it survives project switches); a new name pushes a fresh status.
  const placeNames: PlaceNameLookup | undefined =
    deps.placeNames === true ? new PlaceNames({ onResolved: () => current?.refresh(), log: (line) => deps.log?.(line, 'stderr') }) : deps.placeNames || undefined
  const git = deps.git ?? defaultGit
  const offAnswer = { ok: false as const, error: 'No project open in Forge' }

  // The last sync:status / studio:conflicts payloads sent: an unchanged one is not sent again (the
  // plugin's polls refresh the status every second or so, mostly with nothing new).
  let lastStatus: string | null = null
  let lastConflicts: string | null = null
  const emit = (event: 'sync:status' | 'sync:entry', payload: unknown) => {
    if (event !== 'sync:status') {
      deps.emit(event, payload)
      return
    }
    const status = payload as SyncStatus
    const statusJson = JSON.stringify(status)
    if (statusJson !== lastStatus) {
      lastStatus = statusJson
      deps.emit(event, payload)
      const summary = syncSummary(status)
      deps.supervisor.setSyncSummary(summary.state, summary.detail)
    }
    if (isForgeSyncEngine(status.engine)) {
      const conflicts = wiring.studioConflicts() ?? []
      const conflictsJson = JSON.stringify(conflicts)
      if (conflictsJson === lastConflicts) return
      lastConflicts = conflictsJson
      deps.emit('studio:conflicts', conflicts)
    } else {
      // studio-sync.py's watcher reports conflicts now: send Forge Sync's again when it is back.
      lastConflicts = null
    }
  }

  const need = (): SyncService => {
    if (!current) throw new Error('No project open')
    return current
  }

  const settings = (): ForgeSyncSettings => engineSetting(deps.settings)

  const handler: SyncHandler = {
    config: async (q) => (current ? current.handler.config(q) : { enabled: false, sessionToken: '', roots: [], skip: [], reason: 'No project open in Forge' }),
    snapshot: async (body) => (current ? current.handler.snapshot(body) : offAnswer),
    changes: async (body) => (current ? current.handler.changes(body) : offAnswer),
    outline: async (body) => (current?.handler.outline ? current.handler.outline(body) : offAnswer),
    pollHint: (info) => current?.handler.pollHint?.(info) ?? null,
    pullPush: async (session) => (current?.handler.pullPush ? current.handler.pullPush(session) : {}),
    pushAck: async (ack) => (current?.handler.pushAck ? current.handler.pushAck(ack) : offAnswer)
  }

  const deleteDeps = () => {
    const bridge = deps.bridge?.()
    if (!bridge) throw new Error('The Forge Bridge is not running')
    return {
      bridge,
      refusal: (path: string[]) => (current ? current.deleteRefusal(deps.activePlace?.() ?? 'default.project.json', path) : 'No project open'),
      place: async () => {
        if (!current) return null
        const file = deps.activePlace?.() ?? 'default.project.json'
        const hit = (await current.status()).places.find((p) => p.connected && p.projectFile === file && p.place)
        return hit?.place ? cleanTarget({ placeId: hit.place.placeId, place: hit.place.name }) : null
      }
    }
  }

  const emptyStatus = (): SyncStatus => ({ engine: settings().engine, places: [], recent: [], pendingStudioEdits: [] })

  const handlers: Record<string, (...args: any[]) => unknown> = {
    syncStatus: async () => (current ? current.status() : emptyStatus()),
    syncResolve: (placeKey: string, file: string, take: 'studio' | 'disk' | 'merged', text?: string) => need().resolve(String(placeKey), String(file), take, text),
    syncResolveAll: (placeKey: string, take: 'studio' | 'disk', reason?: string) =>
      need().resolveAll(String(placeKey), take, reason === 'first-run' || reason === 'both-changed' || reason === 'deleted-vs-edited' ? reason : undefined),
    syncServeAnyway: (placeKey: string) => need().serveAnyway(String(placeKey)),
    syncStopServingAnyway: (projectFile: string) => need().stopServingAnyway(String(projectFile)),
    syncRojoReconnected: (projectFile: string) => need().rojoReconnected(String(projectFile)),
    syncServeWithoutCheck: (projectFile?: string) => need().serveWithoutCheck(typeof projectFile === 'string' && projectFile ? projectFile : undefined),
    syncPullStudioOnly: (placeKey: string) => need().pullStudioOnly(String(placeKey)),
    syncLinkPlace: (id: string, projectFile?: string) => need().linkPlace(String(id), typeof projectFile === 'string' && projectFile ? projectFile : undefined),
    syncIdentifyPlace: async (id: string) => need().identifyPlace(String(id)),
    syncRecheckPlace: (projectFile: string) => need().recheckPlace(String(projectFile)),
    syncCommitStudioEdits: (message?: string): Promise<SyncCommitResult> => need().commitStudioEdits(message),
    syncDisableLegacyPlugin: () => need().disableLegacyPlugin(),
    syncSaveTarget: async (instancePath: unknown) => (current ? current.saveTarget(deps.activePlace?.() ?? 'default.project.json', cleanPath(instancePath)) : { reason: 'No project open' }),
    syncSaveToRepo: (instancePath: unknown) => need().saveToRepo(deps.activePlace?.() ?? 'default.project.json', cleanPath(instancePath)),
    // Game tab "Delete in Studio" (plugin v7) for a Studio-only instance of the active place.
    syncDeleteCheck: async (instancePath: unknown): Promise<{ ok: true } | { reason: string }> => {
      const why = await deleteUnavailable(deleteDeps(), cleanPath(instancePath)).catch((e) => (e as Error).message)
      return why ? { reason: why } : { ok: true }
    },
    syncDeleteInStudio: async (instancePath: unknown, className?: unknown) => {
      const path = cleanPath(instancePath)
      await deleteInStudio(deleteDeps(), path, typeof className === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(className) ? className : undefined)
      deps.log?.(`sync: deleted ${path.join('.')} in Studio (Ctrl+Z in Studio restores it)`)
    },
    // Explorer multi-select: several Studio-only instances, one job after another behind one confirm.
    syncDeleteManyInStudio: async (items: unknown) => {
      const list = (Array.isArray(items) ? items : [])
        .filter((it): it is { instancePath: unknown; className?: unknown } => !!it && typeof it === 'object')
        .map((it) => ({ instancePath: cleanPath(it.instancePath), className: typeof it.className === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(it.className) ? it.className : undefined }))
      const result = await deleteManyInStudio(deleteDeps(), list)
      if (result.deleted.length) deps.log?.(`sync: deleted ${result.deleted.map((p) => p.join('.')).join(', ')} in Studio (Ctrl+Z in Studio restores them)`)
      return result
    },
    forgeSyncSettings: () => settings(),
    setForgeSyncSettings: async (patch: Partial<ForgeSyncSettings>) => {
      if (patch.engine === 'forge-direct' || patch.engine === 'forge' || patch.engine === 'project' || patch.engine === 'off') {
        deps.settings.set(SYNC_ENGINE_SETTING, patch.engine)
      }
      if (typeof patch.gateRojo === 'boolean') deps.settings.set(SYNC_GATE_SETTING, patch.gateRojo)
      if (typeof patch.teamSync === 'boolean') deps.settings.set(SYNC_TEAM_SETTING, patch.teamSync)
      if (patch.engine === 'forge-direct') await deps.supervisor.stopRojo?.()
      await current?.onSettingsChanged?.()
      // Gate off / engine changed: release (or re-check) held rojo serves.
      deps.supervisor.applyGates()
      current?.refresh()
      return settings()
    }
  }

  const wiring: SyncWiring = {
    service: () => current,
    handler,
    handlers,
    async onProjectOpen(root) {
      lastStatus = null
      lastConflicts = null
      current?.close()
      current = new SyncService({
        root,
        engine: deps.engine ? deps.engine(root) : null,
        mapping: deps.mapping ?? null,
        settings: deps.settings,
        git: (args) => git(root, args),
        pluginsDir: deps.pluginsDir,
        studio: deps.studio,
        studios: deps.studios,
        rojo: deps.rojo,
        rojoReconnect: deps.rojoReconnect,
        rojoConnected: deps.rojoConnected,
        plugin: deps.plugin,
        ...(placeNames ? { placeNames } : {}),
        onGate: (file, gate, detail, reason) => deps.supervisor.setGate(file, gate, detail, reason),
        emit,
        log: deps.log,
        onStudioTree: deps.onStudioTree,
        statusDelayMs: deps.statusDelayMs,
        wakePush: (match) => {
          deps.bridge?.()?.wakeForPush?.(match)
        }
      })
      await current.start().catch((e) => deps.log?.(`sync: ${(e as Error).message}`, 'stderr'))
    },
    liveTree(projectFile) {
      return current ? current.liveTree(projectFile) : null
    },
    onProjectClose() {
      lastStatus = null
      lastConflicts = null
      current?.close()
      current = null
    },
    onPlacesChanged() {
      void current?.reload()
    },
    studioConflicts() {
      if (!isForgeSyncEngine(settings().engine)) return null
      return (current?.conflicts() ?? []).map((c) => ({
        path: c.file,
        repoSource: c.disk,
        studioSource: c.studio,
        base: c.base,
        placeKey: c.placeKey,
        instancePath: c.instancePath,
        reason: c.reason,
        ...(c.note ? { note: c.note } : {})
      }))
    },
    async resolveStudioConflict(path, take, placeKey) {
      const service = need()
      const all = service.conflicts().filter((c) => c.file === path)
      const hit = all.find((c) => c.placeKey === placeKey) ?? all[0]
      if (!hit) throw new Error(`No held Studio version for ${path}`)
      await service.resolve(hit.placeKey, hit.file, take === 'repo' ? 'disk' : 'studio')
    },
    guardGit(g, autoCommit) {
      return new Proxy(g, {
        get(target, prop, receiver) {
          if (prop !== 'syncNow' && prop !== 'pull') return Reflect.get(target, prop, receiver)
          const op: unknown = Reflect.get(target, prop, receiver)
          if (typeof op !== 'function') return op
          return async () => {
            if (current && isForgeSyncEngine(settings().engine)) {
              const guard = await Promise.resolve(autoCommit()).then((on) => current!.guardGitOp('pull', { autoCommit: on })).catch(() => null)
              if (guard?.committed?.length) deps.log?.(`sync: committed ${guard.committed.length} Studio edit(s) before pulling`)
            }
            return (op as () => Promise<unknown>).call(target)
          }
        }
      })
    }
  }
  return wiring
}
