import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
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
  HighlightColor,
  LiveAgentSession,
  NormRect,
  NoteSource,
  PdfMeta,
  TexNote,
  TexProject,
  WorkspaceState
} from './protocol'
import {
  appendSentRecord,
  formatNotesForAi,
  generateNoteId,
  getNotesPaths,
  getTargetStem,
  readNotes,
  writeNotes,
  writeSavedTarget
} from './texnote'

const PDF_CHUNK_SIZE = 524_288 // 512 KiB -> ~699 KB base64 JSON, well under 1 MiB RPC cap

type ActiveSelection = {
  projectDir: string
  target: string
}

let activeWorkspaceId: string | null = null
let activeWorkspaceName: string | null = null
let activeWorkspacePath: string | null = null
let activeBranch: string | null = null
let cachedProjects: TexProject[] = []
let activeProjectDir: string | null = null
let activeTarget: string | null = null
const latestWorkDirByKey = new Map<string, { workDir: string; isShadow: boolean }>()

let watchedDir: string | null = null
let fsWatchers: fs.FSWatcher[] = []
let watchDebounceTimer: ReturnType<typeof setTimeout> | null = null
let lastSelfWriteTs = 0

function makeKey(projectDir: string, target: string): string {
  return `${projectDir}::${target}`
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

  return sessions
}

async function refreshWorkspaceInfo(orca: OrcaWorkerApi): Promise<void> {
  try {
    const ctx = await orca.host.call('workspace.readContext', {})
    const listRes = await orca.host.call('workspace.list', {})
    const workspaces = listRes.workspaces || []

    let matched = ctx?.workspaceId
      ? workspaces.find((w) => w.id === ctx.workspaceId)
      : undefined
    if (!matched && ctx?.displayName) {
      matched = workspaces.find((w) => w.name === ctx.displayName)
    }
    if (!matched && workspaces.length > 0) {
      matched = workspaces.find((w) => !w.hostId || w.hostId === 'local') || workspaces[0]
    }

    const prevPath = activeWorkspacePath
    activeWorkspaceId = ctx?.workspaceId || matched?.id || null
    activeWorkspaceName = ctx?.displayName || matched?.name || null
    activeWorkspacePath = matched?.path || null
    activeBranch = ctx?.branch || matched?.branch || null

    if (activeWorkspacePath && (activeWorkspacePath !== prevPath || cachedProjects.length === 0)) {
      cachedProjects = await discoverTexProjects(activeWorkspacePath)
      await restoreActiveSelection(orca)
    } else if (!activeWorkspacePath) {
      cachedProjects = []
      activeProjectDir = null
      activeTarget = null
    }
  } catch (err) {
    orca.log(`refreshWorkspaceInfo failed: ${err instanceof Error ? err.message : String(err)}`)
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

  setupProjectWatchers(orca, activeProjectDir)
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
    await writeSavedTarget(projectDir, target)
  } catch {
    // ignore
  }
  setupProjectWatchers(orca, projectDir)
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

  const result = await compileTexTarget({
    projectDir,
    target,
    configuredEngine: chosenEngine,
    customBinDir: settings.texBinDir || undefined,
    overlay: overlay ?? null
  })

  if (result.hasPdf) {
    latestWorkDirByKey.set(makeKey(projectDir, target), {
      workDir: result.workDir,
      isShadow: result.isShadow
    })
  }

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

async function buildWorkspaceState(orca: OrcaWorkerApi): Promise<WorkspaceState> {
  await refreshWorkspaceInfo(orca)
  const [agents, settings] = await Promise.all([
    listLiveAgentsAndTerminals(orca, activeWorkspaceId),
    readPluginSettings(orca)
  ])
  return {
    workspaceId: activeWorkspaceId,
    workspaceName: activeWorkspaceName,
    workspacePath: activeWorkspacePath,
    branch: activeBranch,
    projects: cachedProjects,
    activeProjectDir,
    activeTarget,
    agents,
    settings
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.log('TeX Studio worker activated')

  // Subscribe to workspace and agent events
  orca.events.on('workspace.changed', async () => {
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
    const savedPath = path.resolve(event.path)
    const matched = cachedProjects.find(
      (p) => savedPath === p.projectDir || savedPath.startsWith(p.projectDir + path.sep)
    )
    if (matched) {
      // Schedule async compile after Orca completes the disk write
      scheduleAutoCompile(orca, matched.projectDir)
    }
  })

  // --- Panel & Custom Editor RPC Handlers ---

  orca.panels.handle('state.get', async (input) => {
    const req = (input || {}) as { rescan?: boolean }
    if (req.rescan) cachedProjects = []
    return await buildWorkspaceState(orca)
  })

  orca.panels.handle('state.selectProject', async (input) => {
    const req = (input || {}) as { projectDir?: string; target?: string }
    if (!req.projectDir) {
      const err = new Error('projectDir is required') as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    const proj = cachedProjects.find((p) => p.projectDir === req.projectDir)
    const chosenTarget =
      req.target || (proj ? proj.defaultTarget : 'main.tex')
    await saveActiveSelection(orca, req.projectDir, chosenTarget)
    const state = await buildWorkspaceState(orca)
    orca.panels.post('workspace.updated', state)
    return state
  })

  orca.panels.handle('tex.matchDocument', async (input) => {
    const req = (input || {}) as { text?: string }
    if (typeof req.text !== 'string') return { matched: false }
    if (cachedProjects.length === 0) await refreshWorkspaceInfo(orca)
    const hit = await matchTexDocument(cachedProjects, req.text)
    if (!hit) return { matched: false }
    await saveActiveSelection(orca, hit.projectDir, hit.target)
    return { matched: true, ...hit }
  })

  orca.panels.handle('tex.readFile', async (input) => {
    const req = (input || {}) as { projectDir?: string; relPath?: string }
    if (!req.projectDir || !req.relPath) {
      const err = new Error('projectDir and relPath are required') as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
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
    }
    if (!req.projectDir || !req.relPath || typeof req.content !== 'string') {
      const err = new Error('projectDir, relPath, and content are required') as Error & {
        code?: string
      }
      err.code = 'invalid_params'
      throw err
    }
    const full = assertInside(req.projectDir, req.relPath)
    lastSelfWriteTs = Date.now()
    await fsp.writeFile(full, req.content, 'utf8')
    const st = await fsp.stat(full)
    let compileResult = null
    if (req.compile) {
      const target = req.target || activeTarget || 'main.tex'
      compileResult = await runAndBroadcastCompile(orca, {
        projectDir: req.projectDir,
        target,
        overlay: null
      })
    }
    return { ok: true, mtimeMs: st.mtimeMs, compileResult }
  })

  orca.panels.handle('tex.openInEditor', async (input) => {
    const req = (input || {}) as { projectDir?: string; relPath?: string }
    if (!activeWorkspaceId || !activeWorkspacePath || !req.projectDir || !req.relPath) {
      return { opened: false }
    }
    const full = assertInside(req.projectDir, req.relPath)
    const wsRel = path.relative(activeWorkspacePath, full).replace(/\\/g, '/')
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
    const req = (input || {}) as { projectDir?: string; target?: string }
    const projectDir = req.projectDir || activeProjectDir
    const target = req.target || activeTarget
    if (!projectDir || !target) {
      return {
        exists: false,
        projectDir: '',
        target: '',
        pdfPath: null,
        size: 0,
        mtimeMs: 0,
        hash: null,
        chunkSize: PDF_CHUNK_SIZE,
        totalChunks: 0,
        isShadow: false
      }
    }
    const { workDir, isShadow } = getWorkDirFor(projectDir, target)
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
      chunkSize: PDF_CHUNK_SIZE,
      totalChunks: info.exists ? Math.ceil(info.size / PDF_CHUNK_SIZE) : 0,
      isShadow: usedShadow
    }
  })

  orca.panels.handle('pdf.chunk', async (input) => {
    const req = (input || {}) as {
      projectDir?: string
      target?: string
      index?: number
      chunkSize?: number
    }
    const projectDir = req.projectDir || activeProjectDir
    const target = req.target || activeTarget
    const index = Math.max(0, Number(req.index) || 0)
    const chunkSize = Math.min(PDF_CHUNK_SIZE, Math.max(16_384, Number(req.chunkSize) || PDF_CHUNK_SIZE))
    if (!projectDir || !target) {
      const err = new Error('projectDir and target are required') as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    const { workDir } = getWorkDirFor(projectDir, target)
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

  orca.panels.handle('synctex.edit', async (input) => {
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

  orca.panels.handle('synctex.view', async (input) => {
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
    const req = (input || {}) as { projectDir?: string; target?: string }
    const projectDir = req.projectDir || activeProjectDir
    const target = req.target || activeTarget
    if (!projectDir || !target) return { notes: [], mdPath: null, relMdPath: null }
    const notes = await readNotes(projectDir, target)
    const paths = getNotesPaths(projectDir, target)
    return { notes, mdPath: paths.mdPath, relMdPath: paths.relMdPath }
  })

  orca.panels.handle('notes.add', async (input) => {
    const req = (input || {}) as {
      projectDir?: string
      target?: string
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
    const notes = await readNotes(projectDir, target)
    const now = new Date().toISOString()
    const rects = Array.isArray(req.rects) ? req.rects : []
    const page = Math.max(1, Number(req.page) || 1)
    const note: TexNote = {
      id: generateNoteId(),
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
    const nextNotes = [...notes, note]
    const written = await writeNotes(projectDir, target, nextNotes)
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
    const notes = await readNotes(projectDir, target)
    const now = new Date().toISOString()
    let updatedNote: TexNote | null = null
    const nextNotes = notes.map((n) => {
      if (n.id !== req.id) return n
      updatedNote = {
        ...n,
        ...(typeof req.comment === 'string' ? { comment: req.comment } : {}),
        ...(req.color ? { color: req.color } : {}),
        ...(req.status ? { status: req.status } : {}),
        ...(typeof req.quote === 'string' ? { quote: req.quote } : {}),
        updatedAt: now
      }
      return updatedNote
    })
    const written = await writeNotes(projectDir, target, nextNotes)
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
    const notes = await readNotes(projectDir, target)
    const nextNotes = notes.filter((n) => n.id !== req.id)
    const written = await writeNotes(projectDir, target, nextNotes)
    orca.panels.post('notes.changed', { projectDir, target, notes: nextNotes })
    return { notes: nextNotes, relMdPath: written.relMdPath }
  })

  // --- AI CLI Session Bridge (Codex, AGY, Claude, etc.) ---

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
    const allNotes = await readNotes(projectDir, target)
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

    const allNotes = await readNotes(projectDir, target)
    const selectedNotes =
      req.noteIds && req.noteIds.length > 0
        ? allNotes.filter((n) => req.noteIds!.includes(n.id))
        : allNotes.filter((n) => n.status === 'open')
    if (selectedNotes.length === 0) {
      return { sent: false, reason: 'No matching comments to send' }
    }

    // Ensure .texnote/notes.md & notes.json are freshly synced on disk first
    await writeNotes(projectDir, target, allNotes)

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

    const sendRes = await orca.host.call('terminal.sendText', {
      terminalId: req.terminalId,
      text: prompt,
      enter: mode === 'submit'
    })

    if (req.focusTerminal !== false) {
      try {
        await orca.host.call('terminal.focus', { terminalId: req.terminalId })
      } catch {
        // non-fatal
      }
    }

    const agents = await listLiveAgentsAndTerminals(orca, activeWorkspaceId)
    const targetAgent = agents.find((a) => a.terminalId === req.terminalId)
    const sentIdSet = new Set(selectedNotes.map((n) => n.id))
    const now = new Date().toISOString()
    const updatedNotes = allNotes.map((n) =>
      sentIdSet.has(n.id)
        ? appendSentRecord(n, {
            agent: targetAgent?.agent || null,
            terminalId: req.terminalId,
            title: targetAgent?.title || null,
            at: now,
            mode
          })
        : n
    )
    await writeNotes(projectDir, target, updatedNotes)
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
      // ignore notification failure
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

    const allNotes = await readNotes(projectDir, target)
    const selectedNotes =
      req.noteIds && req.noteIds.length > 0
        ? allNotes.filter((n) => req.noteIds!.includes(n.id))
        : allNotes.filter((n) => n.status === 'open')
    if (selectedNotes.length === 0) {
      return { launched: false, reason: 'No matching comments to send' }
    }

    await writeNotes(projectDir, target, allNotes)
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

    const launched = await orca.host.call('agent.launch', {
      workspaceId: activeWorkspaceId,
      agent: req.agent,
      prompt
    })

    const sentIdSet = new Set(selectedNotes.map((n) => n.id))
    const now = new Date().toISOString()
    const updatedNotes = allNotes.map((n) =>
      sentIdSet.has(n.id)
        ? appendSentRecord(n, {
            agent: req.agent,
            terminalId: launched.terminalId,
            title: req.agent,
            at: now,
            mode: 'launch'
          })
        : n
    )
    await writeNotes(projectDir, target, updatedNotes)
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
    const allNotes = await readNotes(activeProjectDir, activeTarget)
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
    await orca.host.call('terminal.sendText', {
      terminalId: preferred.terminalId,
      text: prompt,
      enter: settings.defaultSendMode === 'submit'
    })
    try {
      await orca.host.call('terminal.focus', { terminalId: preferred.terminalId })
    } catch {
      // ignore
    }
    return `Sent ${openNotes.length} open comment(s) to ${preferred.title} (${settings.defaultSendMode}).`
  })

  // Initial background workspace scan
  void refreshWorkspaceInfo(orca)
}

export function deactivate(): void {
  stopProjectWatchers()
  latestWorkDirByKey.clear()
}
