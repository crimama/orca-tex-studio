import { PdfPreviewView } from './pdf-view.mjs'
import { startTexDocumentSession } from './sync.ts'
import { TexCodeEditor } from './tex-editor.mjs'

const MODE = document.body.dataset.mode === 'editor' ? 'editor' : 'panel'
const COLORS = ['yellow', 'green', 'blue', 'pink', 'orange']

const state = {
  workspace: null,
  projectDir: null,
  target: null,
  activeRelFile: null,
  engine: 'auto',
  livePreview: true,
  sendMode: 'insert',
  promptStyle: 'inline',
  defaultColor: 'yellow',
  notes: [],
  relMdPath: '.texnote/notes.md',
  noteFilter: 'open', // 'open' | 'resolved' | 'all'
  selectedNoteId: null,
  checkedNoteIds: new Set(),
  editingNoteId: null,
  agents: [],
  selectedTerminalId: '',
  compiling: false,
  lastCompile: null,
  pdfHash: null,
  pageInfo: { currentPage: 0, totalPages: 0, zoom: 115 },
  boxMode: false,
  panelTab: 'pdf', // 'pdf' | 'notes' | 'tex' | 'log' (panel mode)
  showNotesDrawer: true, // editor mode
  showLogView: false, // editor mode
  pendingSelection: null,
  popoverColor: 'yellow',
  popoverSource: null,
  docSession: null,
  quickTexDirty: false
}

let liveCompileTimer = null
let toastTimer = null
let texEditor = null
let pdfView = null
const refs = {}

function showToast(msg, durationMs = 2600) {
  let el = document.getElementById('ts-toast')
  if (!el) {
    el = document.createElement('div')
    el.id = 'ts-toast'
    el.className = 'toast'
    document.body.append(el)
  }
  el.textContent = msg
  el.classList.remove('hidden')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => el.classList.add('hidden'), durationMs)
}

function base64ToUint8Array(b64) {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function getActiveProject() {
  const projects = state.workspace?.projects || []
  return projects.find((p) => p.projectDir === state.projectDir) || null
}

function formatAgentLabel(a) {
  const stateIcon =
    a.state === 'waiting'
      ? '●'
      : a.state === 'working'
        ? '◐'
        : a.state === 'blocked'
          ? '!'
          : a.state === 'done'
            ? '✓'
            : '▸'
  const kind = a.agent ? `[${a.agent}] ` : '[term] '
  return `${stateIcon} ${kind}${a.title}`
}

function relativeTimeShort(iso) {
  if (!iso) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000))
  if (diffSec < 60) return 'just now'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`
  return `${Math.floor(diffSec / 86400)}d ago`
}

function buildShell() {
  const root = document.getElementById('app')
  root.innerHTML = ''

  // Top toolbar
  const topbar = document.createElement('div')
  topbar.className = 'topbar'
  topbar.innerHTML = `
    <div class="topbar-group">
      <select id="sel-project" class="ts-select" title="TeX Project"></select>
      <select id="sel-target" class="ts-select" title="Root TeX Target"></select>
      <select id="sel-engine" class="ts-select" title="LaTeX Compiler" style="max-width:96px">
        <option value="auto">Auto</option>
        <option value="pdflatex">pdfLaTeX</option>
        <option value="lualatex">LuaLaTeX</option>
        <option value="xelatex">XeLaTeX</option>
        <option value="latexmk">latexmk</option>
      </select>
    </div>
    <div class="topbar-group">
      <button id="btn-compile" class="ts-btn primary" title="Compile LaTeX (Cmd/Ctrl+Shift+B)">▶ Compile</button>
      ${
        MODE === 'editor'
          ? `<button id="btn-live" class="ts-btn" title="Auto-compile preview while typing">Live</button>`
          : ''
      }
      <span id="compile-status" class="status-pill">Idle</span>
    </div>
    <div class="topbar-spacer"></div>
    <div class="topbar-group">
      ${
        MODE === 'editor'
          ? `
            <button id="btn-toggle-log" class="ts-btn sm">Log</button>
            <button id="btn-toggle-notes" class="ts-btn sm active">Notes <span id="notes-count-top" class="tab-badge">0</span></button>
          `
          : `<button id="btn-rescan" class="ts-btn sm" title="Rescan workspace for .tex projects">↻</button>`
      }
    </div>
  `
  root.append(topbar)

  // Panel mode tab bar
  if (MODE === 'panel') {
    const tabs = document.createElement('div')
    tabs.className = 'panel-tabs'
    tabs.innerHTML = `
      <button class="panel-tab active" data-tab="pdf">PDF</button>
      <button class="panel-tab" data-tab="notes">Notes & AI <span id="tab-notes-badge" class="tab-badge">0</span></button>
      <button class="panel-tab" data-tab="tex">Quick TeX</button>
      <button class="panel-tab" data-tab="log">Log <span id="tab-log-badge" class="tab-badge hidden">0</span></button>
    `
    root.append(tabs)
    refs.panelTabs = tabs
  }

  const mainBody = document.createElement('div')
  mainBody.className = 'main-body'
  root.append(mainBody)

  // --- Editor Pane ---
  const editorPane = document.createElement('div')
  editorPane.className = 'editor-pane'
  editorPane.innerHTML = `
    <div class="pane-subheader">
      ${
        MODE === 'panel'
          ? `<select id="sel-tex-file" class="ts-select" style="max-width:190px"></select>
             <button id="btn-save-tex" class="ts-btn sm primary">Save & Build</button>`
          : `<span id="editor-file-label" style="font-family:var(--ts-font-mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">Active .tex buffer</span>`
      }
      <span class="topbar-spacer"></span>
      <span id="cursor-pos">Ln 1, Col 1</span>
      <button id="btn-sync-pdf" class="ts-btn sm ghost" title="SyncTeX jump from cursor line to PDF">→ PDF</button>
    </div>
    <div id="tex-editor-mount" style="display:flex;flex:1;min-height:0;"></div>
  `

  // --- Split Resizer (Editor mode only) ---
  const resizer = document.createElement('div')
  resizer.className = 'split-resizer'

  // --- PDF Pane ---
  const pdfPane = document.createElement('div')
  pdfPane.className = 'pdf-pane'
  pdfPane.innerHTML = `
    <div class="pdf-toolbar">
      <button id="btn-zoom-out" class="ts-btn sm" title="Zoom out">−</button>
      <span id="zoom-label" style="min-width:40px;text-align:center;font-size:11px;">100%</span>
      <button id="btn-zoom-in" class="ts-btn sm" title="Zoom in">+</button>
      <button id="btn-zoom-fit" class="ts-btn sm" title="Fit width">Fit</button>
      <span id="page-label" style="font-size:11px;color:var(--ts-muted-fg);margin-left:4px;">0 / 0</span>
      <span class="topbar-spacer"></span>
      <button id="btn-box-mode" class="ts-btn sm" title="Drag box on figures/tables to highlight & comment">▢ Box</button>
      <span style="font-size:10.5px;color:var(--ts-muted-fg);" title="Select text to highlight/comment; Alt+Click for SyncTeX">Alt+Click: Sync</span>
    </div>
    <div id="pdf-scroll" class="pdf-scroll"></div>
  `

  // --- Notes & AI Bridge Drawer ---
  const notesDrawer = document.createElement('div')
  notesDrawer.className = 'notes-drawer'
  notesDrawer.innerHTML = `
    <div class="ai-bridge-box">
      <div class="ai-bridge-header">
        <span>AI CLI Bridge</span>
        <span id="notes-md-path" style="font-size:10.5px;font-weight:400;color:var(--ts-muted-fg);font-family:var(--ts-font-mono);">.texnote/notes.md</span>
      </div>
      <div class="ai-bridge-row">
        <select id="sel-agent" class="ts-select" title="Running AI CLI sessions & terminals"></select>
        <button id="btn-refresh-agents" class="ts-btn sm" title="Refresh running sessions">↻</button>
      </div>
      <div class="ai-bridge-row">
        <select id="sel-send-mode" class="ts-select" style="flex:0 1 auto;min-width:92px" title="Insert puts prompt in input box; Submit presses Enter">
          <option value="insert">Insert only</option>
          <option value="submit">Send & Run</option>
        </select>
        <select id="sel-prompt-style" class="ts-select" style="flex:0 1 auto;min-width:96px" title="Inline full text or pointer to .texnote/notes.md">
          <option value="inline">Inline full</option>
          <option value="pointer">File pointer</option>
        </select>
      </div>
      <div class="ai-bridge-row">
        <button id="btn-send-ai" class="ts-btn primary sm" style="flex:1">Send Open to AI</button>
        <button id="btn-copy-prompt" class="ts-btn sm" title="Copy formatted AI prompt">Copy</button>
        <select id="sel-launch-agent" class="ts-select" style="flex:0 1 auto;min-width:86px" title="Launch new AI session with open/selected comments">
          <option value="">+ Launch…</option>
          <option value="codex">Codex</option>
          <option value="antigravity">AGY</option>
          <option value="claude">Claude</option>
        </select>
      </div>
    </div>
    <div class="notes-filter-bar">
      <button class="ts-btn sm active" data-filter="open">Open</button>
      <button class="ts-btn sm" data-filter="resolved">Resolved</button>
      <button class="ts-btn sm" data-filter="all">All</button>
      <span class="topbar-spacer"></span>
      <button id="btn-clear-checks" class="ts-btn sm ghost hidden">Clear sel</button>
    </div>
    <div id="notes-list" class="notes-list"></div>
  `

  // --- Log / Diagnostics Pane ---
  const logPane = document.createElement('div')
  logPane.className = 'log-pane hidden'
  logPane.innerHTML = `
    <div class="pane-subheader">
      <span>Build Diagnostics & Log</span>
      <span class="topbar-spacer"></span>
      ${MODE === 'editor' ? `<button id="btn-close-log" class="ts-btn sm ghost">Close</button>` : ''}
    </div>
    <div id="diag-list" class="diag-list"></div>
    <pre id="log-pre" class="log-pre">No build log yet.</pre>
  `

  if (MODE === 'editor') {
    mainBody.append(editorPane, resizer, pdfPane, logPane, notesDrawer)
  } else {
    mainBody.append(pdfPane, notesDrawer, editorPane, logPane)
  }

  // Selection popover (hidden by default)
  const popover = document.createElement('div')
  popover.id = 'selection-popover'
  popover.className = 'selection-popover hidden'
  popover.innerHTML = `
    <div class="popover-row">
      <div id="popover-swatches" class="popover-row"></div>
      <span class="topbar-spacer"></span>
      <span id="popover-source" style="font-size:10.5px;font-family:var(--ts-font-mono);color:var(--ts-muted-fg);">SyncTeX…</span>
    </div>
    <div id="popover-quote" class="popover-quote"></div>
    <textarea id="popover-comment" class="ts-textarea" rows="3" placeholder="Add a comment for AI or yourself (leave empty for highlight only)…"></textarea>
    <div class="popover-row">
      <button id="btn-pop-highlight" class="ts-btn sm">Highlight</button>
      <button id="btn-pop-save" class="ts-btn sm primary">Save</button>
      <button id="btn-pop-send" class="ts-btn sm primary" title="Save comment and send immediately to selected AI CLI">Save & → AI</button>
      <span class="topbar-spacer"></span>
      <button id="btn-pop-cancel" class="ts-btn sm ghost">✕</button>
    </div>
  `
  document.body.append(popover)

  // Cache refs
  refs.selProject = document.getElementById('sel-project')
  refs.selTarget = document.getElementById('sel-target')
  refs.selEngine = document.getElementById('sel-engine')
  refs.btnCompile = document.getElementById('btn-compile')
  refs.btnLive = document.getElementById('btn-live')
  refs.compileStatus = document.getElementById('compile-status')
  refs.btnToggleLog = document.getElementById('btn-toggle-log')
  refs.btnToggleNotes = document.getElementById('btn-toggle-notes')
  refs.notesCountTop = document.getElementById('notes-count-top')
  refs.btnRescan = document.getElementById('btn-rescan')
  refs.editorPane = editorPane
  refs.resizer = resizer
  refs.pdfPane = pdfPane
  refs.notesDrawer = notesDrawer
  refs.logPane = logPane
  refs.selTexFile = document.getElementById('sel-tex-file')
  refs.btnSaveTex = document.getElementById('btn-save-tex')
  refs.editorFileLabel = document.getElementById('editor-file-label')
  refs.cursorPos = document.getElementById('cursor-pos')
  refs.btnSyncPdf = document.getElementById('btn-sync-pdf')
  refs.btnZoomOut = document.getElementById('btn-zoom-out')
  refs.btnZoomIn = document.getElementById('btn-zoom-in')
  refs.btnZoomFit = document.getElementById('btn-zoom-fit')
  refs.zoomLabel = document.getElementById('zoom-label')
  refs.pageLabel = document.getElementById('page-label')
  refs.btnBoxMode = document.getElementById('btn-box-mode')
  refs.pdfScroll = document.getElementById('pdf-scroll')
  refs.notesMdPath = document.getElementById('notes-md-path')
  refs.selAgent = document.getElementById('sel-agent')
  refs.btnRefreshAgents = document.getElementById('btn-refresh-agents')
  refs.selSendMode = document.getElementById('sel-send-mode')
  refs.selPromptStyle = document.getElementById('sel-prompt-style')
  refs.btnSendAi = document.getElementById('btn-send-ai')
  refs.btnCopyPrompt = document.getElementById('btn-copy-prompt')
  refs.selLaunchAgent = document.getElementById('sel-launch-agent')
  refs.btnClearChecks = document.getElementById('btn-clear-checks')
  refs.notesList = document.getElementById('notes-list')
  refs.diagList = document.getElementById('diag-list')
  refs.logPre = document.getElementById('log-pre')
  refs.btnCloseLog = document.getElementById('btn-close-log')
  refs.popover = popover
  refs.popoverSwatches = document.getElementById('popover-swatches')
  refs.popoverSource = document.getElementById('popover-source')
  refs.popoverQuote = document.getElementById('popover-quote')
  refs.popoverComment = document.getElementById('popover-comment')
  refs.btnPopHighlight = document.getElementById('btn-pop-highlight')
  refs.btnPopSave = document.getElementById('btn-pop-save')
  refs.btnPopSend = document.getElementById('btn-pop-send')
  refs.btnPopCancel = document.getElementById('btn-pop-cancel')
  refs.tabNotesBadge = document.getElementById('tab-notes-badge')
  refs.tabLogBadge = document.getElementById('tab-log-badge')

  // Mount TeX Editor
  texEditor = new TexCodeEditor(document.getElementById('tex-editor-mount'), {
    preventSaveDefault: MODE === 'panel',
    onChange: (nextVal) => {
      if (MODE === 'editor' && state.docSession) {
        state.docSession.change(nextVal)
        scheduleLivePreviewCompile(nextVal)
      } else if (MODE === 'panel') {
        state.quickTexDirty = true
        if (refs.btnSaveTex) refs.btnSaveTex.textContent = 'Save* & Build'
      }
    },
    onCursorChange: (line, col) => {
      refs.cursorPos.textContent = `Ln ${line}, Col ${col}`
    },
    onSaveShortcut: async (val) => {
      if (MODE === 'editor' && state.docSession) {
        await state.docSession.flush().catch(() => {})
      } else if (MODE === 'panel') {
        await saveQuickTexFile(val, true)
      }
    },
    onSyncToPdf: (line, col) => {
      void runSyncTexToPdf(line, col)
    }
  })

  // Mount PDF Viewer
  pdfView = new PdfPreviewView(refs.pdfScroll, {
    onCreateSelection: (sel) => openSelectionPopover(sel),
    onSelectNote: (noteId) => {
      state.selectedNoteId = noteId
      if (MODE === 'panel') switchPanelTab('notes')
      if (MODE === 'editor' && !state.showNotesDrawer) {
        state.showNotesDrawer = true
        applyLayoutVisibility()
      }
      renderNotesUI()
      pdfView.setNotes(state.notes, state.selectedNoteId)
      const card = refs.notesList.querySelector(`[data-note-id="${noteId}"]`)
      card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    },
    onSyncToSource: (pt) => void runSyncPdfToTex(pt),
    onPageInfoChange: (info) => {
      state.pageInfo = info
      refs.zoomLabel.textContent = `${info.zoom}%`
      refs.pageLabel.textContent =
        info.totalPages > 0 ? `${info.currentPage} / ${info.totalPages}` : '0 / 0'
    }
  })

  bindControls()
  applyLayoutVisibility()
}

function bindControls() {
  // Resizer (editor mode)
  if (MODE === 'editor') {
    let dragging = false
    refs.resizer.addEventListener('mousedown', (e) => {
      e.preventDefault()
      dragging = true
      refs.resizer.classList.add('dragging')
      const onMove = (ev) => {
        if (!dragging) return
        const totalW = refs.editorPane.parentElement.clientWidth
        const nextW = Math.max(240, Math.min(totalW - 320, ev.clientX))
        refs.editorPane.style.width = `${nextW}px`
      }
      const onUp = () => {
        dragging = false
        refs.resizer.classList.remove('dragging')
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
      }
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    })
  }

  refs.selProject.addEventListener('change', async () => {
    const dir = refs.selProject.value
    if (!dir) return
    await selectProject(dir, null)
  })

  refs.selTarget.addEventListener('change', async () => {
    const tgt = refs.selTarget.value
    if (!tgt || !state.projectDir) return
    await selectProject(state.projectDir, tgt)
  })

  refs.selEngine.addEventListener('change', () => {
    state.engine = refs.selEngine.value
  })

  refs.btnCompile.addEventListener('click', () => void triggerCompile({ shadow: false }))

  if (refs.btnLive) {
    refs.btnLive.addEventListener('click', () => {
      state.livePreview = !state.livePreview
      refs.btnLive.classList.toggle('active', state.livePreview)
    })
  }

  refs.compileStatus.addEventListener('click', () => {
    if (MODE === 'panel') {
      switchPanelTab('log')
    } else {
      state.showLogView = !state.showLogView
      applyLayoutVisibility()
    }
  })

  if (refs.btnToggleLog) {
    refs.btnToggleLog.addEventListener('click', () => {
      state.showLogView = !state.showLogView
      applyLayoutVisibility()
    })
  }
  if (refs.btnCloseLog) {
    refs.btnCloseLog.addEventListener('click', () => {
      state.showLogView = false
      applyLayoutVisibility()
    })
  }
  if (refs.btnToggleNotes) {
    refs.btnToggleNotes.addEventListener('click', () => {
      state.showNotesDrawer = !state.showNotesDrawer
      applyLayoutVisibility()
    })
  }
  if (refs.btnRescan) {
    refs.btnRescan.addEventListener('click', () => void loadInitialState({ rescan: true }))
  }

  if (refs.panelTabs) {
    refs.panelTabs.addEventListener('click', (e) => {
      const btn = e.target.closest('.panel-tab')
      if (!btn) return
      switchPanelTab(btn.dataset.tab)
    })
  }

  if (refs.selTexFile) {
    refs.selTexFile.addEventListener('change', () => {
      const rel = refs.selTexFile.value
      if (rel) void loadQuickTexFile(rel)
    })
  }
  if (refs.btnSaveTex) {
    refs.btnSaveTex.addEventListener('click', () => void saveQuickTexFile(texEditor.getValue(), true))
  }

  refs.btnSyncPdf.addEventListener('click', () => {
    const pos = texEditor.getCursorPosition()
    void runSyncTexToPdf(pos.line, pos.column)
  })

  refs.btnZoomOut.addEventListener('click', () => void pdfView.setScale(pdfView.scale - 0.15))
  refs.btnZoomIn.addEventListener('click', () => void pdfView.setScale(pdfView.scale + 0.15))
  refs.btnZoomFit.addEventListener('click', () => void pdfView.zoomFitWidth())
  refs.btnBoxMode.addEventListener('click', () => {
    state.boxMode = !state.boxMode
    refs.btnBoxMode.classList.toggle('active', state.boxMode)
    pdfView.setBoxMode(state.boxMode)
    if (state.boxMode) showToast('Box Highlight mode: drag over a figure, table, or equation.')
  })

  // AI Bridge controls
  refs.selAgent.addEventListener('change', () => {
    state.selectedTerminalId = refs.selAgent.value
  })
  refs.btnRefreshAgents.addEventListener('click', () => void refreshAgents())
  refs.selSendMode.addEventListener('change', () => {
    state.sendMode = refs.selSendMode.value
  })
  refs.selPromptStyle.addEventListener('change', () => {
    state.promptStyle = refs.selPromptStyle.value
  })
  refs.btnSendAi.addEventListener('click', () => void sendSelectedOrOpenNotesToAi())
  refs.btnCopyPrompt.addEventListener('click', () => void copySelectedOrOpenPrompt())
  refs.selLaunchAgent.addEventListener('change', async () => {
    const agent = refs.selLaunchAgent.value
    refs.selLaunchAgent.value = ''
    if (!agent) return
    await launchNewAgentWithNotes(agent)
  })

  // Filter buttons
  refs.notesDrawer.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.noteFilter = btn.dataset.filter
      refs.notesDrawer.querySelectorAll('[data-filter]').forEach((b) => {
        b.classList.toggle('active', b.dataset.filter === state.noteFilter)
      })
      renderNotesUI()
    })
  })

  refs.btnClearChecks.addEventListener('click', () => {
    state.checkedNoteIds.clear()
    renderNotesUI()
  })

  // Popover controls
  refs.btnPopCancel.addEventListener('click', closeSelectionPopover)
  refs.btnPopHighlight.addEventListener('click', () => void commitSelectionNote({ sendToAi: false, highlightOnly: true }))
  refs.btnPopSave.addEventListener('click', () => void commitSelectionNote({ sendToAi: false, highlightOnly: false }))
  refs.btnPopSend.addEventListener('click', () => void commitSelectionNote({ sendToAi: true, highlightOnly: false }))
  refs.popoverComment.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSelectionPopover()
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      void commitSelectionNote({ sendToAi: false, highlightOnly: false })
    }
  })

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !refs.popover.classList.contains('hidden')) {
      closeSelectionPopover()
    }
  })
}

function switchPanelTab(tab) {
  state.panelTab = tab
  if (refs.panelTabs) {
    refs.panelTabs.querySelectorAll('.panel-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tab)
    })
  }
  applyLayoutVisibility()
  if (tab === 'tex' && !state.activeRelFile) {
    const proj = getActiveProject()
    const firstFile = state.target || proj?.files?.[0]
    if (firstFile) void loadQuickTexFile(firstFile)
  }
}

function applyLayoutVisibility() {
  if (MODE === 'panel') {
    refs.pdfPane.classList.toggle('hidden', state.panelTab !== 'pdf')
    refs.notesDrawer.classList.toggle('hidden', state.panelTab !== 'notes')
    refs.editorPane.classList.toggle('hidden', state.panelTab !== 'tex')
    refs.logPane.classList.toggle('hidden', state.panelTab !== 'log')
  } else {
    refs.pdfPane.classList.toggle('hidden', state.showLogView)
    refs.logPane.classList.toggle('hidden', !state.showLogView)
    refs.notesDrawer.classList.toggle('hidden', !state.showNotesDrawer)
    if (refs.btnToggleLog) refs.btnToggleLog.classList.toggle('active', state.showLogView)
    if (refs.btnToggleNotes) refs.btnToggleNotes.classList.toggle('active', state.showNotesDrawer)
  }
}

function renderWorkspaceSelectors() {
  const projects = state.workspace?.projects || []
  refs.selProject.innerHTML = ''
  if (projects.length === 0) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = 'No .tex projects'
    refs.selProject.append(opt)
  } else {
    for (const p of projects) {
      const opt = document.createElement('option')
      opt.value = p.projectDir
      opt.textContent = p.name
      if (p.projectDir === state.projectDir) opt.selected = true
      refs.selProject.append(opt)
    }
  }

  const activeProj = getActiveProject()
  refs.selTarget.innerHTML = ''
  if (!activeProj) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = 'No target'
    refs.selTarget.append(opt)
  } else {
    for (const t of activeProj.targets) {
      const opt = document.createElement('option')
      opt.value = t
      opt.textContent = t
      if (t === state.target) opt.selected = true
      refs.selTarget.append(opt)
    }
  }

  if (refs.selTexFile && activeProj) {
    refs.selTexFile.innerHTML = ''
    for (const f of activeProj.files) {
      const opt = document.createElement('option')
      opt.value = f
      opt.textContent = f
      if (f === state.activeRelFile) opt.selected = true
      refs.selTexFile.append(opt)
    }
  }

  refs.selEngine.value = state.engine
  if (refs.btnLive) refs.btnLive.classList.toggle('active', state.livePreview)
  refs.selSendMode.value = state.sendMode
  refs.selPromptStyle.value = state.promptStyle
}

function renderAgentsUI() {
  refs.selAgent.innerHTML = ''
  if (state.agents.length === 0) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = 'No running AI / terminal'
    refs.selAgent.append(opt)
    state.selectedTerminalId = ''
    return
  }

  const stillExists = state.agents.some((a) => a.terminalId === state.selectedTerminalId)
  if (!stillExists) {
    const preferred =
      state.agents.find((a) => a.isAgent && a.state === 'waiting') ||
      state.agents.find((a) => a.isAgent) ||
      state.agents[0]
    state.selectedTerminalId = preferred?.terminalId || ''
  }

  for (const a of state.agents) {
    const opt = document.createElement('option')
    opt.value = a.terminalId
    opt.textContent = formatAgentLabel(a)
    if (a.terminalId === state.selectedTerminalId) opt.selected = true
    refs.selAgent.append(opt)
  }
}

function renderNotesUI() {
  const openCount = state.notes.filter((n) => n.status === 'open').length
  if (refs.notesCountTop) refs.notesCountTop.textContent = String(openCount)
  if (refs.tabNotesBadge) refs.tabNotesBadge.textContent = String(openCount)
  refs.notesMdPath.textContent = state.relMdPath || '.texnote/notes.md'

  const checkedCount = state.checkedNoteIds.size
  refs.btnClearChecks.classList.toggle('hidden', checkedCount === 0)
  refs.btnSendAi.textContent =
    checkedCount > 0 ? `Send Selected (${checkedCount}) → AI` : `Send Open (${openCount}) → AI`
  refs.btnSendAi.disabled = (checkedCount === 0 && openCount === 0) || !state.selectedTerminalId

  const visible = state.notes
    .map((note, idx) => ({ note, memoNumber: idx + 1 }))
    .filter(({ note }) => {
      if (state.noteFilter === 'open') return note.status === 'open'
      if (state.noteFilter === 'resolved') return note.status === 'resolved'
      return true
    })

  refs.notesList.innerHTML = ''
  if (visible.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.textContent =
      state.noteFilter === 'open'
        ? 'No open highlights or comments. Select text on the PDF to add one.'
        : 'No comments in this view.'
    refs.notesList.append(empty)
    return
  }

  for (const { note, memoNumber } of visible) {
    const card = document.createElement('div')
    const color = note.color || 'yellow'
    card.className = [
      'note-card',
      `color-${color}`,
      note.status === 'resolved' ? 'resolved' : '',
      note.id === state.selectedNoteId ? 'selected' : ''
    ]
      .filter(Boolean)
      .join(' ')
    card.dataset.noteId = note.id

    const head = document.createElement('div')
    head.className = 'note-card-head'

    const chk = document.createElement('input')
    chk.type = 'checkbox'
    chk.checked = state.checkedNoteIds.has(note.id)
    chk.title = 'Select for batch AI send'
    chk.addEventListener('click', (e) => e.stopPropagation())
    chk.addEventListener('change', () => {
      if (chk.checked) state.checkedNoteIds.add(note.id)
      else state.checkedNoteIds.delete(note.id)
      renderNotesUI()
    })

    const title = document.createElement('strong')
    title.style.color = 'var(--ts-fg)'
    title.textContent = `#${memoNumber} · p.${note.page}`

    head.append(chk, title)

    if (note.source?.path) {
      const srcBtn = document.createElement('button')
      srcBtn.className = 'note-source-link'
      srcBtn.textContent = `${note.source.path}:${note.source.line}`
      srcBtn.title = `Jump to ${note.source.path}:${note.source.line}`
      srcBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        void jumpToSourceLocation(note.source.path, note.source.line)
      })
      head.append(srcBtn)
    }

    card.append(head)

    if (note.quote) {
      const q = document.createElement('div')
      q.className = 'note-quote'
      q.textContent = note.quote
      card.append(q)
    }

    if (state.editingNoteId === note.id) {
      const ta = document.createElement('textarea')
      ta.className = 'ts-textarea'
      ta.rows = 3
      ta.value = note.comment || ''
      const row = document.createElement('div')
      row.className = 'note-actions'
      const saveBtn = document.createElement('button')
      saveBtn.className = 'ts-btn sm primary'
      saveBtn.textContent = 'Save'
      saveBtn.addEventListener('click', async (e) => {
        e.stopPropagation()
        state.editingNoteId = null
        await updateNote(note.id, { comment: ta.value })
      })
      const cancelBtn = document.createElement('button')
      cancelBtn.className = 'ts-btn sm ghost'
      cancelBtn.textContent = 'Cancel'
      cancelBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        state.editingNoteId = null
        renderNotesUI()
      })
      row.append(saveBtn, cancelBtn)
      card.append(ta, row)
    } else {
      const c = document.createElement('div')
      c.className = 'note-comment'
      c.textContent = note.comment?.trim() ? note.comment : '(Highlight only)'
      card.append(c)
    }

    if (Array.isArray(note.sentTo) && note.sentTo.length > 0) {
      const last = note.sentTo[note.sentTo.length - 1]
      const meta = document.createElement('div')
      meta.className = 'note-sent-meta'
      meta.textContent = `Sent to ${last.title || last.agent || 'AI'} · ${relativeTimeShort(last.at)}`
      card.append(meta)
    }

    const actions = document.createElement('div')
    actions.className = 'note-actions'

    const sendOneBtn = document.createElement('button')
    sendOneBtn.className = 'ts-btn sm primary'
    sendOneBtn.textContent = '→ AI'
    sendOneBtn.title = 'Send this comment to the selected AI CLI session'
    sendOneBtn.disabled = !state.selectedTerminalId
    sendOneBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      void sendNotesToAi([note.id])
    })

    const editBtn = document.createElement('button')
    editBtn.className = 'ts-btn sm'
    editBtn.textContent = 'Edit'
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      state.editingNoteId = note.id
      renderNotesUI()
    })

    const toggleBtn = document.createElement('button')
    toggleBtn.className = 'ts-btn sm'
    toggleBtn.textContent = note.status === 'resolved' ? 'Reopen' : 'Resolve'
    toggleBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      void updateNote(note.id, { status: note.status === 'resolved' ? 'open' : 'resolved' })
    })

    const delBtn = document.createElement('button')
    delBtn.className = 'ts-btn sm ghost danger'
    delBtn.textContent = '✕'
    delBtn.title = 'Delete highlight & comment'
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      void deleteNote(note.id)
    })

    actions.append(sendOneBtn, editBtn, toggleBtn, delBtn)
    card.append(actions)

    card.addEventListener('click', () => {
      state.selectedNoteId = note.id
      pdfView.setNotes(state.notes, state.selectedNoteId)
      if (MODE === 'panel') switchPanelTab('pdf')
      pdfView.scrollToNote(note)
      renderNotesUI()
    })

    refs.notesList.append(card)
  }
}

function renderDiagnosticsUI(result) {
  const diags = result?.diagnostics || []
  const errCount = diags.filter((d) => d.severity === 'error').length

  if (refs.tabLogBadge) {
    refs.tabLogBadge.textContent = String(errCount)
    refs.tabLogBadge.classList.toggle('hidden', errCount === 0)
  }

  refs.diagList.innerHTML = ''
  if (diags.length === 0) {
    const ok = document.createElement('div')
    ok.style.color = 'var(--ts-muted-fg)'
    ok.style.fontSize = '11.5px'
    ok.textContent = result ? 'No LaTeX errors or warnings.' : 'No build diagnostics yet.'
    refs.diagList.append(ok)
  } else {
    for (const d of diags) {
      const item = document.createElement('div')
      item.className = `diag-item ${d.severity}`
      const loc = d.file ? `${d.file}${d.line ? `:${d.line}` : ''}` : d.line ? `line ${d.line}` : ''
      item.innerHTML = `
        <strong style="flex-shrink:0;font-family:var(--ts-font-mono);">${loc || d.severity}</strong>
        <span></span>
      `
      item.querySelector('span').textContent = d.message
      item.addEventListener('click', () => {
        if (d.file || d.line) {
          void jumpToSourceLocation(d.file || state.target, d.line || 1)
        }
      })
      refs.diagList.append(item)
    }
  }

  refs.logPre.textContent = result?.logTail || 'No build log yet.'
}

function updateCompileStatusPill(status, text) {
  refs.compileStatus.className = `status-pill ${status}`
  refs.compileStatus.textContent = text
}

// --- Selection Popover ---

async function openSelectionPopover(sel) {
  state.pendingSelection = sel
  state.popoverColor = state.defaultColor || 'yellow'
  state.popoverSource = null

  refs.popoverQuote.textContent = sel.quote
  refs.popoverComment.value = ''
  refs.popoverSource.textContent = 'SyncTeX…'
  refs.btnPopSend.disabled = !state.selectedTerminalId

  refs.popoverSwatches.innerHTML = ''
  for (const c of COLORS) {
    const sw = document.createElement('button')
    sw.className = `swatch swatch-${c}${c === state.popoverColor ? ' active' : ''}`
    sw.title = c
    sw.addEventListener('click', () => {
      state.popoverColor = c
      refs.popoverSwatches.querySelectorAll('.swatch').forEach((el) => {
        el.classList.toggle('active', el === sw)
      })
    })
    refs.popoverSwatches.append(sw)
  }

  refs.popover.classList.remove('hidden')
  const popW = 300
  const popH = 210
  const left = Math.max(10, Math.min(window.innerWidth - popW - 10, sel.clientX - 100))
  const top = Math.max(10, Math.min(window.innerHeight - popH - 10, sel.clientY - 190))
  refs.popover.style.left = `${left}px`
  refs.popover.style.top = `${top}px`
  setTimeout(() => refs.popoverComment.focus(), 10)

  // Resolve SyncTeX in background
  try {
    const sync = await orca.plugin.request('synctex.edit', {
      projectDir: state.projectDir,
      target: state.target,
      page: sel.page,
      xPt: sel.xPt,
      yPt: sel.yPt
    })
    if (sync?.found && sync.relPath && sync.line) {
      state.popoverSource = { path: sync.relPath, line: sync.line }
      refs.popoverSource.textContent = `${sync.relPath}:${sync.line}`
    } else {
      refs.popoverSource.textContent = `Page ${sel.page}`
    }
  } catch {
    refs.popoverSource.textContent = `Page ${sel.page}`
  }
}

function closeSelectionPopover() {
  state.pendingSelection = null
  refs.popover.classList.add('hidden')
  try {
    window.getSelection()?.removeAllRanges()
  } catch {
    // ignore
  }
}

async function commitSelectionNote({ sendToAi, highlightOnly }) {
  const sel = state.pendingSelection
  if (!sel || !state.projectDir || !state.target) return
  const comment = highlightOnly ? '' : refs.popoverComment.value.trim()
  const color = state.popoverColor
  const source = state.popoverSource
  closeSelectionPopover()

  try {
    const res = await orca.plugin.request('notes.add', {
      projectDir: state.projectDir,
      target: state.target,
      page: sel.page,
      quote: sel.quote,
      rects: sel.rects,
      comment,
      color,
      kind: sel.kind || 'text',
      source,
      pdfHash: state.pdfHash
    })
    state.notes = res.notes || []
    state.relMdPath = res.relMdPath || state.relMdPath
    state.selectedNoteId = res.note?.id || null
    pdfView.setNotes(state.notes, state.selectedNoteId)
    renderNotesUI()
    if (sendToAi && res.note?.id) {
      await sendNotesToAi([res.note.id])
    } else {
      showToast(comment ? 'Comment saved & synced to .texnote' : 'Highlight saved')
    }
  } catch (err) {
    showToast(`Failed to save note: ${err.message || err}`)
  }
}

// --- Worker RPC Operations ---

async function loadInitialState({ rescan = false } = {}) {
  try {
    const ws = await orca.plugin.request('state.get', { rescan })
    applyWorkspaceState(ws)
    if (state.projectDir && state.target) {
      await Promise.all([loadNotes(), loadPdfIfAvailable()])
    } else {
      pdfView.clear('No LaTeX project (\\documentclass) found in this workspace.')
    }
  } catch (err) {
    pdfView.clear(`Failed to connect to TeX Studio worker: ${err.message || err}`)
  }
}

function applyWorkspaceState(ws) {
  state.workspace = ws
  state.agents = ws.agents || []
  if (ws.settings) {
    state.engine = ws.settings.engine || 'auto'
    state.livePreview = ws.settings.livePreviewInEditor ?? true
    state.sendMode = ws.settings.defaultSendMode || 'insert'
    state.promptStyle = ws.settings.defaultPromptStyle || 'inline'
    state.defaultColor = ws.settings.defaultHighlightColor || 'yellow'
  }
  if (!state.projectDir || !ws.projects.some((p) => p.projectDir === state.projectDir)) {
    state.projectDir = ws.activeProjectDir
    state.target = ws.activeTarget
  }
  renderWorkspaceSelectors()
  renderAgentsUI()
  renderNotesUI()
}

async function selectProject(projectDir, target) {
  try {
    const ws = await orca.plugin.request('state.selectProject', { projectDir, target })
    state.projectDir = ws.activeProjectDir
    state.target = ws.activeTarget
    state.activeRelFile = null
    state.checkedNoteIds.clear()
    applyWorkspaceState(ws)
    await Promise.all([loadNotes(), loadPdfIfAvailable()])
    if (MODE === 'panel' && state.panelTab === 'tex' && state.target) {
      await loadQuickTexFile(state.target)
    }
  } catch (err) {
    showToast(`Switch failed: ${err.message || err}`)
  }
}

async function loadQuickTexFile(relPath) {
  if (!state.projectDir || !relPath) return
  try {
    const res = await orca.plugin.request('tex.readFile', {
      projectDir: state.projectDir,
      relPath
    })
    state.activeRelFile = relPath
    state.quickTexDirty = false
    if (refs.selTexFile) refs.selTexFile.value = relPath
    if (refs.btnSaveTex) refs.btnSaveTex.textContent = 'Save & Build'
    texEditor.setValue(res.content || '', { preserveSelection: false })
  } catch (err) {
    showToast(`Read failed: ${err.message || err}`)
  }
}

async function saveQuickTexFile(content, compile) {
  if (!state.projectDir || !state.activeRelFile) return
  try {
    await orca.plugin.request('tex.writeFile', {
      projectDir: state.projectDir,
      relPath: state.activeRelFile,
      content,
      compile,
      target: state.target
    })
    state.quickTexDirty = false
    if (refs.btnSaveTex) refs.btnSaveTex.textContent = 'Save & Build'
    showToast(`Saved ${state.activeRelFile}`)
  } catch (err) {
    showToast(`Save failed: ${err.message || err}`)
  }
}

function scheduleLivePreviewCompile(nextText) {
  if (!state.livePreview || !state.projectDir || !state.target || !state.activeRelFile) return
  if (liveCompileTimer) clearTimeout(liveCompileTimer)
  const delay = state.workspace?.settings?.compileDebounceMs || 1200
  liveCompileTimer = setTimeout(() => {
    liveCompileTimer = null
    void triggerCompile({ shadow: true, overlayText: nextText })
  }, delay)
}

async function triggerCompile({ shadow = false, overlayText = null } = {}) {
  if (!state.projectDir || !state.target) {
    showToast('Select a TeX project first.')
    return
  }
  const overlay =
    shadow && state.activeRelFile && typeof overlayText === 'string'
      ? { relPath: state.activeRelFile, content: overlayText }
      : null

  state.compiling = true
  refs.btnCompile.disabled = true
  updateCompileStatusPill('busy', shadow ? 'Live compiling…' : 'Compiling…')

  try {
    const res = await orca.plugin.request(
      'tex.compile',
      {
        projectDir: state.projectDir,
        target: state.target,
        engine: state.engine,
        overlay
      },
      { timeoutMs: 120_000 }
    )
    handleCompileFinished(res)
    if (res.hasPdf) {
      await loadPdfIfAvailable({ force: true })
    }
  } catch (err) {
    state.compiling = false
    refs.btnCompile.disabled = false
    updateCompileStatusPill('err', 'Compile error')
    showToast(`Compile failed: ${err.message || err}`)
  }
}

function handleCompileFinished(res) {
  state.compiling = false
  refs.btnCompile.disabled = false
  state.lastCompile = res
  renderDiagnosticsUI(res)
  if (res.ok) {
    const secs = (res.durationMs / 1000).toFixed(1)
    updateCompileStatusPill('ok', `${res.engine} ✓ ${secs}s`)
  } else {
    const errCount = (res.diagnostics || []).filter((d) => d.severity === 'error').length
    updateCompileStatusPill('err', `Error (${errCount || 1})`)
  }
}

async function loadPdfIfAvailable({ force = false } = {}) {
  if (!state.projectDir || !state.target) return
  try {
    const meta = await orca.plugin.request('pdf.meta', {
      projectDir: state.projectDir,
      target: state.target
    })
    if (!meta?.exists || meta.totalChunks === 0) {
      pdfView.clear(`No PDF for ${state.target}. Click ▶ Compile to build.`)
      return
    }
    if (!force && meta.hash && meta.hash === state.pdfHash) return

    const chunks = new Array(meta.totalChunks)
    const batchSize = 4
    for (let i = 0; i < meta.totalChunks; i += batchSize) {
      const batch = []
      for (let j = i; j < Math.min(meta.totalChunks, i + batchSize); j++) {
        batch.push(
          orca.plugin
            .request('pdf.chunk', {
              projectDir: state.projectDir,
              target: state.target,
              index: j,
              chunkSize: meta.chunkSize
            })
            .then((res) => {
              chunks[j] = base64ToUint8Array(res.dataBase64 || '')
            })
        )
      }
      await Promise.all(batch)
    }

    const totalLen = chunks.reduce((acc, c) => acc + (c?.byteLength || 0), 0)
    const merged = new Uint8Array(totalLen)
    let offset = 0
    for (const c of chunks) {
      if (!c) continue
      merged.set(c, offset)
      offset += c.byteLength
    }

    state.pdfHash = meta.hash
    await pdfView.loadBytes(merged, meta.hash)
    pdfView.setNotes(state.notes, state.selectedNoteId)
  } catch (err) {
    pdfView.clear(`Failed to render PDF: ${err.message || err}`)
  }
}

async function loadNotes() {
  if (!state.projectDir || !state.target) return
  try {
    const res = await orca.plugin.request('notes.list', {
      projectDir: state.projectDir,
      target: state.target
    })
    state.notes = res.notes || []
    state.relMdPath = res.relMdPath || '.texnote/notes.md'
    pdfView.setNotes(state.notes, state.selectedNoteId)
    renderNotesUI()
  } catch {
    // ignore
  }
}

async function updateNote(id, patch) {
  const res = await orca.plugin.request('notes.update', {
    projectDir: state.projectDir,
    target: state.target,
    id,
    ...patch
  })
  state.notes = res.notes || []
  pdfView.setNotes(state.notes, state.selectedNoteId)
  renderNotesUI()
}

async function deleteNote(id) {
  const res = await orca.plugin.request('notes.delete', {
    projectDir: state.projectDir,
    target: state.target,
    id
  })
  state.checkedNoteIds.delete(id)
  if (state.selectedNoteId === id) state.selectedNoteId = null
  state.notes = res.notes || []
  pdfView.setNotes(state.notes, state.selectedNoteId)
  renderNotesUI()
}

async function refreshAgents() {
  try {
    const res = await orca.plugin.request('agents.refresh', {})
    state.agents = res.agents || []
    renderAgentsUI()
    renderNotesUI()
  } catch {
    // ignore
  }
}

function getTargetNoteIds() {
  if (state.checkedNoteIds.size > 0) return Array.from(state.checkedNoteIds)
  return state.notes.filter((n) => n.status === 'open').map((n) => n.id)
}

async function sendSelectedOrOpenNotesToAi() {
  const ids = getTargetNoteIds()
  if (ids.length === 0) {
    showToast('No open or selected comments to send.')
    return
  }
  await sendNotesToAi(ids)
}

async function sendNotesToAi(noteIds) {
  if (!state.selectedTerminalId) {
    showToast('No running AI CLI session selected. Open Codex/AGY or use "+ Launch…".')
    return
  }
  try {
    const res = await orca.plugin.request('ai.sendNotes', {
      projectDir: state.projectDir,
      target: state.target,
      noteIds,
      terminalId: state.selectedTerminalId,
      mode: state.sendMode,
      style: state.promptStyle,
      focusTerminal: true
    })
    if (res.sent) {
      state.notes = res.notes || state.notes
      state.checkedNoteIds.clear()
      renderNotesUI()
      showToast(
        res.mode === 'submit'
          ? `Sent ${res.count} comment(s) to AI CLI`
          : `Inserted ${res.count} comment(s) into AI CLI prompt`
      )
    } else {
      showToast(res.reason || 'Could not send to AI terminal')
    }
  } catch (err) {
    showToast(`AI send failed: ${err.message || err}`)
  }
}

async function copySelectedOrOpenPrompt() {
  const ids = getTargetNoteIds()
  if (ids.length === 0) {
    showToast('No comments to copy.')
    return
  }
  try {
    const res = await orca.plugin.request('ai.previewPrompt', {
      projectDir: state.projectDir,
      target: state.target,
      noteIds: ids,
      style: state.promptStyle
    })
    if (res.prompt) {
      await navigator.clipboard.writeText(res.prompt)
      showToast(`Copied prompt (${res.count} comment(s))`)
    }
  } catch (err) {
    showToast(`Copy failed: ${err.message || err}`)
  }
}

async function launchNewAgentWithNotes(agent) {
  const ids = getTargetNoteIds()
  if (ids.length === 0) {
    showToast('No open or selected comments to send to a new agent.')
    return
  }
  try {
    const res = await orca.plugin.request('ai.launchWithNotes', {
      projectDir: state.projectDir,
      target: state.target,
      noteIds: ids,
      agent,
      style: state.promptStyle
    })
    if (res.launched) {
      state.notes = res.notes || state.notes
      state.checkedNoteIds.clear()
      renderNotesUI()
      showToast(`Launched ${agent} with ${res.count} comment(s)`)
      setTimeout(() => void refreshAgents(), 1500)
    }
  } catch (err) {
    showToast(`Launch failed: ${err.message || err}`)
  }
}

// --- SyncTeX Navigation ---

async function runSyncPdfToTex({ page, xPt, yPt }) {
  try {
    const res = await orca.plugin.request('synctex.edit', {
      projectDir: state.projectDir,
      target: state.target,
      page,
      xPt,
      yPt
    })
    if (res?.found && res.relPath && res.line) {
      await jumpToSourceLocation(res.relPath, res.line)
    } else {
      showToast('SyncTeX could not resolve source line (try recompiling).')
    }
  } catch (err) {
    showToast(`SyncTeX error: ${err.message || err}`)
  }
}

async function runSyncTexToPdf(line, column) {
  const relFile = state.activeRelFile || state.target
  if (!state.projectDir || !state.target || !relFile) return
  try {
    const res = await orca.plugin.request('synctex.view', {
      projectDir: state.projectDir,
      target: state.target,
      relFile,
      line,
      column
    })
    if (res?.found && res.page) {
      if (MODE === 'panel') switchPanelTab('pdf')
      pdfView.scrollToPdfPoint(res.page, res.x, res.y)
    } else {
      showToast('No SyncTeX PDF location found for this line.')
    }
  } catch (err) {
    showToast(`SyncTeX view error: ${err.message || err}`)
  }
}

async function jumpToSourceLocation(relPath, line) {
  if (!state.projectDir || !relPath) return
  if (MODE === 'editor' && state.activeRelFile === relPath) {
    texEditor.goToLine(line)
    showToast(`Jumped to ${relPath}:${line}`)
    return
  }
  if (MODE === 'panel' && state.panelTab === 'tex') {
    await loadQuickTexFile(relPath)
    texEditor.goToLine(line)
    return
  }
  // Open the target file directly in Orca's editor tab
  try {
    await orca.plugin.request('tex.openInEditor', {
      projectDir: state.projectDir,
      relPath
    })
    showToast(`Opened ${relPath} (line ${line})`)
  } catch {
    if (MODE === 'panel') {
      switchPanelTab('tex')
      await loadQuickTexFile(relPath)
      texEditor.goToLine(line)
    }
  }
}

// --- Bootstrap ---

async function boot() {
  buildShell()

  // Worker push events
  orca.plugin.on('workspace.updated', (ws) => {
    applyWorkspaceState(ws)
  })
  orca.plugin.on('agents.updated', ({ agents }) => {
    state.agents = agents || []
    renderAgentsUI()
    renderNotesUI()
  })
  orca.plugin.on('compile.started', (ev) => {
    if (ev.projectDir === state.projectDir && ev.target === state.target) {
      state.compiling = true
      refs.btnCompile.disabled = true
      updateCompileStatusPill('busy', ev.isShadow ? 'Live compiling…' : 'Compiling…')
    }
  })
  orca.plugin.on('compile.finished', (res) => {
    if (res.projectDir === state.projectDir && res.target === state.target) {
      handleCompileFinished(res)
    }
  })
  orca.plugin.on('pdf.updated', (ev) => {
    if (ev.projectDir === state.projectDir && ev.target === state.target) {
      void loadPdfIfAvailable({ force: true })
    }
  })
  orca.plugin.on('notes.changed', (ev) => {
    if (ev.projectDir === state.projectDir && ev.target === state.target) {
      state.notes = ev.notes || []
      pdfView.setNotes(state.notes, state.selectedNoteId)
      renderNotesUI()
    }
  })

  // Custom editor mode MUST connect document session immediately
  if (MODE === 'editor' && orca.document) {
    const docSession = await startTexDocumentSession()
    state.docSession = docSession
    texEditor.setReadOnly(docSession.readOnly)
    texEditor.setValue(docSession.value, { preserveSelection: false })

    docSession.onReplace((nextText) => {
      texEditor.setValue(nextText, { preserveSelection: true })
    })

    // Load workspace state and match open document to its real project/file
    await loadInitialState()
    try {
      const match = await orca.plugin.request('tex.matchDocument', { text: docSession.value })
      if (match?.matched) {
        state.projectDir = match.projectDir
        state.target = match.target
        state.activeRelFile = match.relFile
        if (refs.editorFileLabel) {
          refs.editorFileLabel.textContent = `${match.relFile} (root: ${match.target})`
        }
        renderWorkspaceSelectors()
        await Promise.all([loadNotes(), loadPdfIfAvailable()])
      }
    } catch {
      // keep default workspace selection
    }
  } else {
    await loadInitialState()
  }
}

void boot()
