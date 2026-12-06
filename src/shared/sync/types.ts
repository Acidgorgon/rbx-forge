// Forge Sync: Studio -> disk sync built into RBX Forge (replaces a project's tools/studio-sync.py).
// Studio goes first: when a Studio session for a place connects, Forge pulls every mapped instance,
// reconciles it three ways (base / disk / Studio) per place, and only then lets Rojo serve that place,
// so Rojo's connect never pushes a stale disk copy over a teammate's Team Create edits.
// Plain data shared by main, preload, renderer and the Forge Bridge plugin protocol. No electron imports.

// ---- Values (non-script instances are written as Rojo .model.json) ----
// Mirrors Rojo's explicit property syntax ({ "Vector3": [x, y, z] }, { "Bool": true } ...), which
// works for every type. Strings/numbers/bools may also appear as plain JSON (implicit values).
export type SyncValue = string | number | boolean | { [rojoType: string]: unknown }

// ---- Studio side (sent by the plugin) ----
export interface StudioNode {
  // Stable for the life of the Studio session (the plugin keeps an Instance -> id table).
  id: string
  // Instance names from the DataModel down, e.g. ['ReplicatedStorage', 'Shared', 'Skills', 'Catalog'].
  path: string[]
  className: string
  // LuaSourceContainer only: committed Source (never an unsaved collaborative draft).
  source?: string
  // LuaSourceContainer whose Source is over the 2 MB sync limit: sent without `source`; leave its file alone.
  oversize?: true
  // Script.RunContext when not Legacy.
  runContext?: 'Server' | 'Client' | 'Plugin'
  // Non-script instances: properties that differ from defaults, plus attributes and tags.
  properties?: Record<string, SyncValue>
  attributes?: Record<string, SyncValue>
  tags?: string[]
}

// An Instance-reference property set inside a mapped root (ObjectValue.Value, Weld.Part0,
// Beam.Attachment0, Model.PrimaryPart ...). Forge Sync does not carry references to disk: the plugin
// only reports where they are, so the UI can say they stay in Studio.
export interface SyncRef {
  path: string[]
  property: string
}

// One instance of the Game-tab outline (plugin version 5): the services/containers the project maps,
// outside the synced $path roots (e.g. ReplicatedStorage.Assets). Names and classes only, plus a
// few asset ids for display. Never written to disk.
export interface StudioOutlineNode {
  path: string[]
  className: string
  props?: Record<string, string>
}

export interface SyncPlace {
  // Roblox PlaceId (0 when unpublished) and GameId.
  placeId: number
  gameId?: number
  name?: string
  // Plugin v8, unpublished places only: the link id stored in the place (ServerStorage attribute
  // ForgeSyncLink) once the user linked it to a project in Forge. Absent: not linked (or older plugin).
  linkId?: string
}

// Plugin v11: a cheap fingerprint of a Studio place, sent with each config request, so places that
// share a name (every unpublished place is "Place1") can be told apart in Source Control.
export interface PlaceFingerprint {
  // Workspace's top-level children (not Camera / Terrain), sorted, up to FINGERPRINT_NAMES of them.
  workspace: string[]
  // How many top-level Workspace children there are in all.
  workspaceCount: number
  // Scripts (LuaSourceContainers) in the place's main services (the plugin stops counting at 100000).
  scripts: number
}

export const FINGERPRINT_NAMES = 6

export type StudioChange =
  | { kind: 'source'; node: StudioNode }
  | { kind: 'added'; node: StudioNode; descendants?: StudioNode[] }
  | { kind: 'removed'; id: string; path: string[] }
  | { kind: 'renamed' | 'moved'; id: string; from: string[]; node: StudioNode }
  | { kind: 'props'; node: StudioNode }

// ---- Disk side ----
export type FileKind = 'script' | 'model' | 'folder' | 'meta' | 'other'

export interface MappedFile {
  // Repo-relative, forward slashes.
  file: string
  kind: FileKind
  // For 'script': the class Rojo builds from the file name.
  className?: string
  // The instance lives inside this .model.json (file) at these names below the model's root.
  modelPath?: string[]
  // Script RunContext that has to be set through an adjacent meta file (file conventions alone
  // cannot express it), and that meta file.
  metaFile?: string
  runContext?: 'Legacy' | 'Server' | 'Client'
}

// ---- Reconcile outcome per file ----
export type SyncAction =
  | 'same' // Studio == disk
  | 'pulled' // Studio changed, disk did not: Studio written to disk
  | 'pushed' // disk changed, Studio did not: pushed directly from Forge to Studio
  | 'merged' // both changed: the merged text the user picked (resolve 'merged'), written to disk
  | 'disk-ahead' // disk changed, Studio did not: Rojo will push it
  | 'created' // new in Studio: file/folder created
  | 'renamed' // renamed/moved in Studio: file moved
  | 'trashed' // deleted in Studio: file moved to .forge/sync/trash
  | 'conflict' // both changed (never merged on its own), or a stale Studio copy: held, gate blocked
  | 'unmapped' // outside every mapped tree (ignored)

export interface SyncEntry {
  file: string
  action: SyncAction
  instancePath: string[]
  // For renamed: the old file.
  from?: string
  at: number
  // Why an instance was refused or left alone (unsafe name, duplicate sibling, oversize ...).
  note?: string
  // Where Forge put a copy of the file before it left the project (trashed: .forge/sync/trash/<stamp>/...;
  // gone from disk and Studio outside Forge: .forge/sync/recovered/<stamp>/...).
  trashPath?: string
}

export interface SyncConflictInfo {
  placeKey: string
  file: string
  instancePath: string[]
  base: string | null
  disk: string
  studio: string
  // 'first-run': no base yet and Studio != disk. 'duplicate': Studio has two or more siblings with
  // this name (one file can hold only one of them): Forge does not pick one, the user does.
  reason: 'both-changed' | 'first-run' | 'deleted-vs-edited' | 'duplicate'
  // Why it is held when the reason alone does not say (a file another place maps too).
  note?: string
  // 'duplicate': how many same-name siblings Studio has at instancePath.
  copies?: number
  // Studio shows a copy this place already moved on from (BaseStore.superseded): an older window, a
  // playtest copy, or another person's Rojo sending back an earlier edit (Team sync heals those itself).
  stale?: boolean
  // Stale, and exactly the copy the file had before Forge's latest push of it (that push is still the
  // base): what another person's Rojo writes back when it echoes the push before.
  echo?: boolean
}

// ---- Gate: whether Rojo may serve a place ----
export type GateState =
  | 'idle' // no Studio session for this place (the engine's view), or Forge Sync is not gating: Rojo serves
  | 'waiting' // no checked Studio session for this place file (Studio not open, the open place is not
  //           linked, or its Forge Bridge plugin is too old): Rojo held until Studio's first sync check
  //           clears, or the user picks "Serve without Studio check"
  | 'checking' // config / snapshot arriving / reconciling: Rojo held
  | 'clear' // reconciled: Rojo serves
  | 'blocked' // conflicts (or Studio-only scripts not on disk) held: Rojo held until resolved or "serve anyway"

// Why a place file is 'waiting': no Studio check yet ('studio'), a Studio place is open that is not
// linked to this project ('unlinked'), or Studio runs a Forge Bridge plugin older than the gate trusts
// ('plugin': restart Studio to load the new one).
export type WaitReason = 'studio' | 'unlinked' | 'plugin'

export interface PlacePushStats {
  pushed: number
  pending: number
  lastPushAt?: number
  lastError?: string
}

export interface SourcemapStats {
  path: string
  updatedAt: number
  nodes: number
}

export interface PlaceSyncStatus {
  placeKey: string // `${placeId}` (published) or `local:<linkId>` (unpublished, linked in Forge)
  projectFile: string // e.g. default.project.json
  place?: SyncPlace
  // The published experience name from Roblox (Studio's own name for the place is often "Place1").
  gameName?: string
  gate: GateState
  // gate 'waiting': why, and the one-line text the UI shows.
  waitReason?: WaitReason
  gateDetail?: string
  // The Forge Bridge plugin version this place's Studio runs (from its bridge poll), when known.
  pluginVersion?: number
  // Plugin v11: what the Studio place looked like when its check started (fingerprintText), one line.
  fingerprint?: string
  connected: boolean
  lastSnapshot?: number
  counts: Partial<Record<SyncAction, number>>
  conflicts: number
  // Studio-only instances Forge leaves in Studio (outside every Rojo $path, or Studio-only children of
  // an $ignoreUnknownInstances root): how many top-level ones, a few examples and why, in one line.
  leftInStudio?: { count: number; examples: string[]; note: string }
  // Mapped roots (instance paths joined with '.') the last Studio snapshot did not have: nothing
  // under them is synced until they exist in Studio (e.g. Rojo has not connected yet).
  missingRoots?: string[]
  // A Studio window for this place polls the Forge Bridge right now (it may not be syncing: see drift).
  studioOpen?: boolean
  // rojo serve for this place file: running, held by the gate, or not running (not the active place and
  // "Serve all places" off, or stopped).
  rojo?: RojoServeState
  // "Serve anyway" is on for this place file: rojo serves whatever the gate says until "Hold again".
  forced?: boolean
  // Disk has changes this place's Studio has not got (see PlaceDrift); absent when it is up to date or
  // nothing can be said (no Studio open, no shared version yet).
  drift?: PlaceDrift
  // Scripts that exist only in Studio (no file on disk) and that Rojo would delete from Studio when
  // it connects. `holds`: rojo serve is held for them (found by a snapshot or a resolve) until they
  // are pulled to disk or the user serves anyway. Items capped at STUDIO_ONLY_MAX; count is not.
  studioOnly?: { count: number; pullable: number; holds: boolean; items: StudioOnlyScript[] }
  // Forge Direct Sync metrics and native sourcemap output (populated when engine is 'forge-direct').
  pushStats?: PlacePushStats
  sourcemap?: SourcemapStats
  // Plugin v18, Team Create only: who else is in this place, who holds Rojo's sync lock, and whether
  // Team sync is sending this person's disk edits to Studio through the Forge Bridge (see StudioTeam).
  team?: PlaceTeam
}

// Plugin v18: what a Team Create window reports with each poll. Rojo's Studio plugin lets one person
// per Team Create place sync (ServerStorage.__Rojo_SessionLock, an ObjectValue naming that Player);
// everyone else's Rojo is refused with "Could not sync because user 'X' is already syncing".
export interface StudioTeam {
  // The other people in the place right now (Roblox user names), at most TEAM_MAX.
  others: string[]
  // Another person holds Rojo's lock: their user name.
  rojoHolder?: string
  // This person's own Rojo holds the lock.
  rojoMine?: boolean
}

export interface PlaceTeam extends StudioTeam {
  // Team sync is on for this place: someone else's Rojo holds the lock, so Forge sends this person's
  // disk edits to Studio itself (Forge Bridge pushes, as Forge Direct Sync does) until their own Rojo
  // holds the lock again.
  teamSync: boolean
  // Team sync would be needed (someone else holds the lock) but the setting is off.
  teamSyncOff?: boolean
}

export const TEAM_MAX = 16
// Roblox user names: letters, digits and underscores, at most 20 (lenient on the low end).
export const ROBLOX_NAME_RE = /^[A-Za-z0-9_]{1,20}$/

export const STUDIO_ONLY_MAX = 50

export type RojoServeState = 'serving' | 'held' | 'stopped'

// Why an open Studio place is behind disk, and the one-click fix:
//   not-linked          the window's place is not linked to this project ('link': SyncStatus.unlinked id)
//   not-syncing         linked, but Forge has no live sync session with that window ('recheck': plugin
//                       v12 restarts its check; older plugins: 'restart-studio')
//   rojo-stopped        rojo serve for the place file is not running ('start-rojo')
//   rojo-held           rojo serve is held by the gate (resolve what it holds)
//   rojo-not-connected  rojo serves, but disk edits are not reaching Studio (connect Rojo in Studio)
//   rojo-disconnected   Forge stopped and restarted rojo serve for the place (a gate hold, a pause, a
//                       crash) under a connected Rojo plugin, which does not reconnect by itself
//                       ('reconnected': the user says it is connected again). `behind` may be 0.
export type DriftCause = 'not-linked' | 'not-syncing' | 'rojo-stopped' | 'rojo-held' | 'rojo-not-connected' | 'rojo-disconnected'

export interface PlaceDrift {
  // Files whose disk copy differs from what this place's Studio last had (its base), or new on disk. A
  // file gone from disk is never behind (see deleted); a stale base (gone from both sides, or a path
  // the place file no longer maps) is not counted at all.
  behind: number
  // Files deleted on disk that this place's live Studio still has (Rojo removes them when it
  // connects): counted apart, not in behind or files.
  deleted?: number
  // The place's display name ("Match").
  place: string
  // A few of them (repo-relative), newest first; at most DRIFT_FILES_MAX.
  files: string[]
  // Newest disk change among them (ms).
  newest?: number
  cause: DriftCause
  // "Match is 5 files behind disk: Rojo is not serving it" (one line, for the status bar and panel).
  text: string
  fix?: 'link' | 'recheck' | 'start-rojo' | 'restart-studio' | 'reconnected'
  // fix 'link': the SyncStatus.unlinked id and the place file to link it to.
  unlinkedId?: string
  linkTo?: string
}

export const DRIFT_FILES_MAX = 10

// A script in Studio under a mapped root with no file on disk, which Rojo would delete from Studio
// when it (re)connects: its topmost Studio-only ancestor is not a direct child of an
// $ignoreUnknownInstances root (Rojo only leaves those alone).
export interface StudioOnlyScript {
  instancePath: string[]
  // The file "Pull to disk" writes; absent when Forge cannot write it (reason says why).
  file?: string
  reason: string
  canPull: boolean
}

// Why Studio edits are NOT reaching disk right now, when they are not (shown in the Sync view and the
// status bar). 'install-plugin': the Forge Bridge plugin is missing; 'restart-studio': Studio runs an
// older plugin than the one installed.
export interface SyncNotice {
  level: 'warn' | 'info'
  text: string
  action?: 'install-plugin' | 'restart-studio'
}

export interface SyncStatus {
  engine: 'forge-direct' | 'forge' | 'project' | 'off'
  places: PlaceSyncStatus[]
  recent: SyncEntry[]
  // Files Forge wrote from Studio that git still shows as modified/untracked (uncommitted teammate edits).
  pendingStudioEdits: string[]
  legacyPluginInstalled?: boolean
  // Added by the integration worker: file names of the legacy plugin(s) found, and a warning shown
  // when a git pull / branch switch ran with uncommitted Studio edits.
  legacyPlugins?: string[]
  warning?: string
  // Added by sync-polish: Instance-reference properties under the mapped roots of connected Studio
  // sessions (not synced; they stay in Studio). Capped at UNSYNCED_REFS_MAX; the total is uncapped.
  unsyncedRefs?: SyncRef[]
  unsyncedRefsTotal?: number
  notice?: SyncNotice
  // Studio places the Forge Bridge plugin reported that are NOT linked to this project: nothing from
  // them is applied, written, trashed or held. The Source Control view lists them collapsed with Link.
  unlinked?: UnlinkedPlace[]
  // One-time: Forge dropped sync state of places that were never linked (shown once as a toast).
  discarded?: { id: string; text: string }
}

// A Studio place talking to Forge that this project does not sync (not in servePlaceIds /
// tools/studio-sync.json placeIds and not linked in Forge).
export interface UnlinkedPlace {
  // Opaque handle for syncLinkPlace (per Studio session for unpublished places).
  id: string
  // Studio's name for the place (game.Name): "Place1"/"Place2" for many places, even published ones,
  // or the file name ("Place_123.rbxlx") for a place opened from a file.
  name: string
  placeId: number
  // Roblox GameId (universe id), 0/absent when unpublished.
  gameId?: number
  // The published experience name from Roblox (e.g. "Linkfall"), once Forge has looked it up.
  gameName?: string
  // Opened from a .rbxl / .rbxlx file on disk (not a cloud place).
  localFile?: boolean
  lastSeen: number
  // false: cannot be linked from here (why says what to do, e.g. restart Studio for plugin v8).
  canLink: boolean
  why: string
  // The name shown (gameName when known, else name), or "Place1 #2" when other unlinked places show the same name (numbered in the order
  // Forge first saw them). Identify shows this label in that Studio window.
  label?: string
  // Plugin v11: what is in the place (fingerprintText), one line.
  fingerprint?: string
  // Plugin v11 (sends a fingerprint): "Identify" makes that Studio window show its label.
  canIdentify?: boolean
  // The place file a one-click Link would use (a place file whose name matches the Studio place, or
  // the only one no Studio window is syncing), when Forge can tell.
  suggest?: string
  // It synced with this project before (a shared version under its PlaceId) and disk moved on since.
  drift?: PlaceDrift
}

export const UNSYNCED_REFS_MAX = 100

// Settings keys.
export const SYNC_ENGINE_SETTING = 'sync.engine' // 'forge' (default) | 'forge-direct' | 'project' | 'off'
// Forge Sync + Rojo is the default while Forge Direct Sync (disk -> Studio without Rojo) matures; Direct
// is opt-in from Settings > Sync.
export const DEFAULT_SYNC_ENGINE = 'forge' as const
export const SYNC_GATE_SETTING = 'sync.gateRojo' // default true
// Team sync (default true): in a Team Create place where someone else's Rojo holds the sync lock, Forge
// sends this person's disk edits to Studio through the Forge Bridge, so two people can sync at once.
export const SYNC_TEAM_SETTING = 'sync.teamSync'

export function isForgeSyncEngine(e: unknown): e is 'forge-direct' | 'forge' {
  return e === 'forge-direct' || e === 'forge'
}
