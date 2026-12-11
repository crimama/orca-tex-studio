import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  compileTexTarget,
  discoverTexProjects,
  getPdfInfo,
  matchTexDocument,
  syncPdfToTex,
  syncTexToPdf
} from './compiler'
import type {
  CompileResult,
  HighlightColor,
  LiveAgentSession,
  NormRect,
  NoteSource,
  PdfMeta,
  SyncEditResult,
  SyncViewResult,
  TexDocNode,
  TexNote,
  TexProject,
  WorkspaceState,
  WorkspaceSummary
} from './protocol'
import { REMOTE_PDF_CHUNK_SIZE, RemoteWorkspaceBridge } from './remote'
import {
  appendSentRecord,
  formatNotesForAi,
  generateNoteId,
  getNotesPaths,
  getTargetStem,
  readNotes,
  renderNotesMarkdown,
  writeNotes,
  writeSavedTarget
} from './texnote'
import { buildTexDocumentTree } from './tree'

const PLUGIN_VERSION = '0.3.1'
const LOCAL_PDF_CHUNK_SIZE = 524_288 // 512 KiB -> ~699 KB base64 JSON, safely under 1 MiB RPC cap
const MAX_PDF_CACHE_BYTES = 48 * 1024 * 1024 // 48 MiB in-memory PDF LRU cache across tab switches

type CachedPdfEntry = {
  hash: string
  size: number
  mtimeMs: number
  pdfPath: string | null
  isShadow: boolean
  bytes: Buffer
  checkedAt: number
}

type PendingPdfAssembly = {
  hash: string
  size: number
  mtimeMs: number
  pdfPath: string | null
  isShadow: boolean
  chunkSize: number
  totalChunks: number
  chunks: Map<number, Buffer>
}

type CachedNotesEntry = {
  notes: TexNote[]
  relMdPath: string
  mdPath: string
  ts: number
}

type CachedDocMatch = {
  workspaceId: string
  projectDir: string
  relFile: string
  target: string
  exact: boolean
  ts: number
}

const pdfBytesCache = new Map<string, CachedPdfEntry>()
const pendingPdfAssembly = new Map<string, PendingPdfAssembly>()
const notesCache = new Map<string, CachedNotesEntry>()
const treeCache = new Map<string, { tree: TexDocNode; ts: number }>()
const docMatchCache = new Map<string, CachedDocMatch>()
const agentsCache = new Map<string, { agents: LiveAgentSession[]; ts: number }>()
let agentsRefreshInFlight: Promise<void> | null = null

function setPdfCache(key: string, entry: CachedPdfEntry): void {
  pdfBytesCache.delete(key)
  pdfBytesCache.set(key, entry)
  let total = 0
  for (const e of pdfBytesCache.values()) total += e.bytes.byteLength
  for (const [k, e] of pdfBytesCache.entries()) {
    if (total <= MAX_PDF_CACHE_BYTES || k === key) break
    total -= e.bytes.byteLength
    pdfBytesCache.delete(k)
  }
}

function hashText(text: string): string {
  return crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex')
}

type ActiveSelection = {
  projectDir: string
  target: string
}

let remoteBridge: RemoteWorkspaceBridge | null = null
let notesBridge: RemoteWorkspaceBridge | null = null
let activeWorkspaceId: string | null = null
let activeWorkspaceName: string | null = null
let activeWorkspacePath: string | null = null
let activeHostId: string | null = null
let activeIsRemote = false
let activeBranch: string | null = null
let manualWorkspaceOverrideId: string | null = null
let allWorkspaces: WorkspaceSummary[] = []
let lastReadContext: { workspaceId?: string; branch?: string; displayName?: string; terminalCount: number } | null = null
let lastRemoteError: string | null = null
let cachedProjects: TexProject[] = []
let refreshInFlight: Promise<void> | null = null
let activeProjectDir: string | null = null
let activeTarget: string | null = null
const latestWorkDirByKey = new Map<string, { workDir: string; isShadow: boolean }>()

let watchedDir: string | null = null
let fsWatchers: fs.FSWatcher[] = []
let watchDebounceTimer: ReturnType<typeof setTimeout> | null = null
let lastSelfWriteTs = 0

function makeKey(projectDir: string, target: string): string {
  return `${activeWorkspaceId || 'local'}::${projectDir}::${target}`
}

function getWorkDirFor(projectDir: string, target: string): { workDir: string; isShadow: boolean } {
  const rec = latestWorkDirByKey.get(makeKey(projectDir, target))
  if (rec) return rec
  return { workDir: projectDir, isShadow: false }
}

function assertInside(rootDir: string, relPath: string): string {
  const normalizedRoot = path.resolve(rootDir)
  const resolved = path.resolve(normalizedRoot, relPath)
  if (resolved !== normalizedRoot && !resolved.startsWith(normalizedRoot + path.sep)) {
    const err = new Error('Path escapes project directory') as Error & { code?: string }
    err.code = 'invalid_params'
    throw err
  }
  return resolved
}

function isRemoteReady(): boolean {
  return Boolean(activeIsRemote && activeWorkspaceId && remoteBridge)
}

async function readPluginSettings(orca: OrcaWorkerApi): Promise<WorkspaceState['settings']> {
  const [
    engine,
    texBinDir,
    autoCompileOnSave,
    livePreviewInEditor,
    compileDebounceMs,
    defaultSendMode,
    defaultPromptStyle,
    defaultHighlightColor
  ] = await Promise.all([
    orca.settings.get<string>('engine'),
    orca.settings.get<string>('texBinDir'),
    orca.settings.get<boolean>('autoCompileOnSave'),
    orca.settings.get<boolean>('livePreviewInEditor'),
    orca.settings.get<number>('compileDebounceMs'),
    orca.settings.get<string>('defaultSendMode'),
    orca.settings.get<string>('defaultPromptStyle'),
    orca.settings.get<string>('defaultHighlightColor')
  ])
  return {
    engine: engine || 'auto',
    texBinDir: (texBinDir || '').trim(),
    autoCompileOnSave: autoCompileOnSave ?? true,
    livePreviewInEditor: livePreviewInEditor ?? true,
    compileDebounceMs:
      typeof compileDebounceMs === 'number' && compileDebounceMs >= 300 ? compileDebounceMs : 1200,
    defaultSendMode: defaultSendMode === 'submit' ? 'submit' : 'insert',
    defaultPromptStyle: defaultPromptStyle === 'pointer' ? 'pointer' : 'inline',
    defaultHighlightColor: (['yellow', 'green', 'blue', 'pink', 'orange'].includes(
      defaultHighlightColor || ''
    )
      ? defaultHighlightColor
      : 'yellow') as HighlightColor
  }
}

async function listLiveAgentsAndTerminals(
  orca: OrcaWorkerApi,
  workspaceId: string | null
): Promise<LiveAgentSession[]> {
  const sessions: LiveAgentSession[] = []
  const seenTerminalIds = new Set<string>()

  try {
    const res = await orca.host.call('agents.list', workspaceId ? { workspaceId } : {})
    for (const a of res.agents || []) {
      if (!a.terminalId) continue
      seenTerminalIds.add(a.terminalId)
      sessions.push({
        terminalId: a.terminalId,
        title: a.title || a.agent || 'Agent',
        agent: a.agent || null,
        state: a.state,
        stateStartedAt: a.stateStartedAt,
        sessionId: a.sessionId ?? null,
        isAgent: true
      })
    }
  } catch {
    // agents.list may fail if no workspace focused yet
  }

  try {
    let terminals: Array<{ id: string; title?: string }> = []
    if (workspaceId) {
      const listRes = await orca.host.call('terminal.list', { workspaceId })
      terminals = listRes.terminals || []
    } else {
      const ctx = await orca.host.call('workspace.readContext', {})
      terminals = ctx?.terminals || []
    }
    for (const t of terminals) {
      if (!t.id || seenTerminalIds.has(t.id)) continue
      if (t.title === 'TeX Studio Remote Helper') continue
      seenTerminalIds.add(t.id)
      sessions.push({
        terminalId: t.id,
        title: t.title || `Terminal ${t.id.slice(0, 6)}`,
        agent: null,
        state: 'terminal',
        stateStartedAt: 0,
        sessionId: null,
        isAgent: false
      })
    }
  } catch {
    // ignore
  }

  if (sessions.length === 0 && workspaceId && isRemoteReady()) {
    try {
      const remoteSessions = await remoteBridge!.listRemoteAgentsAndTerminals(workspaceId)
      for (const rs of remoteSessions) {
        if (!seenTerminalIds.has(rs.terminalId)) {
          seenTerminalIds.add(rs.terminalId)
          sessions.push(rs)
        }
      }
    } catch (err) {
      orca.log(`remote agent list failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (workspaceId) {
    agentsCache.set(workspaceId, { agents: sessions, ts: Date.now() })
  }
  return sessions
}

function triggerBackgroundAgentsRefresh(orca: OrcaWorkerApi, workspaceId: string | null): void {
  if (!workspaceId || agentsRefreshInFlight) return
  agentsRefreshInFlight = listLiveAgentsAndTerminals(orca, workspaceId)
    .then((agents) => {
      orca.panels.post('agents.updated', { agents })
    })
    .catch(() => {
      // ignore background refresh error
    })
    .finally(() => {
      agentsRefreshInFlight = null
    })
}

async function sendTextAny(
  orca: OrcaWorkerApi,
  workspaceId: string | null,
  terminalId: string,
  text: string,
  enter: boolean
): Promise<{ accepted: boolean }> {
  if (workspaceId && isRemoteReady()) {
    try {
      return await orca.host.call('terminal.sendText', { terminalId, text, enter })
    } catch {
      return await remoteBridge!.sendToRemoteTerminal(workspaceId, terminalId, text, enter)
    }
  }
  return await orca.host.call('terminal.sendText', { terminalId, text, enter })
}

async function launchAgentAny(
  orca: OrcaWorkerApi,
  workspaceId: string,
  agent: string,
  prompt: string
): Promise<{ terminalId: string }> {
  if (isRemoteReady()) {
    try {
      return await orca.host.call('agent.launch', { workspaceId, agent, prompt })
    } catch {
      return await remoteBridge!.launchRemoteAgent(workspaceId, agent, prompt)
    }
  }
  return await orca.host.call('agent.launch', { workspaceId, agent, prompt })
}

async function readNotesAny(
  projectDir: string,
  target: string,
  options: { force?: boolean } = {}
): Promise<{
  notes: TexNote[]
  relMdPath: string
  mdPath: string
}> {
  const key = makeKey(projectDir, target)
  const cached = notesCache.get(key)
  if (!options.force && cached) {
    return { notes: cached.notes, relMdPath: cached.relMdPath, mdPath: cached.mdPath }
  }
  if (isRemoteReady()) {
    const chunks: Buffer[] = []
    let offset = 0
    let digest: string | undefined
    let total = 0
    let isGzip = false
    do {
      const part = await notesBridge!.call<{
        data: string
        digest: string
        total: number
        gzip?: boolean
      }>(activeWorkspaceId!, 'notesChunk', { projectDir, target, offset, digest })
      const chunk = Buffer.from(part.data, 'base64')
      if (!chunk.length && offset < part.total) throw new Error('Incomplete remote notes response')
      chunks.push(chunk)
      offset += chunk.length
      digest = part.digest
      total = part.total
      if (part.gzip) isGzip = true
    } while (offset < total)
    const rawBuf = Buffer.concat(chunks)
    const jsonBuf = isGzip ? zlib.gunzipSync(rawBuf) : rawBuf
    const res = JSON.parse(jsonBuf.toString('utf8')) as {
      notes: TexNote[]; relMdPath: string; mdPath: string
    }
    const entry: CachedNotesEntry = {
      notes: Array.isArray(res.notes) ? res.notes : [],
      relMdPath: res.relMdPath || getNotesPaths(projectDir, target).relMdPath,
      mdPath: res.mdPath || getNotesPaths(projectDir, target).mdPath,
      ts: Date.now()
    }
    notesCache.set(key, entry)
    return { notes: entry.notes, relMdPath: entry.relMdPath, mdPath: entry.mdPath }
  }
  const notes = await readNotes(projectDir, target)
  const paths = getNotesPaths(projectDir, target)
  notesCache.set(key, { notes, relMdPath: paths.relMdPath, mdPath: paths.mdPath, ts: Date.now() })
  return { notes, relMdPath: paths.relMdPath, mdPath: paths.mdPath }
}

async function writeNotesAny(
  projectDir: string,
  target: string,
  notes: TexNote[]
): Promise<{ relMdPath: string; mdPath: string }> {
  const key = makeKey(projectDir, target)
  if (isRemoteReady()) {
    const jsonContent = JSON.stringify(notes, null, 2) + '\n'
    const mdContent = renderNotesMarkdown(target, notes)
    const written = await remoteBridge!.call<{ relMdPath: string; mdPath: string }>(
      activeWorkspaceId!,
      'notesWrite',
      { projectDir, target, jsonContent, mdContent }
    )
    notesCache.set(key, { notes, relMdPath: written.relMdPath, mdPath: written.mdPath, ts: Date.now() })
    return written
  }
  const written = await writeNotes(projectDir, target, notes)
  notesCache.set(key, { notes, relMdPath: written.relMdPath, mdPath: written.mdPath, ts: Date.now() })
  return written
}

function normalizeBranch(branch: string | null | undefined): string {
  return (branch || '').replace(/^refs\/heads\//, '').trim()
}

function extractPathFromWorkspaceId(workspaceId: string | null | undefined): string | null {
  if (!workspaceId) return null
  const idx = workspaceId.indexOf('::')
  if (idx < 0) return null
  const candidate = workspaceId.slice(idx + 2).trim()
  if (!candidate) return null
  if (candidate.startsWith('/') || /^[A-Za-z]:[\\/]/.test(candidate)) {
    return candidate
  }
  return null
}

async function refreshWorkspaceInfo(orca: OrcaWorkerApi): Promise<void> {
  if (refreshInFlight) return await refreshInFlight
  refreshInFlight = doRefreshWorkspaceInfo(orca).finally(() => {
    refreshInFlight = null
  })
  return await refreshInFlight
}

async function doRefreshWorkspaceInfo(orca: OrcaWorkerApi): Promise<void> {
  lastRemoteError = null
  try {
    const ctx = await orca.host.call('workspace.readContext', {})
    lastReadContext = ctx
      ? {
          workspaceId: ctx.workspaceId,
          branch: ctx.branch,
          displayName: ctx.displayName,
          terminalCount: (ctx.terminals || []).length
        }
      : null
    const listRes = await orca.host.call('workspace.list', { includeStatus: true })
    const workspaces = listRes.workspaces || []

    allWorkspaces = workspaces.map((w) => ({
      id: w.id,
      name: w.name,
      path: w.path,
      branch: w.branch ?? null,
      hostId: w.hostId ?? null,
      isRemote: Boolean(
        w.path && ((w.hostId && w.hostId !== 'local') || !fs.existsSync(w.path))
      )
    }))

    // Synthesize a remote workspace entry if readContext names a paired/remote workspace
    // not included in local workspace.list (common on macOS Desktop paired to a Linux Orca server)
    let syntheticFromCtx: WorkspaceSummary | null = null
    if (ctx?.workspaceId) {
      const ctxId = ctx.workspaceId
      const alreadyListed = allWorkspaces.some(
        (w) =>
          w.id === ctxId ||
          w.id.endsWith(ctxId) ||
          ctxId.endsWith(w.id) ||
          (!ctxId.includes('::') && w.id.split('::')[0] === ctxId)
      )
      if (!alreadyListed) {
        const extractedPath = extractPathFromWorkspaceId(ctxId) || ''
        const isRem = extractedPath ? !fs.existsSync(extractedPath) : true
        syntheticFromCtx = {
          id: ctxId,
          name:
            ctx.displayName ||
            (extractedPath ? path.posix.basename(extractedPath.replace(/\\/g, '/')) : 'Remote'),
          path: extractedPath,
          branch: ctx.branch || null,
          hostId: isRem ? 'remote-context' : 'local',
          isRemote: isRem
        }
        allWorkspaces = [syntheticFromCtx, ...allWorkspaces]
      }
    }

    let matched: WorkspaceSummary | undefined = manualWorkspaceOverrideId
      ? allWorkspaces.find((w) => w.id === manualWorkspaceOverrideId)
      : undefined

    if (!matched && ctx?.workspaceId) {
      const ctxId = ctx.workspaceId
      matched =
        allWorkspaces.find((w) => w.id === ctxId) ||
        allWorkspaces.find((w) => w.id.endsWith(ctxId) || ctxId.endsWith(w.id)) ||
        allWorkspaces.find((w) => {
          const left = w.id.split('::')[0]
          const ctxLeft = ctxId.split('::')[0]
          return Boolean(!ctxId.includes('::') && left && left === ctxLeft)
        })
    }

    if (!matched && ctx?.displayName) {
      const ctxBranch = normalizeBranch(ctx.branch)
      const byName = allWorkspaces.filter(
        (w) =>
          w.name === ctx.displayName ||
          path.posix.basename(w.path.replace(/\\/g, '/')) === ctx.displayName
      )
      matched =
        (ctxBranch ? byName.find((w) => normalizeBranch(w.branch) === ctxBranch) : undefined) ||
        byName[0]
    }

    // Fallback: match by checking which workspace owns any focused terminal
    if (!matched && ctx?.terminals && ctx.terminals.length > 0) {
      const ctxTermIds = new Set(ctx.terminals.map((t) => t.id))
      for (const w of allWorkspaces) {
        try {
          const tl = await orca.host.call('terminal.list', { workspaceId: w.id })
          if ((tl.terminals || []).some((t) => ctxTermIds.has(t.id))) {
            matched = w
            break
          }
        } catch {
          // ignore
        }
      }
    }

    if (!matched && allWorkspaces.length > 0) {
      matched = allWorkspaces[0]
    }

    const prevKey = `${activeWorkspaceId}:${activeWorkspacePath}`
    activeWorkspaceId = matched?.id || ctx?.workspaceId || null
    activeWorkspaceName = matched?.name || ctx?.displayName || null
    activeWorkspacePath = matched?.path || extractPathFromWorkspaceId(activeWorkspaceId) || null
    activeHostId = matched?.hostId ?? null
    activeBranch = matched?.branch || ctx?.branch || null
    activeIsRemote = Boolean(
      matched?.isRemote ||
        (activeHostId && activeHostId !== 'local') ||
        (activeWorkspacePath && !fs.existsSync(activeWorkspacePath))
    )

    // If remote workspace had no path in its ID, query cwd from the remote workspace terminal
    if (activeIsRemote && activeWorkspaceId && !activeWorkspacePath && remoteBridge) {
      try {
        const pwdRes = await remoteBridge.call<{ path?: string }>(activeWorkspaceId, 'pwd', {})
        if (pwdRes?.path) {
          activeWorkspacePath = pwdRes.path
          if (syntheticFromCtx && syntheticFromCtx.id === activeWorkspaceId) {
            syntheticFromCtx.path = pwdRes.path
          }
        }
      } catch (err) {
        lastRemoteError = err instanceof Error ? err.message : String(err)
      }
    }

    const nextKey = `${activeWorkspaceId}:${activeWorkspacePath}`
    if (activeWorkspacePath && (nextKey !== prevKey || cachedProjects.length === 0)) {
      if (isRemoteReady()) {
        try {
          const res = await remoteBridge!.call<{ projects: TexProject[] }>(
            activeWorkspaceId!,
            'discover',
            { workspacePath: activeWorkspacePath, maxDepth: 5 }
          )
          cachedProjects = res.projects || []
        } catch (err) {
          lastRemoteError = err instanceof Error ? err.message : String(err)
          orca.log(`remote discover failed: ${lastRemoteError}`)
          cachedProjects = []
        }
      } else {
        cachedProjects = await discoverTexProjects(activeWorkspacePath, 5)
      }
      await restoreActiveSelection(orca)
    } else if (!activeWorkspacePath) {
      cachedProjects = []
      activeProjectDir = null
      activeTarget = null
    }
  } catch (err) {
    lastRemoteError = err instanceof Error ? err.message : String(err)
    orca.log(`refreshWorkspaceInfo failed: ${lastRemoteError}`)
  }
}

async function restoreActiveSelection(orca: OrcaWorkerApi): Promise<void> {
  if (cachedProjects.length === 0) {
    activeProjectDir = null
    activeTarget = null
    stopProjectWatchers()
    return
  }

  const storageKey = activeWorkspacePath ? `selection:${activeWorkspacePath}` : 'selection:default'
  let saved: ActiveSelection | null = null
  try {
    saved = (await orca.storage.get<ActiveSelection>(storageKey)) ?? null
  } catch {
    saved = null
  }

  const matchedProj =
    (saved && cachedProjects.find((p) => p.projectDir === saved.projectDir)) ||
    (activeProjectDir && cachedProjects.find((p) => p.projectDir === activeProjectDir)) ||
    cachedProjects[0]

  activeProjectDir = matchedProj.projectDir
  activeTarget =
    saved && matchedProj.targets.includes(saved.target)
      ? saved.target
      : activeTarget && matchedProj.targets.includes(activeTarget)
        ? activeTarget
        : matchedProj.defaultTarget

  if (!activeIsRemote) {
    setupProjectWatchers(orca, activeProjectDir)
  } else {
    stopProjectWatchers()
  }
}

async function saveActiveSelection(
  orca: OrcaWorkerApi,
  projectDir: string,
  target: string
): Promise<void> {
  activeProjectDir = projectDir
  activeTarget = target
  const storageKey = activeWorkspacePath ? `selection:${activeWorkspacePath}` : 'selection:default'
  try {
    await orca.storage.set(storageKey, { projectDir, target })
  } catch {
    // ignore storage errors
  }
  try {
    if (isRemoteReady()) {
      await remoteBridge!.call(activeWorkspaceId!, 'writeTarget', { projectDir, target })
    } else {
      await writeSavedTarget(projectDir, target)
    }
  } catch {
    // ignore
  }
  if (!activeIsRemote) {
    setupProjectWatchers(orca, projectDir)
  } else {
    stopProjectWatchers()
  }
}

function stopProjectWatchers(): void {
  if (watchDebounceTimer) {
    clearTimeout(watchDebounceTimer)
    watchDebounceTimer = null
  }
  for (const w of fsWatchers) {
    try {
      w.close()
    } catch {
      // ignore
    }
  }
  fsWatchers = []
  watchedDir = null
}

function setupProjectWatchers(orca: OrcaWorkerApi, projectDir: string): void {
  if (activeIsRemote) return
  if (watchedDir === projectDir && fsWatchers.length > 0) return
  stopProjectWatchers()
  watchedDir = projectDir

  const dirsToWatch = [projectDir]
  try {
    const entries = fs.readdirSync(projectDir, { withFileTypes: true })
    for (const e of entries) {
      if (
        e.isDirectory() &&
        !e.name.startsWith('.') &&
        !['build', 'dist', 'node_modules', '__pycache__'].includes(e.name)
      ) {
        dirsToWatch.push(path.join(projectDir, e.name))
      }
    }
  } catch {
    // ignore
  }

  const onFsChange = (_eventType: string, filename: string | Buffer | null) => {
    const name = filename ? String(filename) : ''
    if (!/\.(tex|ltx|bib|sty|cls)$/i.test(name)) return
    if (Date.now() - lastSelfWriteTs < 500) return
    scheduleAutoCompile(orca, projectDir)
  }

  for (const dir of dirsToWatch) {
    try {
      const watcher = fs.watch(dir, { persistent: false }, onFsChange)
      watcher.on('error', () => {
        // ignore watcher errors
      })
      fsWatchers.push(watcher)
    } catch {
      // ignore
    }
  }
}

function scheduleAutoCompile(orca: OrcaWorkerApi, projectDir: string): void {
  if (watchDebounceTimer) clearTimeout(watchDebounceTimer)
  watchDebounceTimer = setTimeout(async () => {
    watchDebounceTimer = null
    try {
      const settings = await readPluginSettings(orca)
      if (!settings.autoCompileOnSave) return
      const proj = cachedProjects.find((p) => p.projectDir === projectDir)
      const target =
        projectDir === activeProjectDir && activeTarget
          ? activeTarget
          : proj?.defaultTarget || null
      if (!target) return
      await runAndBroadcastCompile(orca, {
        projectDir,
        target,
        engineOverride: settings.engine,
        overlay: null
      })
    } catch (err) {
      orca.log(`auto-compile error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }, 850)
}

async function updateStatusBar(
  orca: OrcaWorkerApi,
  text: string,
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger',
  tooltip?: string
): Promise<void> {
  try {
    await orca.host.call('statusBar.update', {
      id: 'tex-status',
      text,
      tone,
      tooltip
    })
  } catch {
    // statusBar.update is desktop-only; ignore when unavailable
  }
}

async function runAndBroadcastCompile(
  orca: OrcaWorkerApi,
  params: {
    projectDir: string
    target: string
    engineOverride?: string
    overlay?: { relPath: string; content: string } | null
  }
) {
  const { projectDir, target, engineOverride, overlay } = params
  const settings = await readPluginSettings(orca)
  const chosenEngine = engineOverride || settings.engine || 'auto'

  orca.panels.post('compile.started', {
    projectDir,
    target,
    engine: chosenEngine,
    isShadow: Boolean(overlay)
  })
  await updateStatusBar(orca, `TeX ⟳ ${target}`, 'accent', `Compiling ${target}...`)

  let result: CompileResult & { workDir: string }
  if (isRemoteReady()) {
    result = await remoteBridge!.call<CompileResult & { workDir: string }>(
      activeWorkspaceId!,
      'compile',
      {
        projectDir,
        target,
        engine: chosenEngine,
        customBinDir: settings.texBinDir || '',
        overlay: overlay ?? null
      },
      180_000
    )
  } else {
    result = await compileTexTarget({
      projectDir,
      target,
      configuredEngine: chosenEngine,
      customBinDir: settings.texBinDir || undefined,
      overlay: overlay ?? null
    })
  }

  if (result.hasPdf) {
    const key = makeKey(projectDir, target)
    latestWorkDirByKey.set(key, {
      workDir: result.workDir,
      isShadow: result.isShadow
    })
    pdfBytesCache.delete(key)
    pendingPdfAssembly.delete(key)
  }
  treeCache.delete(makeKey(projectDir, target))

  const { workDir: _ignoredWorkDir, ...publicResult } = result
  if (result.ok) {
    const warnCount = result.diagnostics.filter((d) => d.severity === 'warning').length
    await updateStatusBar(
      orca,
      `TeX ✓ ${getTargetStem(target)}`,
      warnCount > 0 ? 'warning' : 'success',
      `Compiled ${target} (${result.engine}) in ${(result.durationMs / 1000).toFixed(1)}s`
    )
  } else {
    const errCount = result.diagnostics.filter((d) => d.severity === 'error').length
    await updateStatusBar(
      orca,
      `TeX ✗ ${errCount || 1}`,
      'danger',
      result.error || `Failed to compile ${target}`
    )
  }

  orca.panels.post('compile.finished', publicResult)
  if (result.hasPdf) {
    orca.panels.post('pdf.updated', {
      projectDir,
      target,
      pdfHash: result.pdfHash,
      pdfSize: result.pdfSize,
      pdfMtimeMs: result.pdfMtimeMs,
      isShadow: result.isShadow
    })
  }
  return publicResult
}

async function buildWorkspaceState(
  orca: OrcaWorkerApi,
  options: { fastAgents?: boolean } = {}
): Promise<WorkspaceState> {
  await refreshWorkspaceInfo(orca)
  const settings = await readPluginSettings(orca)
  let agents: LiveAgentSession[]
  const cachedAgents = activeWorkspaceId ? agentsCache.get(activeWorkspaceId) : undefined
  if (options.fastAgents && cachedAgents) {
    agents = cachedAgents.agents
    if (Date.now() - cachedAgents.ts > 10_000) {
      triggerBackgroundAgentsRefresh(orca, activeWorkspaceId)
    }
  } else if (options.fastAgents && isRemoteReady()) {
    // Don't block initial tab restore on remote CLI agent enumeration; push agents.updated right after
    agents = []
    triggerBackgroundAgentsRefresh(orca, activeWorkspaceId)
  } else {
    agents = await listLiveAgentsAndTerminals(orca, activeWorkspaceId)
  }
  return {
    workspaceId: activeWorkspaceId,
    workspaceName: activeWorkspaceName,
    workspacePath: activeWorkspacePath,
    hostId: activeHostId,
    isRemote: activeIsRemote,
    platform: process.platform,
    branch: activeBranch,
    workspaces: allWorkspaces,
    projects: cachedProjects,
    activeProjectDir,
    activeTarget,
    agents,
    remoteError: lastRemoteError,
    settings
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  remoteBridge = new RemoteWorkspaceBridge(orca)
  notesBridge = new RemoteWorkspaceBridge(orca)
  orca.log('TeX Studio worker activated')

  orca.events.on('workspace.changed', async () => {
    manualWorkspaceOverrideId = null
    const state = await buildWorkspaceState(orca)
    orca.panels.post('workspace.updated', state)
  })

  orca.events.on('agent.status.changed', async () => {
    const agents = await listLiveAgentsAndTerminals(orca, activeWorkspaceId)
    orca.panels.post('agents.updated', { agents })
  })

  // Observe explicit saves in Orca's editor tabs (never block or mutate text)
  orca.hooks.on('editor.save.before', (event) => {
    if (!event?.path || !/\.(tex|ltx|bib|sty|cls)$/i.test(event.path)) {
      return
    }
    const savedNorm = event.path.replace(/\\/g, '/')
    const matched = cachedProjects.find((p) => {
      const pNorm = p.projectDir.replace(/\\/g, '/')
      return savedNorm === pNorm || savedNorm.startsWith(pNorm + '/')
    })
    if (matched) {
      scheduleAutoCompile(orca, matched.projectDir)
    }
  })

  // --- Panel & Custom Editor RPC Handlers ---

  orca.panels.handle('state.get', async (input) => {
    const req = (input || {}) as { rescan?: boolean; fast?: boolean }
    if (req.rescan) {
      cachedProjects = []
      docMatchCache.clear()
      treeCache.clear()
      notesCache.clear()
      pdfBytesCache.clear()
      pendingPdfAssembly.clear()
    }
    return await buildWorkspaceState(orca, { fastAgents: Boolean(req.fast) })
  })

  orca.panels.handle('state.selectWorkspace', async (input) => {
    const req = (input || {}) as { workspaceId?: string }
    manualWorkspaceOverrideId = req.workspaceId || null
    cachedProjects = []
    activeProjectDir = null
    activeTarget = null
    const state = await buildWorkspaceState(orca)
    orca.panels.post('workspace.updated', state)
    return state
  })

  orca.panels.handle('state.selectProject', async (input) => {
    const req = (input || {}) as { projectDir?: string; target?: string }
    if (!req.projectDir) {
      const err = new Error('projectDir is required') as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    const proj = cachedProjects.find((p) => p.projectDir === req.projectDir)
    const chosenTarget = req.target || (proj ? proj.defaultTarget : 'main.tex')
    await saveActiveSelection(orca, req.projectDir, chosenTarget)
    const state = await buildWorkspaceState(orca)
    orca.panels.post('workspace.updated', state)
    return state
  })

  orca.panels.handle('tex.tree', async (input): Promise<{ tree: TexDocNode | null }> => {
    const req = (input || {}) as { projectDir?: string; target?: string; force?: boolean }
    const projectDir = req.projectDir || activeProjectDir
    const target = req.target || activeTarget
    if (!projectDir || !target) return { tree: null }
    const key = makeKey(projectDir, target)
    const cached = treeCache.get(key)
    if (!req.force && cached && Date.now() - cached.ts < 120_000) {
      return { tree: cached.tree }
    }
    if (isRemoteReady()) {
      const res = await remoteBridge!.call<{ tree: TexDocNode }>(activeWorkspaceId!, 'tree', {
        projectDir,
        target
      })
      if (res.tree) treeCache.set(key, { tree: res.tree, ts: Date.now() })
      return res
    }
    const tree = await buildTexDocumentTree(projectDir, target)
    treeCache.set(key, { tree, ts: Date.now() })
    return { tree }
  })

  orca.panels.handle('tex.matchDocument', async (input) => {
    const req = (input || {}) as { text?: string; force?: boolean }
    if (typeof req.text !== 'string') return { matched: false }

    const textHash = hashText(req.text)
    const cachedHit = !req.force ? docMatchCache.get(textHash) : undefined
    if (
      cachedHit &&
      activeWorkspaceId === cachedHit.workspaceId &&
      cachedProjects.some((p) => p.projectDir === cachedHit.projectDir)
    ) {
      activeProjectDir = cachedHit.projectDir
      activeTarget = cachedHit.target
      const state = await buildWorkspaceState(orca, { fastAgents: true })
      return {
        matched: true,
        exact: cachedHit.exact,
        projectDir: cachedHit.projectDir,
        relFile: cachedHit.relFile,
        target: cachedHit.target,
        state
      }
    }

    // Always refresh workspace list so newly focused or paired workspaces are visible
    await refreshWorkspaceInfo(orca)

    const trace: string[] = []
    trace.push(`plugin=v${PLUGIN_VERSION} os=${process.platform}`)
    trace.push(`readContext=${JSON.stringify(lastReadContext)}`)
    trace.push(
      `workspaces(${allWorkspaces.length})=${allWorkspaces
        .map((w) => `${w.name}[id=${w.id},host=${w.hostId || 'null'},remote=${w.isRemote},path=${w.path}]`)
        .join(' ; ')}`
    )
    trace.push(`active=${activeWorkspaceName}[id=${activeWorkspaceId},remote=${activeIsRemote},projects=${cachedProjects.length}]`)

    // 1. Try exact match in the currently active workspace first
    if (cachedProjects.length > 0) {
      let exactHit: { projectDir: string; relFile: string; target: string; exact: boolean } | null = null
      if (isRemoteReady()) {
        try {
          const res = await remoteBridge!.call<{
            matched: boolean
            exact?: boolean
            projectDir?: string
            relFile?: string
            target?: string
          }>(activeWorkspaceId!, 'matchDocument', {
            projects: cachedProjects,
            text: req.text,
            allowFuzzy: false
          })
          if (res.matched && res.projectDir && res.relFile && res.target) {
            exactHit = {
              projectDir: res.projectDir,
              relFile: res.relFile,
              target: res.target,
              exact: true
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          trace.push(`activeRemoteMatchErr=${msg}`)
          orca.log(`remote matchDocument failed: ${msg}`)
        }
      } else {
        exactHit = await matchTexDocument(cachedProjects, req.text, { allowFuzzy: false })
      }
      if (exactHit) {
        if (activeWorkspaceId) {
          docMatchCache.set(textHash, {
            workspaceId: activeWorkspaceId,
            projectDir: exactHit.projectDir,
            relFile: exactHit.relFile,
            target: exactHit.target,
            exact: true,
            ts: Date.now()
          })
        }
        await saveActiveSelection(orca, exactHit.projectDir, exactHit.target)
        const state = await buildWorkspaceState(orca, { fastAgents: true })
        return { matched: true, ...exactHit, state }
      }
      trace.push(`activeExact=miss`)
    }

    // 2. Search across ALL other local workspaces
    const otherLocal = allWorkspaces.filter((w) => !w.isRemote && w.id !== activeWorkspaceId)
    for (const ws of otherLocal) {
      try {
        const projs = await discoverTexProjects(ws.path, 5)
        const hit = await matchTexDocument(projs, req.text, { allowFuzzy: false })
        if (hit) {
          manualWorkspaceOverrideId = ws.id
          activeWorkspaceId = ws.id
          activeWorkspaceName = ws.name
          activeWorkspacePath = ws.path
          activeHostId = ws.hostId
          activeBranch = ws.branch
          activeIsRemote = false
          cachedProjects = projs
          docMatchCache.set(textHash, {
            workspaceId: ws.id,
            projectDir: hit.projectDir,
            relFile: hit.relFile,
            target: hit.target,
            exact: true,
            ts: Date.now()
          })
          await saveActiveSelection(orca, hit.projectDir, hit.target)
          const state = await buildWorkspaceState(orca, { fastAgents: true })
          orca.panels.post('workspace.updated', state)
          return { matched: true, ...hit, state }
        }
      } catch (err) {
        trace.push(`localWsErr(${ws.name})=${err instanceof Error ? err.message : String(err)}`)
      }
    }

    // Group remote workspaces by hostId (one helper call searches all paths on the same remote host!)
    const remoteByHost = new Map<string, WorkspaceSummary[]>()
    for (const ws of allWorkspaces) {
      if (!ws.isRemote) continue
      const key = ws.hostId || 'remote'
      const list = remoteByHost.get(key) || []
      list.push(ws)
      remoteByHost.set(key, list)
    }

    for (const [hostKey, hostWorkspaces] of remoteByHost.entries()) {
      const anchorWs =
        hostWorkspaces.find((w) => w.id === activeWorkspaceId) || hostWorkspaces[0]
      if (!anchorWs || !remoteBridge) continue
      try {
        const res = await remoteBridge.call<{
          matched: boolean
          exact?: boolean
          workspaceId?: string
          projectDir?: string
          relFile?: string
          target?: string
          projects?: TexProject[]
        }>(
          anchorWs.id,
          'matchAcrossWorkspaces',
          {
            workspaces: hostWorkspaces.map((w) => ({ id: w.id, path: w.path })),
            text: req.text,
            maxDepth: 5
          },
          60_000
        )
        if (res.matched && res.workspaceId && res.projectDir && res.relFile && res.target) {
          const hitWs = hostWorkspaces.find((w) => w.id === res.workspaceId) || anchorWs
          manualWorkspaceOverrideId = hitWs.id
          activeWorkspaceId = hitWs.id
          activeWorkspaceName = hitWs.name
          activeWorkspacePath = hitWs.path
          activeHostId = hitWs.hostId
          activeBranch = hitWs.branch
          activeIsRemote = true
          cachedProjects = res.projects || []
          docMatchCache.set(textHash, {
            workspaceId: hitWs.id,
            projectDir: res.projectDir,
            relFile: res.relFile,
            target: res.target,
            exact: Boolean(res.exact),
            ts: Date.now()
          })
          await saveActiveSelection(orca, res.projectDir, res.target)
          const state = await buildWorkspaceState(orca, { fastAgents: true })
          orca.panels.post('workspace.updated', state)
          return {
            matched: true,
            exact: Boolean(res.exact),
            projectDir: res.projectDir,
            relFile: res.relFile,
            target: res.target,
            state
          }
        }
        trace.push(`remoteHost(${hostKey})=miss`)
      } catch (err) {
        lastRemoteError = err instanceof Error ? err.message : String(err)
        trace.push(`remoteHostErr(${hostKey})=${lastRemoteError}`)
        orca.log(`remote matchAcrossWorkspaces failed: ${lastRemoteError}`)
      }
    }

    // 3. High-confidence fuzzy match in the active workspace only (for unsaved edits)
    if (cachedProjects.length > 0) {
      let fuzzyHit: { projectDir: string; relFile: string; target: string } | null = null
      if (isRemoteReady()) {
        try {
          const res = await remoteBridge!.call<{
            matched: boolean
            projectDir?: string
            relFile?: string
            target?: string
          }>(activeWorkspaceId!, 'matchDocument', {
            projects: cachedProjects,
            text: req.text,
            allowFuzzy: true
          })
          if (res.matched && res.projectDir && res.relFile && res.target) {
            fuzzyHit = { projectDir: res.projectDir, relFile: res.relFile, target: res.target }
          }
        } catch {
          // ignore
        }
      } else {
        fuzzyHit = await matchTexDocument(cachedProjects, req.text, { allowFuzzy: true })
      }
      if (fuzzyHit) {
        await saveActiveSelection(orca, fuzzyHit.projectDir, fuzzyHit.target)
        const state = await buildWorkspaceState(orca)
        return { matched: true, exact: false, ...fuzzyHit, state }
      }
    }

    if (lastRemoteError) trace.push(`lastRemoteError=${lastRemoteError}`)
    return { matched: false, diagnostics: trace.join('\n') }
  })

  orca.panels.handle('tex.readFile', async (input) => {
    const req = (input || {}) as { projectDir?: string; relPath?: string }
    if (!req.projectDir || !req.relPath) {
      const err = new Error('projectDir and relPath are required') as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    if (isRemoteReady()) {
      return await remoteBridge!.call<{ relPath: string; content: string; mtimeMs: number }>(
        activeWorkspaceId!,
        'readFile',
        { projectDir: req.projectDir, relPath: req.relPath }
      )
    }
    const full = assertInside(req.projectDir, req.relPath)
    const content = await fsp.readFile(full, 'utf8')
    const st = await fsp.stat(full)
    return { relPath: req.relPath, content, mtimeMs: st.mtimeMs }
  })

  orca.panels.handle('tex.writeFile', async (input) => {
    const req = (input || {}) as {
      projectDir?: string
      relPath?: string
      content?: string
      compile?: boolean
      target?: string
      engine?: string
    }
    if (!req.projectDir || !req.relPath || typeof req.content !== 'string') {
      const err = new Error('projectDir, relPath, and content are required') as Error & {
        code?: string
      }
      err.code = 'invalid_params'
      throw err
    }
    let mtimeMs = Date.now()
    if (isRemoteReady()) {
      const written = await remoteBridge!.call<{ ok: boolean; mtimeMs: number }>(
        activeWorkspaceId!,
        'writeFile',
        { projectDir: req.projectDir, relPath: req.relPath, content: req.content }
      )
      mtimeMs = written.mtimeMs
    } else {
      const full = assertInside(req.projectDir, req.relPath)
      lastSelfWriteTs = Date.now()
      await fsp.writeFile(full, req.content, 'utf8')
      const st = await fsp.stat(full)
      mtimeMs = st.mtimeMs
    }
          if (req.projectDir) {
            for (const key of treeCache.keys()) {
              if (key.startsWith(req.projectDir + '::')) treeCache.delete(key)
            }
          }
    let compileResult = null
    if (req.compile) {
      const target = req.target || activeTarget || 'main.tex'
      compileResult = await runAndBroadcastCompile(orca, {
        projectDir: req.projectDir,
        target,
        engineOverride: req.engine,
        overlay: null
      })
    }
    return { ok: true, mtimeMs, compileResult }
  })

  orca.panels.handle('tex.openInEditor', async (input) => {
    const req = (input || {}) as { projectDir?: string; relPath?: string }
    if (!activeWorkspaceId || !activeWorkspacePath || !req.projectDir || !req.relPath) {
      return { opened: false }
    }
    const wsNorm = activeWorkspacePath.replace(/\\/g, '/').replace(/\/$/, '')
    const projNorm = req.projectDir.replace(/\\/g, '/').replace(/\/$/, '')
    const relNorm = req.relPath.replace(/\\/g, '/').replace(/^\//, '')
    const fullNorm = `${projNorm}/${relNorm}`
    const wsRel = fullNorm.startsWith(wsNorm + '/') ? fullNorm.slice(wsNorm.length + 1) : relNorm
    await orca.host.call('editor.open', {
      workspaceId: activeWorkspaceId,
      path: wsRel
    })
    return { opened: true, path: wsRel }
  })

  orca.panels.handle('tex.compile', async (input) => {
    const req = (input || {}) as {
      projectDir?: string
      target?: string
      engine?: string
      overlay?: { relPath: string; content: string } | null
    }
    const projectDir = req.projectDir || activeProjectDir
    const target = req.target || activeTarget
    if (!projectDir || !target) {
      const err = new Error('No active TeX project or target selected') as Error & {
        code?: string
      }
      err.code = 'invalid_params'
      throw err
    }
    return await runAndBroadcastCompile(orca, {
      projectDir,
      target,
      engineOverride: req.engine,
      overlay: req.overlay ?? null
    })
  })

  orca.panels.handle('pdf.meta', async (input): Promise<PdfMeta> => {
    const req = (input || {}) as { projectDir?: string; target?: string; preferCache?: boolean }
    const projectDir = req.projectDir || activeProjectDir
    const target = req.target || activeTarget
    const defaultChunkSize = isRemoteReady() ? REMOTE_PDF_CHUNK_SIZE : LOCAL_PDF_CHUNK_SIZE
    if (!projectDir || !target) {
      return {
        exists: false,
        projectDir: '',
        target: '',
        pdfPath: null,
        size: 0,
        mtimeMs: 0,
        hash: null,
        chunkSize: defaultChunkSize,
        totalChunks: 0,
        isShadow: false
      }
    }
    const key = makeKey(projectDir, target)
    const cached = pdfBytesCache.get(key)
    if (cached && (req.preferCache || Date.now() - cached.checkedAt < 8_000)) {
      return {
        exists: true,
        projectDir,
        target,
        pdfPath: cached.pdfPath,
        size: cached.size,
        mtimeMs: cached.mtimeMs,
        hash: cached.hash,
        chunkSize: LOCAL_PDF_CHUNK_SIZE,
        totalChunks: Math.ceil(cached.size / LOCAL_PDF_CHUNK_SIZE),
        isShadow: cached.isShadow
      }
    }

    const { workDir, isShadow } = getWorkDirFor(projectDir, target)
    if (isRemoteReady()) {
      const meta = await remoteBridge!.call<PdfMeta>(activeWorkspaceId!, 'pdfMeta', {
        projectDir,
        workDir,
        target,
        chunkSize: REMOTE_PDF_CHUNK_SIZE
      })
      if (meta.exists && meta.hash && cached && cached.hash === meta.hash) {
        cached.checkedAt = Date.now()
        return {
          ...meta,
          chunkSize: LOCAL_PDF_CHUNK_SIZE,
          totalChunks: Math.ceil(cached.size / LOCAL_PDF_CHUNK_SIZE)
        }
      }
      if (meta.exists && meta.hash) {
        pendingPdfAssembly.set(key, {
          hash: meta.hash,
          size: meta.size,
          mtimeMs: meta.mtimeMs,
          pdfPath: meta.pdfPath,
          isShadow: meta.isShadow,
          chunkSize: meta.chunkSize,
          totalChunks: meta.totalChunks,
          chunks: new Map()
        })
      }
      return meta
    }
    let info = await getPdfInfo(workDir, target)
    let usedShadow = isShadow
    if (!info.exists && workDir !== projectDir) {
      info = await getPdfInfo(projectDir, target)
      usedShadow = false
    }
    return {
      exists: info.exists,
      projectDir,
      target,
      pdfPath: info.exists ? info.pdfPath : null,
      size: info.size,
      mtimeMs: info.mtimeMs,
      hash: info.hash,
      chunkSize: LOCAL_PDF_CHUNK_SIZE,
      totalChunks: info.exists ? Math.ceil(info.size / LOCAL_PDF_CHUNK_SIZE) : 0,
      isShadow: usedShadow
    }
  })

  orca.panels.handle('pdf.chunk', async (input) => {
    const req = (input || {}) as {
      projectDir?: string
      target?: string
      index?: number
      chunkSize?: number
      hash?: string | null
    }
    const projectDir = req.projectDir || activeProjectDir
    const target = req.target || activeTarget
    const index = Math.max(0, Number(req.index) || 0)
    if (!projectDir || !target) {
      const err = new Error('projectDir and target are required') as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    const key = makeKey(projectDir, target)
    const cached = pdfBytesCache.get(key)
    if (cached && (!req.hash || req.hash === cached.hash)) {
      const chunkSize = Math.min(
        LOCAL_PDF_CHUNK_SIZE,
        Math.max(16_384, Number(req.chunkSize) || LOCAL_PDF_CHUNK_SIZE)
      )
      const offset = index * chunkSize
      if (offset >= cached.bytes.byteLength) {
        return { index, dataBase64: '', byteLength: 0 }
      }
      const slice = cached.bytes.subarray(offset, Math.min(cached.bytes.byteLength, offset + chunkSize))
      return { index, dataBase64: slice.toString('base64'), byteLength: slice.byteLength }
    }

    const { workDir } = getWorkDirFor(projectDir, target)
    if (isRemoteReady()) {
      const chunkSize = Math.min(
        REMOTE_PDF_CHUNK_SIZE,
        Math.max(8192, Number(req.chunkSize) || REMOTE_PDF_CHUNK_SIZE)
      )
      const res = await remoteBridge!.call<{ index: number; dataBase64: string; byteLength: number }>(
        activeWorkspaceId!,
        'pdfChunk',
        { projectDir, workDir, target, index, chunkSize }
      )
      const pending = pendingPdfAssembly.get(key)
      if (pending && (!req.hash || pending.hash === req.hash)) {
        pending.chunks.set(index, Buffer.from(res.dataBase64 || '', 'base64'))
        if (pending.chunks.size >= pending.totalChunks) {
          const ordered: Buffer[] = []
          for (let i = 0; i < pending.totalChunks; i++) {
            const c = pending.chunks.get(i)
            if (c) ordered.push(c)
          }
          const bytes = Buffer.concat(ordered)
          if (bytes.length !== pending.size || crypto.createHash('sha256').update(bytes).digest('hex') !== pending.hash) {
            pendingPdfAssembly.delete(key)
            throw new Error('PDF changed or was corrupted during transfer. Retry loading it.')
          }
          setPdfCache(key, {
            hash: pending.hash,
            size: pending.size,
            mtimeMs: pending.mtimeMs,
            pdfPath: pending.pdfPath,
            isShadow: pending.isShadow,
            bytes,
            checkedAt: Date.now()
          })
          pendingPdfAssembly.delete(key)
        }
      }
      return res
    }
    const chunkSize = Math.min(
      LOCAL_PDF_CHUNK_SIZE,
      Math.max(16_384, Number(req.chunkSize) || LOCAL_PDF_CHUNK_SIZE)
    )
    const stem = getTargetStem(target)
    let pdfPath = path.join(workDir, `${stem}.pdf`)
    try {
      await fsp.access(pdfPath)
    } catch {
      pdfPath = path.join(projectDir, `${stem}.pdf`)
    }
    const st = await fsp.stat(pdfPath)
    const offset = index * chunkSize
    if (offset >= st.size) {
      return { index, dataBase64: '', byteLength: 0 }
    }
    const len = Math.min(chunkSize, st.size - offset)
    const fh = await fsp.open(pdfPath, 'r')
    try {
      const buf = Buffer.alloc(len)
      const { bytesRead } = await fh.read(buf, 0, len, offset)
      return {
        index,
        dataBase64: buf.subarray(0, bytesRead).toString('base64'),
        byteLength: bytesRead
      }
    } finally {
      await fh.close()
    }
  })

  orca.panels.handle('synctex.edit', async (input): Promise<SyncEditResult> => {
    const req = (input || {}) as {
      projectDir?: string
      target?: string
      page?: number
      xPt?: number
      yPt?: number
    }
    const projectDir = req.projectDir || activeProjectDir
    const target = req.target || activeTarget
    if (!projectDir || !target || !req.page) {
      return { found: false, path: null, relPath: null, line: null, column: null }
    }
    const { workDir } = getWorkDirFor(projectDir, target)
    const settings = await readPluginSettings(orca)
    if (isRemoteReady()) {
      return await remoteBridge!.call<SyncEditResult>(activeWorkspaceId!, 'synctexEdit', {
        projectDir,
        workDir,
        target,
        page: Number(req.page),
        xPt: Number(req.xPt) || 0,
        yPt: Number(req.yPt) || 0,
        customBinDir: settings.texBinDir || ''
      })
    }
    return await syncPdfToTex({
      projectDir,
      workDir,
      target,
      page: Number(req.page),
      xPt: Number(req.xPt) || 0,
      yPt: Number(req.yPt) || 0,
      customBinDir: settings.texBinDir || undefined
    })
  })

  orca.panels.handle('synctex.view', async (input): Promise<SyncViewResult> => {
    const req = (input || {}) as {
      projectDir?: string
      target?: string
      relFile?: string
      line?: number
      column?: number
    }
    const projectDir = req.projectDir || activeProjectDir
    const target = req.target || activeTarget
    if (!projectDir || !target || !req.relFile || !req.line) {
      return { found: false, page: null, x: null, y: null, w: null, h: null }
    }
    const { workDir } = getWorkDirFor(projectDir, target)
    const settings = await readPluginSettings(orca)
    if (isRemoteReady()) {
      return await remoteBridge!.call<SyncViewResult>(activeWorkspaceId!, 'synctexView', {
        projectDir,
        workDir,
        target,
        relFile: req.relFile,
        line: Number(req.line),
        column: Number(req.column) || 1,
        customBinDir: settings.texBinDir || ''
      })
    }
    return await syncTexToPdf({
      projectDir,
      workDir,
      target,
      relFile: req.relFile,
      line: Number(req.line),
      column: Number(req.column) || 1,
      customBinDir: settings.texBinDir || undefined
    })
  })

  // --- Notes / Highlights (.texnote compatible) ---

  orca.panels.handle('notes.list', async (input) => {
    const req = (input || {}) as { projectDir?: string; target?: string; force?: boolean }
    const projectDir = req.projectDir || activeProjectDir
    const target = req.target || activeTarget
    if (!projectDir || !target) return { notes: [], mdPath: null, relMdPath: null }
    return await readNotesAny(projectDir, target, { force: Boolean(req.force) })
  })

  orca.panels.handle('notes.add', async (input) => {
    const req = (input || {}) as {
      projectDir?: string
      target?: string
      id?: string
      page: number
      quote: string
      rects: NormRect[]
      comment: string
      color?: HighlightColor
      kind?: 'text' | 'box'
      source?: NoteSource | null
      pdfHash?: string | null
    }
    const projectDir = req.projectDir || activeProjectDir
    const target = req.target || activeTarget
    if (!projectDir || !target) {
      const err = new Error('projectDir and target are required') as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    const now = new Date().toISOString()
    const rects = Array.isArray(req.rects) ? req.rects : []
    const page = Math.max(1, Number(req.page) || 1)
    const note: TexNote = {
      id: typeof req.id === 'string' && req.id ? req.id : generateNoteId(),
      page,
      quote: req.quote || '',
      rects,
      highlights: rects.length > 0 ? [{ page, rects }] : [],
      comment: req.comment || '',
      color: req.color || 'yellow',
      kind: req.kind || 'text',
      source: req.source ?? null,
      status: 'open',
      createdAt: now,
      updatedAt: now,
      ...(req.pdfHash ? { anchorPdf: req.pdfHash } : {})
    }
    const key = makeKey(projectDir, target)
    if (isRemoteReady()) {
      const res = await notesBridge!.call<{ note: TexNote; relMdPath: string; mdPath: string }>(
        activeWorkspaceId!,
        'notesAdd',
        { projectDir, target, note }
      )
      const cached = notesCache.get(key)
      const nextNotes = cached ? [...cached.notes, note] : (await readNotesAny(projectDir, target, { force: true })).notes
      notesCache.set(key, { notes: nextNotes, relMdPath: res.relMdPath, mdPath: res.mdPath, ts: Date.now() })
      orca.panels.post('notes.changed', { projectDir, target, notes: nextNotes })
      return { note, notes: nextNotes, relMdPath: res.relMdPath }
    }
    const { notes } = await readNotesAny(projectDir, target)
    const nextNotes = [...notes, note]
    const written = await writeNotesAny(projectDir, target, nextNotes)
    orca.panels.post('notes.changed', { projectDir, target, notes: nextNotes })
    return { note, notes: nextNotes, relMdPath: written.relMdPath }
  })

  orca.panels.handle('notes.update', async (input) => {
    const req = (input || {}) as {
      projectDir?: string
      target?: string
      id: string
      comment?: string
      color?: HighlightColor
      status?: 'open' | 'resolved'
      quote?: string
    }
    const projectDir = req.projectDir || activeProjectDir
    const target = req.target || activeTarget
    if (!projectDir || !target || !req.id) {
      const err = new Error('projectDir, target, and id are required') as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    const now = new Date().toISOString()
    const patch: Record<string, unknown> = {
      ...(typeof req.comment === 'string' ? { comment: req.comment } : {}),
      ...(req.color ? { color: req.color } : {}),
      ...(req.status ? { status: req.status } : {}),
      ...(typeof req.quote === 'string' ? { quote: req.quote } : {}),
      updatedAt: now
    }
    const key = makeKey(projectDir, target)
    if (isRemoteReady()) {
      const res = await notesBridge!.call<{ note: TexNote | null; relMdPath: string; mdPath: string }>(
        activeWorkspaceId!,
        'notesUpdate',
        { projectDir, target, id: req.id, patch }
      )
      const cached = notesCache.get(key)
      let nextNotes: TexNote[]
      if (cached) {
        nextNotes = cached.notes.map((n) => (n.id === req.id ? { ...n, ...patch } as TexNote : n))
      } else {
        nextNotes = (await readNotesAny(projectDir, target, { force: true })).notes
      }
      notesCache.set(key, { notes: nextNotes, relMdPath: res.relMdPath, mdPath: res.mdPath, ts: Date.now() })
      orca.panels.post('notes.changed', { projectDir, target, notes: nextNotes })
      return { note: res.note, notes: nextNotes, relMdPath: res.relMdPath }
    }
    const { notes } = await readNotesAny(projectDir, target)
    let updatedNote: TexNote | null = null
    const nextNotes = notes.map((n) => {
      if (n.id !== req.id) return n
      updatedNote = { ...n, ...patch } as TexNote
      return updatedNote
    })
    const written = await writeNotesAny(projectDir, target, nextNotes)
    orca.panels.post('notes.changed', { projectDir, target, notes: nextNotes })
    return { note: updatedNote, notes: nextNotes, relMdPath: written.relMdPath }
  })

  orca.panels.handle('notes.delete', async (input) => {
    const req = (input || {}) as { projectDir?: string; target?: string; id: string }
    const projectDir = req.projectDir || activeProjectDir
    const target = req.target || activeTarget
    if (!projectDir || !target || !req.id) {
      const err = new Error('projectDir, target, and id are required') as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    const key = makeKey(projectDir, target)
    if (isRemoteReady()) {
      const res = await notesBridge!.call<{ deleted: boolean; relMdPath: string; mdPath: string }>(
        activeWorkspaceId!,
        'notesDelete',
        { projectDir, target, id: req.id }
      )
      const cached = notesCache.get(key)
      const nextNotes = cached
        ? cached.notes.filter((n) => n.id !== req.id)
        : (await readNotesAny(projectDir, target, { force: true })).notes
      notesCache.set(key, { notes: nextNotes, relMdPath: res.relMdPath, mdPath: res.mdPath, ts: Date.now() })
      orca.panels.post('notes.changed', { projectDir, target, notes: nextNotes })
      return { notes: nextNotes, relMdPath: res.relMdPath }
    }
    const { notes } = await readNotesAny(projectDir, target)
    const nextNotes = notes.filter((n) => n.id !== req.id)
    const written = await writeNotesAny(projectDir, target, nextNotes)
    orca.panels.post('notes.changed', { projectDir, target, notes: nextNotes })
    return { notes: nextNotes, relMdPath: written.relMdPath }
  })

  // --- AI CLI Session Bridge ---

  orca.panels.handle('agents.refresh', async () => {
    const agents = await listLiveAgentsAndTerminals(orca, activeWorkspaceId)
    return { agents }
  })

  orca.panels.handle('ai.previewPrompt', async (input) => {
    const req = (input || {}) as {
      projectDir?: string
      target?: string
      noteIds?: string[]
      style?: 'inline' | 'pointer'
      instruction?: string
    }
    const projectDir = req.projectDir || activeProjectDir
    const target = req.target || activeTarget
    if (!projectDir || !target) return { prompt: '', count: 0 }
    const { notes: allNotes } = await readNotesAny(projectDir, target)
    const selectedNotes =
      req.noteIds && req.noteIds.length > 0
        ? allNotes.filter((n) => req.noteIds!.includes(n.id))
        : allNotes.filter((n) => n.status === 'open')
    const settings = await readPluginSettings(orca)
    const prompt = formatNotesForAi({
      workspacePath: activeWorkspacePath,
      projectDir,
      target,
      allNotes,
      selectedNotes,
      style: req.style || settings.defaultPromptStyle,
      instruction: req.instruction
    })
    return { prompt, count: selectedNotes.length }
  })

  orca.panels.handle('ai.sendNotes', async (input) => {
    const req = (input || {}) as {
      projectDir?: string
      target?: string
      noteIds?: string[]
      terminalId: string
      mode?: 'insert' | 'submit'
      style?: 'inline' | 'pointer'
      instruction?: string
      focusTerminal?: boolean
    }
    const projectDir = req.projectDir || activeProjectDir
    const target = req.target || activeTarget
    if (!projectDir || !target || !req.terminalId) {
      const err = new Error('projectDir, target, and terminalId are required') as Error & {
        code?: string
      }
      err.code = 'invalid_params'
      throw err
    }

    const { notes: allNotes } = await readNotesAny(projectDir, target)
    const selectedNotes =
      req.noteIds && req.noteIds.length > 0
        ? allNotes.filter((n) => req.noteIds!.includes(n.id))
        : allNotes.filter((n) => n.status === 'open')
    if (selectedNotes.length === 0) {
      return { sent: false, reason: 'No matching comments to send' }
    }

    const settings = await readPluginSettings(orca)
    const mode = req.mode || settings.defaultSendMode
    const style = req.style || settings.defaultPromptStyle
    const prompt = formatNotesForAi({
      workspacePath: activeWorkspacePath,
      projectDir,
      target,
      allNotes,
      selectedNotes,
      style,
      instruction: req.instruction
    })

    const sendRes = await sendTextAny(
      orca,
      activeWorkspaceId,
      req.terminalId,
      prompt,
      mode === 'submit'
    )

    if (req.focusTerminal !== false) {
      try {
        await orca.host.call('terminal.focus', { terminalId: req.terminalId })
      } catch {
        // non-fatal
      }
    }

    const cachedAgents = activeWorkspaceId ? agentsCache.get(activeWorkspaceId)?.agents : undefined
    const agents = cachedAgents || (await listLiveAgentsAndTerminals(orca, activeWorkspaceId))
    const targetAgent = agents.find((a) => a.terminalId === req.terminalId)
    const sentIdSet = new Set(selectedNotes.map((n) => n.id))
    const now = new Date().toISOString()
    const sentRecord = {
      agent: targetAgent?.agent || null,
      terminalId: req.terminalId,
      title: targetAgent?.title || null,
      at: now,
      mode
    }
    const updatedNotes = allNotes.map((n) =>
      sentIdSet.has(n.id) ? appendSentRecord(n, sentRecord) : n
    )
    const key = makeKey(projectDir, target)
    if (isRemoteReady()) {
      const res = await notesBridge!.call<{ relMdPath: string; mdPath: string }>(
        activeWorkspaceId!,
        'notesAppendSent',
        { projectDir, target, noteIds: Array.from(sentIdSet), record: sentRecord }
      )
      notesCache.set(key, { notes: updatedNotes, relMdPath: res.relMdPath, mdPath: res.mdPath, ts: Date.now() })
    } else {
      await writeNotesAny(projectDir, target, updatedNotes)
    }
    orca.panels.post('notes.changed', { projectDir, target, notes: updatedNotes })

    try {
      await orca.host.call('notifications.show', {
        title: 'TeX Studio',
        body:
          mode === 'submit'
            ? `Sent ${selectedNotes.length} comment(s) to ${targetAgent?.title || 'AI session'}`
            : `Inserted ${selectedNotes.length} comment(s) into ${targetAgent?.title || 'AI session'} prompt`
      })
    } catch {
      // ignore
    }

    return {
      sent: sendRes.accepted,
      count: selectedNotes.length,
      mode,
      prompt,
      notes: updatedNotes
    }
  })

  orca.panels.handle('ai.launchWithNotes', async (input) => {
    const req = (input || {}) as {
      projectDir?: string
      target?: string
      noteIds?: string[]
      agent: string
      style?: 'inline' | 'pointer'
      instruction?: string
    }
    const projectDir = req.projectDir || activeProjectDir
    const target = req.target || activeTarget
    if (!activeWorkspaceId || !projectDir || !target || !req.agent) {
      const err = new Error('workspaceId, projectDir, target, and agent are required') as Error & {
        code?: string
      }
      err.code = 'invalid_params'
      throw err
    }

    const { notes: allNotes } = await readNotesAny(projectDir, target)
    const selectedNotes =
      req.noteIds && req.noteIds.length > 0
        ? allNotes.filter((n) => req.noteIds!.includes(n.id))
        : allNotes.filter((n) => n.status === 'open')
    if (selectedNotes.length === 0) {
      return { launched: false, reason: 'No matching comments to send' }
    }

    const settings = await readPluginSettings(orca)
    const prompt = formatNotesForAi({
      workspacePath: activeWorkspacePath,
      projectDir,
      target,
      allNotes,
      selectedNotes,
      style: req.style || settings.defaultPromptStyle,
      instruction: req.instruction
    })

    const launched = await launchAgentAny(orca, activeWorkspaceId, req.agent, prompt)

    const sentIdSet = new Set(selectedNotes.map((n) => n.id))
    const now = new Date().toISOString()
    const launchRecord = {
      agent: req.agent,
      terminalId: launched.terminalId,
      title: req.agent,
      at: now,
      mode: 'launch' as const
    }
    const updatedNotes = allNotes.map((n) =>
      sentIdSet.has(n.id) ? appendSentRecord(n, launchRecord) : n
    )
    const key = makeKey(projectDir, target)
    if (isRemoteReady()) {
      const res = await notesBridge!.call<{ relMdPath: string; mdPath: string }>(
        activeWorkspaceId!,
        'notesAppendSent',
        { projectDir, target, noteIds: Array.from(sentIdSet), record: launchRecord }
      )
      notesCache.set(key, { notes: updatedNotes, relMdPath: res.relMdPath, mdPath: res.mdPath, ts: Date.now() })
    } else {
      await writeNotesAny(projectDir, target, updatedNotes)
    }
    orca.panels.post('notes.changed', { projectDir, target, notes: updatedNotes })

    return {
      launched: true,
      terminalId: launched.terminalId,
      count: selectedNotes.length,
      notes: updatedNotes
    }
  })

  // --- Commands ---

  orca.commands.register('tex-studio.compile', async () => {
    await refreshWorkspaceInfo(orca)
    if (!activeProjectDir || !activeTarget) {
      return 'No LaTeX project found in the active workspace.'
    }
    const res = await runAndBroadcastCompile(orca, {
      projectDir: activeProjectDir,
      target: activeTarget,
      overlay: null
    })
    return res.ok
      ? `Compiled ${res.target} with ${res.engine} in ${(res.durationMs / 1000).toFixed(1)}s.`
      : `Compile failed (${res.target}): ${res.error || 'see log'}`
  })

  orca.commands.register('tex-studio.sendOpenNotes', async () => {
    await refreshWorkspaceInfo(orca)
    if (!activeProjectDir || !activeTarget) {
      return 'No active LaTeX project found.'
    }
    const agents = await listLiveAgentsAndTerminals(orca, activeWorkspaceId)
    const preferred =
      agents.find((a) => a.isAgent && a.state === 'waiting') ||
      agents.find((a) => a.isAgent) ||
      agents[0]
    if (!preferred) {
      return 'No running AI CLI session or terminal found in this workspace.'
    }
    const { notes: allNotes } = await readNotesAny(activeProjectDir, activeTarget)
    const openNotes = allNotes.filter((n) => n.status === 'open')
    if (openNotes.length === 0) {
      return 'No open comments to send.'
    }
    const settings = await readPluginSettings(orca)
    const prompt = formatNotesForAi({
      workspacePath: activeWorkspacePath,
      projectDir: activeProjectDir,
      target: activeTarget,
      allNotes,
      selectedNotes: openNotes,
      style: settings.defaultPromptStyle
    })
    await sendTextAny(
      orca,
      activeWorkspaceId,
      preferred.terminalId,
      prompt,
      settings.defaultSendMode === 'submit'
    )
    try {
      await orca.host.call('terminal.focus', { terminalId: preferred.terminalId })
    } catch {
      // ignore
    }
    return `Sent ${openNotes.length} open comment(s) to ${preferred.title} (${settings.defaultSendMode}).`
  })

  // Workspace info is loaded lazily on first state.get / command / workspace.changed
}

export async function deactivate(): Promise<void> {
  stopProjectWatchers()
  latestWorkDirByKey.clear()
  pdfBytesCache.clear()
  pendingPdfAssembly.clear()
  notesCache.clear()
  treeCache.clear()
  docMatchCache.clear()
  agentsCache.clear()
  agentsRefreshInFlight = null
  manualWorkspaceOverrideId = null
  cachedProjects = []
  activeProjectDir = null
  activeTarget = null
  if (notesBridge) {
    await notesBridge.dispose()
    notesBridge = null
  }
  if (remoteBridge) {
    await remoteBridge.dispose()
    remoteBridge = null
  }
}
