// Forge Sync in the Source control view: per place, whether Studio has been checked before Rojo
// serves (gate), conflicts with a 3-way compare (opens the conflict tab), first-run bulk choice,
// "Commit teammate edits", recent Studio -> disk activity and the legacy plugin banner.
// Unlinked Studio places with the same name read "Place1 #1 / #2" with what is in each (plugin v11)
// and an Identify button; with several place files, Link asks which one (inline picker), or links in
// one click when Forge can tell which place file it is (UnlinkedPlace.suggest).
// Drift: a place whose Studio is open but behind disk ("Match is 5 files behind disk": not linked, no
// sync session with its window, or its rojo not serving / not connected) is a callout at the top with
// the fix (Link, Check now, Start Rojo).
import { useEffect, useState } from 'react'
import type { GateState, PlaceDrift, PlaceInfo, PlaceSyncStatus, PlaceTeam, SyncAction, SyncEntry, SyncRef, SyncStatus, UnlinkedPlace } from '@shared/types'
import { isForgeSyncEngine } from '@shared/sync/types'
import { collisionLabels } from '@shared/sync/labels'
import { useStorePick, useActions } from '../store'
import { Icon } from '../components/Icons'
import { ago, errorText } from '../lib/format'
import { basename } from '../lib/roblox'
import './forgesync.css'

export function useForgeSync(): [SyncStatus | null, (s: SyncStatus) => void] {
  const [status, setStatus] = useState<SyncStatus | null>(null)
  useEffect(() => {
    let live = true
    void window.harness.syncStatus().then((s) => live && setStatus(s)).catch(() => undefined)
    const off = window.harness.on('sync:status', (s) => setStatus(s))
    return () => {
      live = false
      off()
    }
  }, [])
  return [status, setStatus]
}

const GATE: Record<GateState, { cls: string; label: string; hint: string }> = {
  idle: { cls: '', label: 'no check', hint: 'Rojo serves without a Studio check (the check is off in Settings > Sync, or you chose to serve without it).' },
  waiting: { cls: 'info', label: 'waiting', hint: "Rojo waits for Studio's first sync check of this place, so it cannot delete scripts that exist only in Studio." },
  checking: { cls: 'info', label: 'checking', hint: 'Reading Studio first. Rojo waits so it cannot overwrite teammate edits.' },
  clear: { cls: 'ok', label: 'clear', hint: 'Studio and disk agree. Rojo serves.' },
  blocked: { cls: 'warn', label: 'held', hint: 'Conflicts or Studio-only scripts held. Rojo waits until you pick a side or pull them to disk (or serve anyway).' }
}

const ACTION: Partial<Record<SyncAction, { letter: string; cls: string; label: string }>> = {
  pulled: { letter: 'P', cls: 'ok', label: 'pulled from Studio' },
  pushed: { letter: '↑', cls: 'ok', label: 'pushed to Studio' },
  merged: { letter: 'M', cls: 'ok', label: 'merged (both changed)' },
  created: { letter: 'A', cls: 'ok', label: 'new in Studio' },
  renamed: { letter: 'R', cls: 'info', label: 'renamed in Studio' },
  trashed: { letter: 'D', cls: 'err', label: 'deleted in Studio (moved to .forge/sync/trash)' },
  conflict: { letter: '!', cls: 'warn', label: 'conflict held' },
  'disk-ahead': { letter: '↑', cls: '', label: 'disk ahead: Rojo will push it' },
  unmapped: { letter: 'S', cls: '', label: 'stays in Studio' }
}

const COUNT_ORDER: SyncAction[] = ['same', 'pulled', 'pushed', 'merged', 'created', 'renamed', 'trashed', 'disk-ahead', 'conflict']

// What kind of reference each property is, for the one-line summary.
const REF_KIND: Record<string, string> = { Value: 'ObjectValue', Part0: 'welds', Part1: 'welds', Attachment0: 'attachments', Attachment1: 'attachments', PrimaryPart: 'PrimaryPart' }

export function refsSummary(refs: SyncRef[], total: number): string {
  const kinds = [...new Set(refs.map((r) => REF_KIND[r.property] ?? r.property))]
  const shown = kinds.slice(0, 2).join(', ') + (kinds.length > 2 || total > refs.length ? '…' : '')
  return `${total} reference${total === 1 ? " isn't" : "s aren't"} synced (${shown}); they stay in Studio only`
}

function countsText(p: PlaceSyncStatus): string {
  const parts = COUNT_ORDER.filter((a) => p.counts[a]).map((a) => `${p.counts[a]} ${a === 'disk-ahead' ? 'disk ahead' : a}`)
  return parts.join(' · ') || (p.connected ? 'waiting for the snapshot' : 'open the place in Studio')
}

export function ForgeSyncSection({ status, setStatus }: { status: SyncStatus | null; setStatus: (s: SyncStatus) => void }) {
  const actions = useActions()
  const state = useStorePick('activePlace', 'appSettings', 'places', 'project', 'services', 'studioConflicts')
  const [busy, setBusy] = useState<string | null>(null)
  const [showPending, setShowPending] = useState(false)
  const [showRefs, setShowRefs] = useState(false)
  const [showOnly, setShowOnly] = useState<string | null>(null)
  // The open "link to which place file" picker: the unlinked place, where it opened, the chosen file.
  const [picking, setPicking] = useState<{ id: string; at: 'callout' | 'row'; file: string } | null>(null)

  if (!status || !isForgeSyncEngine(status.engine)) return null
  const directMode = status.engine === 'forge-direct'
  const conflicts = state.studioConflicts.filter((c) => c.placeKey)
  const fileName = (file: string) => state.places.find((x) => x.file === file)?.name || file.replace(/\.project\.json$/, '')
  const placeName = (p: PlaceSyncStatus) => p.gameName || p.place?.name || fileName(p.projectFile)
  // Linked rows whose Studio names collide ("Place1" twice) also name their place file, then #n.
  const rawNames = status.places.map(placeName)
  const rowLabels = collisionLabels(rawNames.map((n, i) => (rawNames.indexOf(n) !== rawNames.lastIndexOf(n) && n !== fileName(status.places[i].projectFile) ? `${n} → ${fileName(status.places[i].projectFile)}` : n)))
  const rowLabel = (p: PlaceSyncStatus) => rowLabels[status.places.indexOf(p)] ?? placeName(p)
  const unlinkedName = (u: UnlinkedPlace) => u.label || u.name
  // Which kind of Studio window it is, so same-looking ones can be told apart: "place 806…" (published),
  // "local file" (opened from a .rbxl/.rbxlx) or "unpublished".
  const unlinkedWhere = (u: UnlinkedPlace) => (u.placeId > 0 ? `place ${u.placeId}` : u.localFile ? 'local file' : 'unpublished')
  // Studio's own name when the shown one is the published name ("Linkfall", Studio says "Place2").
  const studioAlias = (u: UnlinkedPlace) => (u.gameName && u.gameName !== u.name ? `\nIn Studio: ${u.name}` : '')

  const act = async (key: string, run: () => Promise<SyncStatus | void>, ok?: string) => {
    setBusy(key)
    try {
      const next = await run()
      if (next) setStatus(next)
      if (ok) actions.toast({ text: ok, kind: 'ok', ms: 2500 })
      await actions.refreshSync()
    } catch (e) {
      actions.toast({ text: 'Forge Sync', detail: errorText(e), kind: 'err' })
    } finally {
      setBusy(null)
    }
  }

  const commit = () =>
    act('commit', async () => {
      const r = await window.harness.syncCommitStudioEdits()
      if (r.error) throw new Error(r.error)
      actions.toast({ text: `Committed ${r.committed.length} teammate edit${r.committed.length === 1 ? '' : 's'}`, detail: r.message, kind: 'ok' })
      return window.harness.syncStatus()
    })

  const pending = status.pendingStudioEdits
  // A Studio place is open that Forge cannot check (not linked, or an old plugin): rojo serve waits.
  const blockedWait = status.places.find((p) => p.gate === 'waiting' && (p.waitReason === 'unlinked' || p.waitReason === 'plugin'))
  const linkTarget = state.activePlace || 'default.project.json'
  const targetName = (file: string) => state.places.find((x) => x.file === file)?.name || state.project?.name || file.replace(/\.project\.json$/, '')
  const linkTargetName = targetName(linkTarget)
  // Several place files: Link opens the picker (active place preselected) instead of linking at once.
  const multi = state.places.length > 1
  const link = (u: UnlinkedPlace, file: string, ok: string) => {
    setPicking(null)
    void act(`link:${u.id}`, () => window.harness.syncLinkPlace(u.id, file), ok)
  }
  const startLink = (u: UnlinkedPlace, at: 'callout' | 'row', ok: (file: string) => string) => {
    if (!multi) return link(u, linkTarget, ok(linkTarget))
    setPicking(picking?.id === u.id && picking.at === at ? null : { id: u.id, at, file: linkTarget })
  }
  const identify = (u: UnlinkedPlace) =>
    act(`identify:${u.id}`, async () => {
      const r = await window.harness.syncIdentifyPlace(u.id)
      actions.toast({ text: `Look at your Studio windows`, detail: `The one showing "${r.label}" (within about 5 s) is this place.`, kind: 'ok', ms: 6000 })
    })
  const picker = (u: UnlinkedPlace, at: 'callout' | 'row', ok: (file: string) => string) =>
    picking?.id === u.id && picking.at === at ? (
      <LinkPicker
        places={state.places}
        active={linkTarget}
        file={picking.file}
        name={unlinkedName(u)}
        busy={!!busy}
        onPick={(file) => setPicking({ ...picking, file })}
        onLink={() => link(u, picking.file, ok(picking.file))}
        onCancel={() => setPicking(null)}
      />
    ) : null
  // "Start Rojo" for a place file: a non-active place needs "Serve all places" (its own servePort).
  const startRojo = (file: string) =>
    act(`rojo:${file}`, async () => {
      if (file !== state.activePlace && !state.appSettings?.serveAllPlaces) await actions.setAppSettings({ serveAllPlaces: true })
      const rojo = state.services.find((x) => x.id === 'rojo')
      if (!rojo || rojo.state === 'stopped' || rojo.state === 'crashed' || rojo.state === 'missing') await window.harness.startService('rojo')
      return window.harness.syncStatus()
    }, `Rojo serves ${targetName(file)}. Connect Rojo in its Studio window.`)
  const recheck = (file: string) => act(`recheck:${file}`, () => window.harness.syncRecheckPlace(file), `Asked Studio to check ${targetName(file)} again`)
  const reconnected = (file: string) => act(`reconnected:${file}`, () => window.harness.syncRojoReconnected(file))
  const holdAgain = (file: string) => act(`hold:${file}`, () => window.harness.syncStopServingAnyway(file), `${targetName(file)}: rojo serve follows the Studio sync check again`)
  // Each place's own rojo serve (supervisor), for its crash / port error line.
  const rojoPlaces = state.services.find((x) => x.id === 'rojo')?.places ?? []
  // Every drifted place (linked rows and unlinked windows), for the callouts at the top.
  const drifts: { key: string; drift: PlaceDrift; projectFile?: string; unlinked?: UnlinkedPlace }[] = [
    ...status.places.filter((p) => p.drift).map((p) => ({ key: `p:${p.placeKey}:${p.projectFile}`, drift: p.drift!, projectFile: p.projectFile })),
    ...(status.unlinked ?? []).filter((u) => u.drift).map((u) => ({ key: `u:${u.id}`, drift: u.drift!, unlinked: u }))
  ]
  // Unlinked windows that can be linked, shown prominently (not only when rojo waits for them).
  const linkable = (status.unlinked ?? []).filter((u) => u.canLink && !u.drift)
  const linkOne = (u: UnlinkedPlace, at: 'callout' | 'row', ok: (file: string) => string) => (u.suggest ? link(u, u.suggest, ok(u.suggest)) : startLink(u, at, ok))
  const serveUnchecked = (file?: string) =>
    act(`nocheck:${file ?? '*'}`, () => window.harness.syncServeWithoutCheck(file), 'Rojo serves without a Studio check. Check its dialog in Studio before you accept: it may offer to delete Studio-only scripts.')

  return (
    <section className="vsec fs">
      <div className="vsec-head">
        Studio sync
        <span className="count">{status.places.filter((p) => p.connected).length}/{status.places.length}</span>
        <span className="grow" />
        <button className="link-btn" onClick={() => actions.openPage('settings')} title="Settings > Sync">settings</button>
      </div>
      {!directMode && multi && state.appSettings && !state.appSettings.serveAllPlaces && (
        <div className="fs-sub note fs-hint">
          <button className="link-btn" title="Rojo serves every *.project.json, each on its own servePort (same switch as the place pill in the title bar)" onClick={() => void actions.setAppSettings({ serveAllPlaces: true })}>
            Serve all places
          </button>{' '}
          so each place's rojo serve runs on its own port.
        </div>
      )}

      {drifts.map(({ key, drift, projectFile, unlinked }) => (
        <div key={key} className="callout warn fs-callout fs-drift" role="alert" title={`${drift.text}\n\n${drift.files.join('\n')}${drift.behind > drift.files.length ? `\n… and ${drift.behind - drift.files.length} more` : ''}`}>
          <div>
            <b>{drift.text.split(': ')[0]}</b>
            {drift.text.includes(': ') ? `: ${drift.text.split(': ').slice(1).join(': ')}.` : '.'}
          </div>
          {drift.files.length > 0 && <div className="fs-sub note ellipsis mono" style={{ padding: 0 }}>{drift.files.slice(0, 3).join(', ')}{drift.behind > 3 ? ', …' : ''}</div>}
          <div className="row">
            {drift.fix === 'link' && unlinked && (
              <button className="mini-btn hot" disabled={!!busy} title={`Link this Studio place to ${targetName(drift.linkTo ?? linkTarget)} (${drift.linkTo ?? linkTarget}). Its first sync waits until you pick a side.`} onClick={() => link(unlinked, drift.linkTo ?? linkTarget, `Linked ${unlinkedName(unlinked)} to ${targetName(drift.linkTo ?? linkTarget)}. Forge checks it before Rojo serves.`)}>
                Link to {targetName(drift.linkTo ?? linkTarget)}
              </button>
            )}
            {drift.fix === 'recheck' && projectFile && (
              <button className="mini-btn hot" disabled={!!busy} title="Ask that Studio window for a fresh sync check (Forge Bridge v12): Forge reads Studio first, then Rojo serves" onClick={() => void recheck(projectFile)}>
                Check now
              </button>
            )}
            {drift.fix === 'reconnected' && projectFile && (
              <button className="mini-btn" disabled={!!busy} title="Rojo is connected in that Studio window again: hide this notice" onClick={() => void reconnected(projectFile)}>
                Connected
              </button>
            )}
            {drift.fix === 'start-rojo' && projectFile && (
              <button className="mini-btn hot" disabled={!!busy} title={projectFile !== state.activePlace && !state.appSettings?.serveAllPlaces ? `Turns on "Serve all places" so ${projectFile} gets its own rojo serve, then starts Rojo` : 'Starts rojo serve'} onClick={() => void startRojo(projectFile)}>
                Start Rojo for {targetName(projectFile)}
              </button>
            )}
          </div>
        </div>
      ))}
      {linkable.length > 0 && !blockedWait && (
        <div className="callout warn fs-callout fs-not-linked" role="status">
          <div>
            Not linked: Studio has {linkable.map((u) => `"${unlinkedName(u)}" (${unlinkedWhere(u)})`).join(', ')} open, but {linkable.length === 1 ? "it isn't" : "they aren't"} linked to this project, so nothing from {linkable.length === 1 ? 'it' : 'them'} syncs and Rojo is not checked against {linkable.length === 1 ? 'it' : 'them'}.
          </div>
          <div className="row">
            {linkable.map((u) => {
              const ok = (file: string) => `Linked ${unlinkedName(u)} to ${targetName(file)}. Its first sync waits for your choice.`
              return (
                <button key={u.id} className="mini-btn hot" disabled={!!busy} title={u.suggest ? `Sync this Studio place with ${targetName(u.suggest)} (${u.suggest})${studioAlias(u)}${u.fingerprint ? `\n${u.fingerprint}` : ''}` : `Pick the place file this Studio place syncs with${studioAlias(u)}${u.fingerprint ? `\n${u.fingerprint}` : ''}`} onClick={() => linkOne(u, 'callout', ok)}>
                  Link "{unlinkedName(u)}" <span className="fs-where">({unlinkedWhere(u)})</span>{u.suggest ? ` to ${targetName(u.suggest)}` : multi ? '…' : ''}
                </button>
              )
            })}
          </div>
          {linkable.map((u) => picker(u, 'callout', (file) => `Linked ${unlinkedName(u)} to ${targetName(file)}. Its first sync waits for your choice.`))}
        </div>
      )}
      {status.legacyPluginInstalled && (
        <div className="callout warn fs-callout">
          <div>
            The old Studio sync plugin is still installed{status.legacyPlugins?.length ? ` (${status.legacyPlugins.join(', ')})` : ''}. It would sync the same scripts a second time.
          </div>
          <button className="mini-btn" disabled={busy === 'legacy'} onClick={() => void act('legacy', () => window.harness.syncDisableLegacyPlugin(), 'Old plugin disabled. Restart Studio to unload it.')}>
            {busy === 'legacy' ? 'Disabling…' : 'Disable it'}
          </button>
        </div>
      )}
      {blockedWait && (
        <div className="callout warn fs-callout fs-wait" role="alert">
          <div>{blockedWait.gateDetail}.</div>
          <div className="row">
            {blockedWait.waitReason === 'unlinked' &&
              status.unlinked?.filter((u) => u.canLink).map((u) => (
                <button
                  key={u.id}
                  className="mini-btn hot"
                  disabled={!!busy}
                  title={multi ? `Pick the place file this Studio place syncs with: Forge checks it first, then Rojo serves.${studioAlias(u)}${u.fingerprint ? `\n${u.fingerprint}` : ''}` : `Sync this Studio place with ${linkTargetName} (${linkTarget}): Forge checks it first, then Rojo serves.${studioAlias(u)}${u.fingerprint ? `\n${u.fingerprint}` : ''}`}
                  onClick={() => startLink(u, 'callout', (file) => `Linked ${unlinkedName(u)} to ${targetName(file)}. Forge checks it before Rojo serves.`)}
                >
                  Link "{unlinkedName(u)}" <span className="fs-where">({unlinkedWhere(u)})</span>{multi ? '…' : ' and check'}
                </button>
              ))}
            <button className="mini-btn" disabled={!!busy} title="Rojo serves now without a Studio check: its connect dialog may offer to delete scripts that exist only in Studio" onClick={() => void serveUnchecked()}>
              Serve without Studio check
            </button>
          </div>
          {status.unlinked?.map((u) => picker(u, 'callout', (file) => `Linked ${unlinkedName(u)} to ${targetName(file)}. Forge checks it before Rojo serves.`))}
        </div>
      )}
      {status.notice && !blockedWait && (
        <div className={`callout ${status.notice.level === 'warn' ? 'warn' : 'info'} fs-callout`} role="status">
          <div>{status.notice.text}</div>
          {status.notice.action === 'install-plugin' && (
            <button
              className="mini-btn hot"
              style={{ alignSelf: 'flex-start' }}
              disabled={busy === 'plugin'}
              onClick={() =>
                void act('plugin', async () => {
                  await window.harness.studioInstallPlugin()
                  actions.toast({ text: 'Forge Bridge plugin installed', detail: 'Restart Roblox Studio to load it.', kind: 'ok' })
                  return window.harness.syncStatus()
                })
              }
            >
              {busy === 'plugin' ? 'Installing…' : 'Install plugin'}
            </button>
          )}
        </div>
      )}
      {status.warning && <div className="callout warn fs-callout">{status.warning}</div>}
      {!!status.unsyncedRefs?.length && (
        <div className="fs-refs">
          <div className="lrow" onClick={() => setShowRefs(!showRefs)} title="Instance references (ObjectValue.Value, Weld/Motor6D Part0/Part1, Beam/Trail/constraint attachments, Model.PrimaryPart) are not written to disk. Rojo leaves them as they are in Studio, but a fresh place built from the repo will not have them.">
            <Icon name="warn" size={13} style={{ color: 'var(--warn)', flex: 'none' }} />
            <span className="grow fs-refs-line">{refsSummary(status.unsyncedRefs, status.unsyncedRefsTotal ?? status.unsyncedRefs.length)}</span>
            <span className="link-btn">{showRefs ? 'hide' : 'list'}</span>
          </div>
          {showRefs && (
            <div className="fs-refs-list">
              {status.unsyncedRefs.map((r, i) => (
                <div key={`${r.path.join('.')}:${r.property}:${i}`} className="lrow static" title={`${r.path.join('.')}.${r.property}`}>
                  <span className="grow ellipsis mono">{r.path.slice(-2).join('.')}</span>
                  <span className="sub mono">{r.property}</span>
                </div>
              ))}
              {(status.unsyncedRefsTotal ?? 0) > status.unsyncedRefs.length && <div className="fs-sub note">and {status.unsyncedRefsTotal! - status.unsyncedRefs.length} more</div>}
            </div>
          )}
        </div>
      )}

      {status.places.map((p) => {
        const g = GATE[p.gate]
        const mine = conflicts.filter((c) => c.placeKey === p.placeKey)
        const firstRun = mine.filter((c) => c.reason === 'first-run')
        return (
          <div key={p.placeKey + p.projectFile} className="fs-place">
            <div className="lrow static" title={`${p.projectFile}${p.place?.placeId ? ` · place ${p.place.placeId}` : ''}${p.gameName && p.place?.name && p.place.name !== p.gameName ? ` · in Studio: ${p.place.name}` : ''}${p.fingerprint ? `\n${p.fingerprint}` : ''}\n${g.hint}`}>
              <span className={`fs-dot${p.connected ? ' on' : ''}`} title={p.connected ? 'Studio connected' : 'Studio not connected'} />
              <span className="grow ellipsis">{rowLabel(p)}</span>
              <span className={`tag ${p.forced ? 'warn' : g.cls}`}>{p.gate === 'blocked' ? (p.conflicts || !p.studioOnly?.holds ? `${p.conflicts} held` : `${p.studioOnly.count} not on disk`) : p.forced ? 'serving anyway' : g.label}</span>
            </div>
            <div className="fs-sub note">
              {countsText(p)}
              {p.lastSnapshot ? ` · checked ${ago(p.lastSnapshot)}` : ''}
              {!directMode && p.rojo === 'stopped' ? ' · rojo not serving it' : ''}
              {(directMode || p.team?.teamSync) && p.pushStats ? ` · pushed ${p.pushStats.pushed}${p.pushStats.pending ? ` (${p.pushStats.pending} queued)` : ''}` : ''}
              {directMode && p.sourcemap ? ` · ${p.sourcemap.path} (${p.sourcemap.nodes})` : ''}
            </div>
            {!directMode && (() => {
              const serve = rojoPlaces.find((x) => x.file === p.projectFile)
              return serve?.error && serve.state !== 'serving' ? <div className="fs-sub note" style={{ color: 'var(--warn)' }} title={serve.error}>rojo {serve.state === 'gave-up' ? 'gave up' : serve.state}: {serve.error}</div> : null
            })()}
            {p.team && <TeamLine team={p.team} />}
            {(directMode || p.team?.teamSync) && p.pushStats?.lastError && (
              <div className="fs-sub note" style={{ color: 'var(--warn)' }} title={p.pushStats.lastError}>
                direct push error: {p.pushStats.lastError}
              </div>
            )}
            {p.drift && <div className="fs-sub note" style={{ color: 'var(--warn)' }} title={p.drift.files.join('\n')}>{p.drift.cause === 'rojo-disconnected' ? 'Rojo disconnected: connect it again in Studio' : `${p.drift.behind} file${p.drift.behind === 1 ? '' : 's'} behind disk`}</div>}
            {p.fingerprint && rowLabel(p) !== placeName(p) && <div className="fs-sub note ellipsis" title={p.fingerprint}>{p.fingerprint}</div>}
            {!directMode && p.gate === 'waiting' && !blockedWait && (
              <div className="fs-sub note fs-waiting" title={p.gateDetail}>
                Rojo waits for Studio's first sync check.{' '}
                <button className="link-btn" disabled={!!busy} title="Rojo serves this place now without a Studio check: its connect dialog may offer to delete scripts that exist only in Studio" onClick={() => void serveUnchecked(p.projectFile)}>
                  serve without check
                </button>
              </div>
            )}
            {p.leftInStudio && (
              <div className="fs-sub note ellipsis" title={`${p.leftInStudio.note}\n\nRojo only manages what a $path maps; Studio-only instances outside it, or under $ignoreUnknownInstances, are place content and are never written to the repo on their own.`}>
                {p.leftInStudio.note}
              </div>
            )}
            {!!p.missingRoots?.length && (
              <div className="fs-sub note" style={{ color: 'var(--warn)' }} title="Nothing under these is synced until they exist in Studio (connect Rojo in Studio to build them).">
                not in Studio yet: {p.missingRoots.join(', ')}
              </div>
            )}

            {p.studioOnly && (
              <div className="callout warn fs-callout fs-studio-only" role="alert">
                <div>
                  {p.studioOnly.count} script{p.studioOnly.count === 1 ? ' exists' : 's exist'} only in Studio, not on disk yet. Rojo would delete {p.studioOnly.count === 1 ? 'it' : 'them'} from Studio when it connects
                  {p.studioOnly.holds && p.gate === 'blocked' ? ', so rojo serve is held.' : '.'}
                  {p.studioOnly.pullable < p.studioOnly.count ? ` ${p.studioOnly.count - p.studioOnly.pullable} cannot be written as they are (see the list).` : ''}
                </div>
                <div className="row">
                  {p.studioOnly.pullable > 0 && (
                    <button
                      className="mini-btn hot"
                      disabled={!!busy}
                      title="Write the Studio copies to disk (they become new files to commit)"
                      onClick={() => void act(`pull:${p.placeKey}`, () => window.harness.syncPullStudioOnly(p.placeKey), `Pulled ${p.studioOnly!.pullable} Studio-only script${p.studioOnly!.pullable === 1 ? '' : 's'} to disk`)}
                    >
                      Pull to disk ({p.studioOnly.pullable})
                    </button>
                  )}
                  <button className="link-btn" onClick={() => setShowOnly(showOnly === p.placeKey ? null : p.placeKey)}>{showOnly === p.placeKey ? 'hide' : 'list'}</button>
                </div>
                {showOnly === p.placeKey && (
                  <div className="fs-refs-list">
                    {p.studioOnly.items.map((i) => (
                      <div key={i.instancePath.join('.')} className="lrow" onClick={() => actions.revealInstance(i.instancePath)} title={`${i.instancePath.join('.')}\n${i.file ? `${i.file}\n` : ''}${i.reason}`}>
                        <span className="grow ellipsis mono">{i.instancePath.slice(-2).join('.')}</span>
                        <span className="sub">{i.canPull ? 'pull' : 'rename in Studio'}</span>
                      </div>
                    ))}
                    {p.studioOnly.count > p.studioOnly.items.length && <div className="fs-sub note">and {p.studioOnly.count - p.studioOnly.items.length} more</div>}
                  </div>
                )}
              </div>
            )}

            {firstRun.length > 0 && (
              <div className="callout info fs-callout">
                <div>
                  First sync for {placeName(p)}: {firstRun.length} file{firstRun.length === 1 ? '' : 's'} differ and there is no shared version yet. Which side is right?
                </div>
                <div className="row">
                  <button className="mini-btn hot" disabled={!!busy} onClick={() => void act(`all:${p.placeKey}`, () => window.harness.syncResolveAll(p.placeKey, 'studio', 'first-run'), 'Studio versions written to disk')}>Studio wins</button>
                  <button className="mini-btn" disabled={!!busy} title="Keep the disk versions (Rojo pushes them). Scripts only Studio has are not deleted: they stay listed (and rojo held) until you pull them to disk or serve anyway." onClick={() => void act(`all:${p.placeKey}`, () => window.harness.syncResolveAll(p.placeKey, 'disk', 'first-run'), 'Kept the disk versions')}>Disk wins</button>
                </div>
              </div>
            )}

            {mine.map((c) => (
              <div key={c.path} className="lrow fs-conflict" onClick={() => actions.openConflict(c.path)} title={`Compare (3-way)\n${c.path}\n${c.instancePath?.join('.') ?? ''}\n${c.note ? c.note : c.reason === 'duplicate' ? 'Studio has several instances with this name' : c.reason === 'first-run' ? 'first sync, no shared version yet' : c.reason === 'deleted-vs-edited' ? 'deleted on one side, edited on the other' : 'changed in Studio and on disk'}`}>
                <Icon name="diff" size={14} style={{ color: 'var(--warn)' }} />
                <span className="grow ellipsis">{basename(c.path)}{c.reason === 'duplicate' ? ' · same-name copies in Studio' : ''}</span>
                <button className="mini-btn" disabled={!!busy} title="Write the Studio version to disk" onClick={(e) => (e.stopPropagation(), void act(`c:${c.path}`, () => window.harness.syncResolve(c.placeKey!, c.path, 'studio')))}>Studio</button>
                <button className="mini-btn" disabled={!!busy} title="Keep the disk version (Rojo pushes it to Studio)" onClick={(e) => (e.stopPropagation(), void act(`c:${c.path}`, () => window.harness.syncResolve(c.placeKey!, c.path, 'disk')))}>Disk</button>
              </div>
            ))}

            {p.gate === 'blocked' && !p.forced && (
              <div className="row fs-actions">
                <button className="mini-btn" disabled={!!busy} title="Rojo serves now and keeps serving through re-checks until you hold it again; Studio edits in the held files may be overwritten, and Rojo may offer to delete Studio-only scripts" onClick={() => void act(`serve:${p.placeKey}`, () => window.harness.syncServeAnyway(p.placeKey))}>Serve anyway</button>
              </div>
            )}
            {p.forced && (
              <div className="row fs-actions">
                <span className="note grow">Serving anyway: rojo serves whatever the sync check finds.</span>
                <button className="mini-btn" disabled={!!busy} title="Rojo serve follows the Studio sync check again (it stops now if the place has conflicts or no check)" onClick={() => void holdAgain(p.projectFile)}>Hold again</button>
              </div>
            )}
          </div>
        )
      })}

      {status.unlinked?.map((u) => {
        const ok = (file: string) => `Linked ${unlinkedName(u)} to ${targetName(file)}. Its first sync waits for your choice.`
        return (
          <div key={u.id} className="fs-place fs-unlinked">
            <div className="lrow static" title={`${u.why}.${studioAlias(u)}${u.fingerprint ? `\n${u.fingerprint}` : ''}\n\nForge Sync only syncs Studio places linked to this project: a published place listed in servePlaceIds (or tools/studio-sync.json placeIds), or one you link here. Other places (VFX scratch places, other games) can stay open for Studio checks; nothing from them is written or trashed. While no linked place has been checked, rojo serve waits.`}>
              <span className="fs-dot" />
              <span className="grow ellipsis">Not linked: {unlinkedName(u)} <span className="fs-where">({unlinkedWhere(u)})</span></span>
              <button
                className="mini-btn"
                disabled={!!busy || !u.canLink}
                title={!u.canLink ? u.why : multi ? 'Pick the place file this Studio place syncs with. Its first sync waits until you pick a side.' : `Sync this Studio place with ${linkTargetName} (${linkTarget}). Its first sync waits until you pick a side.`}
                onClick={() => startLink(u, 'row', ok)}
              >
                Link{multi ? '…' : ''}
              </button>
            </div>
            {(u.fingerprint || u.canIdentify) && (
              <div className="fs-sub note fs-fp">
                <span className="grow ellipsis" title={u.fingerprint}>{u.fingerprint}</span>
                {u.canIdentify && (
                  <button className="link-btn" disabled={!!busy} title="Show this place's name in its Studio window for a few seconds (and print it to Output), so you can tell which window it is" onClick={() => void identify(u)}>
                    Identify
                  </button>
                )}
              </div>
            )}
            {picker(u, 'row', ok)}
            <div className="fs-sub note">Not synced: nothing from this place is written to disk. Rojo serve waits until a linked place is checked.{u.canLink ? (multi ? ' Link it to one of the place files to sync it.' : ` Link it to sync it with ${linkTargetName}.`) : ` ${u.why}.`}</div>
          </div>
        )
      })}

      <div className="fs-commit">
        <button className={`btn${pending.length ? ' primary' : ''}`} disabled={!pending.length || busy === 'commit'} onClick={() => void commit()} title="Commits only the files Forge wrote from Studio">
          <Icon name="check" size={12} /> {busy === 'commit' ? 'Committing…' : `Commit teammate edits (${pending.length})`}
        </button>
        {pending.length > 0 && (
          <button className="link-btn" onClick={() => setShowPending(!showPending)}>{showPending ? 'hide' : 'files'}</button>
        )}
      </div>
      {showPending && pending.map((f) => (
        <div key={f} className="lrow" style={{ paddingLeft: 22 }} onClick={() => void actions.openFile(f)} title={f}>
          <span className="grow ellipsis">{f}</span>
        </div>
      ))}

      {status.recent.length > 0 && (
        <>
          <div className="lrow static fs-recent-head">Recent from Studio</div>
          {status.recent.slice(0, 12).map((e, i) => (
            <RecentRow key={`${e.file}:${e.at}:${i}`} entry={e} onOpen={() => (e.action === 'conflict' ? actions.openConflict(e.file) : e.action === 'unmapped' ? actions.revealInstance(e.instancePath) : e.action !== 'trashed' && void actions.openFile(e.file))} />
          ))}
        </>
      )}
    </section>
  )
}

// Inline "which place file" choice for Link (no dialogs): every *.project.json with its name, file and
// rojo servePort, the active place preselected.
function LinkPicker(props: { places: PlaceInfo[]; active: string; file: string; name: string; busy: boolean; onPick: (file: string) => void; onLink: () => void; onCancel: () => void }) {
  const chosen = props.places.find((p) => p.file === props.file)
  return (
    <div className="fs-picker" role="radiogroup" aria-label={`Place file for ${props.name}`}>
      <div className="fs-picker-head">Link "{props.name}" to:</div>
      {props.places.map((p) => (
        <label key={p.file} className={`fs-pick${p.file === props.file ? ' on' : ''}`} title={`${p.file} · rojo serve on port ${p.servePort}`}>
          <input type="radio" name={`fs-pick-${props.name}`} checked={p.file === props.file} onChange={() => props.onPick(p.file)} />
          <span className="ellipsis">{p.name}</span>
          <span className="grow ellipsis faint mono">{p.file}</span>
          <span className="faint mono">:{p.servePort}</span>
          {p.file === props.active && <span className="tag">active</span>}
        </label>
      ))}
      <div className="row">
        <button className="mini-btn hot" disabled={props.busy || !chosen} onClick={props.onLink}>
          Link to {chosen?.name ?? props.file}
        </button>
        <button className="link-btn" onClick={props.onCancel}>cancel</button>
      </div>
    </div>
  )
}

function RecentRow({ entry, onOpen }: { entry: SyncEntry; onOpen: () => void }) {
  const a = ACTION[entry.action] ?? { letter: '·', cls: '', label: entry.action }
  return (
    <div className="lrow fs-recent" onClick={onOpen} title={`${a.label}${entry.note ? `: ${entry.note}` : ''}\n${entry.from ? `${entry.from} → ` : ''}${entry.file ? `${entry.file}\n` : ''}${entry.instancePath.join('.')}`}>
      <span className={`mono fs-letter ${a.cls}`}>{a.letter}</span>
      <span className="ellipsis fs-name">{entry.instancePath.at(-1) ?? basename(entry.file)}</span>
      <span className="grow ellipsis faint fs-parent">{entry.instancePath.slice(-3, -1).join('.')}</span>
      <span className="sub">{ago(entry.at)}</span>
    </div>
  )
}

// Plugin v18, Team Create only: who else is in the place, who syncs it with Rojo, and Team sync.
function TeamLine({ team }: { team: PlaceTeam }) {
  const others = team.others.length ? `with ${team.others.join(', ')}` : 'nobody else in the place'
  const rojo = team.rojoMine ? 'your Rojo syncs it' : team.rojoHolder ? `${team.rojoHolder} syncs it with Rojo` : 'nobody syncs it with Rojo'
  const title = team.teamSync
    ? `Rojo lets one person per Team Create place sync, so your Rojo cannot connect while ${team.rojoHolder ?? 'someone else'}'s does. Team sync: Forge sends your disk edits to Studio itself, through the Forge Bridge plugin, and writes everyone else's Studio edits to your disk. It stops when your own Rojo connects.`
    : team.teamSyncOff
      ? `Rojo lets one person per Team Create place sync, so your Rojo cannot connect while ${team.rojoHolder}'s does. Turn on Team sync (Settings > Sync) and Forge sends your disk edits to Studio itself.`
      : 'Studio edits from everyone in the place reach your disk through Forge Sync.'
  return (
    <div className="fs-sub note" title={title} style={team.teamSyncOff ? { color: 'var(--warn)' } : undefined}>
      Team Create {others} · {rojo}
      {team.teamSync ? ' · Team sync on: your disk edits go to Studio through Forge' : team.teamSyncOff ? ' · your Rojo is refused: turn on Team sync in Settings > Sync' : ''}
    </div>
  )
}
