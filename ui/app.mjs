import { PdfPreviewView } from './pdf-view.mjs'
import { startTexDocumentSession } from './sync.ts'
import { TexCodeEditor } from './tex-editor.mjs'
import { formatSelectedNotes } from './notes-copy.mjs'
import { createLatestTask } from './latest-task.mjs'
import { mergePendingNoteUpdates } from './pending-note-updates.mjs'

const MODE = document.body.dataset.mode === 'editor' ? 'editor' : 'panel'
const COLORS = ['yellow', 'green', 'blue', 'pink', 'orange']

const state = {
  workspace: null,
  projectDir: null,
  target: null,
  tabRelFile: null, // In editor mode: which file is bound to orca.document.session()
  activeRelFile: null, // Currently displayed file in the TeX editor (can be root or any linked \input file)
  linkedDirty: false, // True when editing a linked file (via worker fs) with unsaved edits
  docTree: null,
  showTreeSidebar: true,
  engine: 'auto',
  livePreview: true,
  defaultColor: 'yellow',
  notes: [],
  relMdPath: '.texnote/notes.md',
  noteFilter: 'open',
  selectedNoteId: null,
  checkedNoteIds: new Set(),
  editingNoteId: null,
  compiling: false,
  lastCompile: null,
  pdfHash: null,
  pageInfo: { currentPage: 0, totalPages: 0, zoom: 115 },
  boxMode: false,
  panelTab: 'pdf',
  showNotesDrawer: true,
  showLogView: false,
  pendingSelection: null,
  popoverColor: 'yellow',
  popoverSource: null,
  docSession: null
}

let liveCompileTimer = null
let toastTimer = null
let texEditor = null
let pdfView = null
let pdfLoadPromise = null
let pdfLoadRequested = false
let pdfLoadPreferCache = false
let viewSaveTimer = null
let lastScrollRatio = 0
const refs = {}

function makeLocalNoteId() {
  return `memo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function scheduleSaveViewState() {
  if (viewSaveTimer) clearTimeout(viewSaveTimer)
  viewSaveTimer = setTimeout(() => {
    viewSaveTimer = null
    if (!orca?.storage) return
    const payload = {
      projectDir: state.projectDir,
      target: state.target,
      engine: state.engine,
      showTreeSidebar: state.showTreeSidebar,
      showNotesDrawer: state.showNotesDrawer,
      panelTab: state.panelTab,
      zoom: pdfView ? pdfView.scale : 1.15,
      fitWidth: pdfView ? pdfView.fitWidth : true,
      scrollRatio: lastScrollRatio
    }
    void orca.storage.set(`ui-view:${MODE}`, payload).catch(() => {})
  }, 350)
}

function isEditingTabSessionFile() {
  return Boolean(
    MODE === 'editor' &&
      state.docSession &&
      (!state.activeRelFile || state.activeRelFile === state.tabRelFile)
  )
}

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

  const topbar = document.createElement('div')
  topbar.className = 'topbar'
  topbar.innerHTML = `
    <div class="topbar-group">
      ${
        MODE === 'editor'
          ? `<button id="btn-toggle-tree" class="ts-btn sm active" title="Toggle linked TeX files & outline tree">≡ Files</button>`
          : ''
      }
      <select id="sel-workspace" class="ts-select hidden" title="Orca Workspace" style="max-width:140px"></select>
      <select id="sel-project" class="ts-select" title="TeX Project"></select>
      <select id="sel-target" class="ts-select" title="Root TeX Target (main)"></select>
      <select id="sel-engine" class="ts-select" title="LaTeX Compiler" style="max-width:128px">
        <option value="auto">Auto</option>
        <option value="script">Project script</option>
        <option value="pdflatex">pdfLaTeX</option>
        <option value="lualatex">LuaLaTeX</option>
        <option value="xelatex">XeLaTeX</option>
        <option value="latexmk">latexmk</option>
      </select>
      <span id="remote-badge" class="remote-pill hidden" title="Compiling & editing on remote Orca workspace host">Remote</span>
    </div>
    <div class="topbar-group">
      <button id="btn-compile" class="ts-btn primary" title="Compile root TeX target (Cmd/Ctrl+Shift+B)">▶ Compile</button>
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

  if (MODE === 'panel') {
    const tabs = document.createElement('div')
    tabs.className = 'panel-tabs'
    tabs.innerHTML = `
      <button class="panel-tab active" data-tab="pdf">PDF</button>
      <button class="panel-tab" data-tab="notes">Notes <span id="tab-notes-badge" class="tab-badge">0</span></button>
      <button class="panel-tab" data-tab="tex">TeX Files</button>
      <button class="panel-tab" data-tab="log">Log <span id="tab-log-badge" class="tab-badge hidden">0</span></button>
    `
    root.append(tabs)
    refs.panelTabs = tabs
  }

  const mainBody = document.createElement('div')
  mainBody.className = 'main-body'
  root.append(mainBody)

  // --- Root-Centered Document Tree Sidebar ---
  const treeSidebar = document.createElement('div')
  treeSidebar.className = 'tree-sidebar'
  treeSidebar.innerHTML = `
    <div class="pane-subheader">
      <span>Document Tree</span>
      <span class="topbar-spacer"></span>
      <button id="btn-refresh-tree" class="ts-btn sm ghost" title="Refresh linked TeX structure">↻</button>
    </div>
    <div id="tree-scroll" class="tree-scroll"></div>
  `

  // --- Editor Pane ---
  const editorPane = document.createElement('div')
  editorPane.className = 'editor-pane'
  editorPane.innerHTML = `
    <div class="pane-subheader">
      <span id="editor-file-label" style="font-family:var(--ts-font-mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">Active .tex buffer</span>
      <button id="btn-save-linked" class="ts-btn sm primary hidden" title="Save this linked file and compile root target (Cmd/Ctrl+S)">Save & Build</button>
      <span class="topbar-spacer"></span>
      <span id="cursor-pos">Ln 1, Col 1</span>
      <button id="btn-sync-pdf" class="ts-btn sm ghost" title="SyncTeX jump from cursor line to PDF">→ PDF</button>
    </div>
    <div id="tex-editor-mount" style="display:flex;flex:1;min-height:0;"></div>
  `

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

  // --- Notes Drawer ---
  const notesDrawer = document.createElement('div')
  notesDrawer.className = 'notes-drawer'
  notesDrawer.innerHTML = `
    <div class="ai-bridge-box">
      <div class="ai-bridge-header">
        <span>Comments</span>
        <span id="notes-md-path" style="font-size:10.5px;font-weight:400;color:var(--ts-muted-fg);font-family:var(--ts-font-mono);">.texnote/notes.md</span>
      </div>
      <div class="ai-bridge-row">
        <button id="btn-copy-notes" class="ts-btn primary sm" style="flex:1" disabled>Copy selected</button>
      </div>
    </div>
    <div class="notes-filter-bar">
      <button class="ts-btn sm active" data-filter="open">Open</button>
      <button class="ts-btn sm" data-filter="resolved">Resolved</button>
      <button class="ts-btn sm" data-filter="all">All</button>
      <span class="topbar-spacer"></span>
      <button id="btn-select-visible" class="ts-btn sm ghost">Select visible</button>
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
    mainBody.append(treeSidebar, editorPane, resizer, pdfPane, logPane, notesDrawer)
  } else {
    // In panel mode, place treeSidebar right above editorPane inside a flex wrapper
    const texWrap = document.createElement('div')
    texWrap.id = 'panel-tex-wrap'
    texWrap.style.cssText = 'display:flex;flex-direction:column;flex:1;min-height:0;'
    texWrap.append(treeSidebar, editorPane)
    mainBody.append(pdfPane, notesDrawer, texWrap, logPane)
    refs.panelTexWrap = texWrap
  }

  // Selection popover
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
    <textarea id="popover-comment" class="ts-textarea" rows="3" placeholder="Add a comment (leave empty for highlight only)…"></textarea>
    <div class="popover-row">
      <button id="btn-pop-highlight" class="ts-btn sm">Highlight</button>
      <button id="btn-pop-save" class="ts-btn sm primary">Save</button>
      <span class="topbar-spacer"></span>
      <button id="btn-pop-cancel" class="ts-btn sm ghost">✕</button>
    </div>
  `
  document.body.append(popover)

  // Cache refs
  refs.btnToggleTree = document.getElementById('btn-toggle-tree')
  refs.selWorkspace = document.getElementById('sel-workspace')
  refs.selProject = document.getElementById('sel-project')
  refs.selTarget = document.getElementById('sel-target')
  refs.selEngine = document.getElementById('sel-engine')
  refs.remoteBadge = document.getElementById('remote-badge')
  refs.btnCompile = document.getElementById('btn-compile')
  refs.btnLive = document.getElementById('btn-live')
  refs.compileStatus = document.getElementById('compile-status')
  refs.btnToggleLog = document.getElementById('btn-toggle-log')
  refs.btnToggleNotes = document.getElementById('btn-toggle-notes')
  refs.notesCountTop = document.getElementById('notes-count-top')
  refs.btnRescan = document.getElementById('btn-rescan')
  refs.treeSidebar = treeSidebar
  refs.treeScroll = document.getElementById('tree-scroll')
  refs.btnRefreshTree = document.getElementById('btn-refresh-tree')
  refs.editorPane = editorPane
  refs.resizer = resizer
  refs.pdfPane = pdfPane
  refs.notesDrawer = notesDrawer
  refs.logPane = logPane
  refs.editorFileLabel = document.getElementById('editor-file-label')
  refs.btnSaveLinked = document.getElementById('btn-save-linked')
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
  refs.btnCopyNotes = document.getElementById('btn-copy-notes')
  refs.btnSelectVisible = document.getElementById('btn-select-visible')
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
  refs.btnPopCancel = document.getElementById('btn-pop-cancel')
  refs.tabNotesBadge = document.getElementById('tab-notes-badge')
  refs.tabLogBadge = document.getElementById('tab-log-badge')

  // Mount TeX Editor
  texEditor = new TexCodeEditor(document.getElementById('tex-editor-mount'), {
    preventSaveDefault: false,
    onChange: (nextVal) => {
      if (isEditingTabSessionFile()) {
        state.docSession.change(nextVal)
        scheduleLivePreviewCompile(nextVal)
      } else {
        state.linkedDirty = true
        updateEditorHeader()
        renderTreeUI()
        scheduleLivePreviewCompile(nextVal)
      }
    },
    onCursorChange: (line, col) => {
      refs.cursorPos.textContent = `Ln ${line}, Col ${col}`
    },
    onSaveShortcut: async (val) => {
      if (isEditingTabSessionFile()) {
        await state.docSession.flush().catch(() => {})
      } else if (state.activeRelFile) {
        await saveLinkedFile(val, true)
      }
    },
    onSyncToPdf: (line, col) => {
      void runSyncTexToPdf(line, col)
    }
  })

  // Intercept Cmd/Ctrl+S only when editing a linked file (not the tab's own Orca document)
  texEditor.textarea.addEventListener(
    'keydown',
    (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && !isEditingTabSessionFile()) {
        e.preventDefault()
      }
    },
    true
  )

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
    },
    onScrollRatioChange: (ratio) => {
      lastScrollRatio = ratio
      scheduleSaveViewState()
    }
  })

  bindControls()
  applyLayoutVisibility()
}

function bindControls() {
  if (MODE === 'editor') {
    let dragging = false
    refs.resizer.addEventListener('mousedown', (e) => {
      e.preventDefault()
      dragging = true
      refs.resizer.classList.add('dragging')
      const onMove = (ev) => {
        if (!dragging) return
        const treeW = state.showTreeSidebar ? refs.treeSidebar.offsetWidth : 0
        const totalW = refs.editorPane.parentElement.clientWidth
        const nextW = Math.max(240, Math.min(totalW - treeW - 300, ev.clientX - treeW))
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

  if (refs.btnToggleTree) {
    refs.btnToggleTree.addEventListener('click', () => {
      state.showTreeSidebar = !state.showTreeSidebar
      applyLayoutVisibility()
      scheduleSaveViewState()
    })
  }

  refs.btnRefreshTree.addEventListener('click', () => void loadDocumentTree({ force: true }))

  refs.btnSaveLinked.addEventListener('click', () => {
    void saveLinkedFile(texEditor.getValue(), true)
  })

  refs.selWorkspace.addEventListener('change', async () => {
    const wsId = refs.selWorkspace.value
    if (!wsId) return
    try {
      const ws = await orca.plugin.request('state.selectWorkspace', { workspaceId: wsId }, { timeoutMs: 45_000 })
      state.projectDir = ws.activeProjectDir
      state.target = ws.activeTarget
      applyWorkspaceState(ws)
      if (state.projectDir && state.target) {
        await Promise.all([loadDocumentTree(), loadNotes(), loadPdfIfAvailable()])
      } else {
        pdfView.clear('No LaTeX project found in this workspace.')
      }
    } catch (err) {
      showToast(`Workspace switch failed: ${err.message || err}`)
    }
  })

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
    scheduleSaveViewState()
  })

  refs.btnCompile.addEventListener('click', async () => {
    // If editing a linked file with unsaved edits, save it first before real compile
    if (!isEditingTabSessionFile() && state.linkedDirty && state.activeRelFile) {
      await saveLinkedFile(texEditor.getValue(), true)
      return
    }
    await triggerCompile({ shadow: false })
  })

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
      scheduleSaveViewState()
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

  refs.btnSyncPdf.addEventListener('click', () => {
    const pos = texEditor.getCursorPosition()
    void runSyncTexToPdf(pos.line, pos.column)
  })

  refs.btnZoomOut.addEventListener('click', () => {
    void pdfView.setScale(pdfView.scale - 0.15)
    scheduleSaveViewState()
  })
  refs.btnZoomIn.addEventListener('click', () => {
    void pdfView.setScale(pdfView.scale + 0.15)
    scheduleSaveViewState()
  })
  refs.btnZoomFit.addEventListener('click', () => {
    void pdfView.zoomFitWidth()
    scheduleSaveViewState()
  })
  refs.btnBoxMode.addEventListener('click', () => {
    state.boxMode = !state.boxMode
    refs.btnBoxMode.classList.toggle('active', state.boxMode)
    pdfView.setBoxMode(state.boxMode)
    if (state.boxMode) showToast('Box Highlight mode: drag over a figure, table, or equation.')
  })

  refs.btnCopyNotes.addEventListener('click', () => void copySelectedNotes())
  refs.btnSelectVisible.addEventListener('click', () => {
    for (const note of visibleNotes()) state.checkedNoteIds.add(note.id)
    renderNotesUI()
  })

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

  refs.btnPopCancel.addEventListener('click', closeSelectionPopover)
  refs.btnPopHighlight.addEventListener('click', () =>
    void commitSelectionNote({ highlightOnly: true })
  )
  refs.btnPopSave.addEventListener('click', () =>
    void commitSelectionNote({ highlightOnly: false })
  )
  refs.popoverComment.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSelectionPopover()
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      void commitSelectionNote({ highlightOnly: false })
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
  scheduleSaveViewState()
  if (tab === 'tex' && !state.activeRelFile) {
    const proj = getActiveProject()
    const firstFile = state.target || proj?.files?.[0]
    if (firstFile) void openLinkedFile(firstFile)
  }
}

function applyLayoutVisibility() {
  if (MODE === 'panel') {
    refs.pdfPane.classList.toggle('hidden', state.panelTab !== 'pdf')
    refs.notesDrawer.classList.toggle('hidden', state.panelTab !== 'notes')
    refs.panelTexWrap.classList.toggle('hidden', state.panelTab !== 'tex')
    refs.logPane.classList.toggle('hidden', state.panelTab !== 'log')
  } else {
    refs.treeSidebar.classList.toggle('hidden', !state.showTreeSidebar)
    refs.pdfPane.classList.toggle('hidden', state.showLogView)
    refs.logPane.classList.toggle('hidden', !state.showLogView)
    refs.notesDrawer.classList.toggle('hidden', !state.showNotesDrawer)
    if (refs.btnToggleTree) refs.btnToggleTree.classList.toggle('active', state.showTreeSidebar)
    if (refs.btnToggleLog) refs.btnToggleLog.classList.toggle('active', state.showLogView)
    if (refs.btnToggleNotes) refs.btnToggleNotes.classList.toggle('active', state.showNotesDrawer)
  }
}

function updateEditorHeader() {
  const fileLabel = state.activeRelFile || state.target || 'Active .tex buffer'
  const rootSuffix =
    state.target && state.activeRelFile && state.activeRelFile !== state.target
      ? `  (root: ${state.target})`
      : ''
  refs.editorFileLabel.textContent = fileLabel + rootSuffix

  const showSaveBtn = !isEditingTabSessionFile() && Boolean(state.activeRelFile)
  refs.btnSaveLinked.classList.toggle('hidden', !showSaveBtn)
  if (showSaveBtn) {
    refs.btnSaveLinked.textContent = state.linkedDirty ? 'Save* & Build' : 'Save & Build'
  }
}

function renderWorkspaceSelectors() {
  const workspaces = state.workspace?.workspaces || []
  refs.selWorkspace.innerHTML = ''
  if (workspaces.length > 1) {
    refs.selWorkspace.classList.remove('hidden')
    for (const w of workspaces) {
      const opt = document.createElement('option')
      opt.value = w.id
      opt.textContent = (w.isRemote ? '☁ ' : '') + w.name
      if (w.id === state.workspace?.workspaceId) opt.selected = true
      refs.selWorkspace.append(opt)
    }
  } else {
    refs.selWorkspace.classList.add('hidden')
  }

  const projects = state.workspace?.projects || []
  refs.selProject.innerHTML = ''
  if (projects.length === 0) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = 'No .tex projects'
    refs.selProject.append(opt)
  } else {
    if (!state.projectDir) {
      const placeholder = document.createElement('option')
      placeholder.value = ''
      placeholder.textContent = 'Select project…'
      placeholder.selected = true
      refs.selProject.append(placeholder)
    }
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

  // Update script option label if project has build_pdf_ko.sh / Makefile
  const scriptOpt = refs.selEngine.querySelector('option[value="script"]')
  if (scriptOpt) {
    const scripts = activeProj?.buildScripts || []
    const matchedScript =
      scripts.find((s) => s.forTarget === state.target) ||
      scripts.find((s) => !s.forTarget) ||
      scripts[0]
    scriptOpt.textContent = matchedScript ? `Script (${matchedScript.label})` : 'Project script'
    scriptOpt.disabled = scripts.length === 0
  }

  refs.remoteBadge.classList.toggle('hidden', !state.workspace?.isRemote)
  if (state.workspace?.isRemote) {
    refs.remoteBadge.title = `Remote host (${state.workspace.hostId || 'remote'}): ${state.workspace.workspacePath || ''}`
  }
  if (state.workspace?.remoteError) {
    updateCompileStatusPill('err', 'Remote error')
    refs.logPre.textContent =
      `Workspace: ${state.workspace.workspaceName || '(none)'} (${state.workspace.hostId || 'local'})\n` +
      `Path: ${state.workspace.workspacePath || '(none)'}\n` +
      `Plugin host OS: ${state.workspace.platform || 'unknown'}\n` +
      `Error: ${state.workspace.remoteError}`
  }
  refs.selEngine.value = state.engine
  if (refs.btnLive) refs.btnLive.classList.toggle('active', state.livePreview)
  updateEditorHeader()
}

function renderTreeUI() {
  refs.treeScroll.innerHTML = ''
  const proj = getActiveProject()
  if (!proj) {
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.textContent = 'No TeX project'
    refs.treeScroll.append(empty)
    return
  }

  const includedFiles = new Set()

  function renderNode(node, depth) {
    includedFiles.add(node.relPath)
    const isActive = state.activeRelFile === node.relPath
    const isDirty = isActive && state.linkedDirty && !isEditingTabSessionFile()

    const btn = document.createElement('button')
    btn.className = [
      'tree-node',
      isActive ? 'active' : '',
      node.exists ? '' : 'missing'
    ]
      .filter(Boolean)
      .join(' ')
    btn.style.paddingLeft = `${6 + depth * 12}px`
    btn.title = node.relPath + (node.includedFrom ? ` (from ${node.includedFrom}:${node.includeLine})` : '')

    const icon =
      node.kind === 'root'
        ? '★'
        : node.kind === 'preamble'
          ? '⚙'
          : node.kind === 'bib'
            ? '📚'
            : '📄'
    const iconSpan = document.createElement('span')
    iconSpan.textContent = icon
    iconSpan.style.fontSize = '10.5px'

    const nameSpan = document.createElement('span')
    nameSpan.className = 'tree-node-name'
    nameSpan.textContent = node.relPath

    btn.append(iconSpan, nameSpan)

    if (node.kind === 'root') {
      const b = document.createElement('span')
      b.className = 'tree-badge root'
      b.textContent = 'root'
      btn.append(b)
    }
    if (isDirty) {
      const d = document.createElement('span')
      d.className = 'tree-badge dirty'
      d.textContent = '●'
      btn.append(d)
    }

    btn.addEventListener('click', () => {
      if (!node.exists) {
        showToast(`File not found: ${node.relPath}`)
        return
      }
      void openLinkedFile(node.relPath)
    })
    refs.treeScroll.append(btn)

    // Render section headings inside this file
    if (Array.isArray(node.headings) && node.headings.length > 0) {
      for (const h of node.headings) {
        const hb = document.createElement('button')
        hb.className = 'tree-heading'
        hb.style.paddingLeft = `${16 + depth * 12 + Math.min(2, Math.max(0, h.level - 1)) * 10}px`
        hb.textContent = `§ ${h.title}`
        hb.title = `${node.relPath}:${h.line} — ${h.title}`
        hb.addEventListener('click', () => {
          void openLinkedFile(node.relPath, h.line)
        })
        refs.treeScroll.append(hb)
      }
    }

    for (const child of node.children || []) {
      renderNode(child, depth + 1)
    }
  }

  if (state.docTree) {
    const title = document.createElement('div')
    title.className = 'tree-section-title'
    title.textContent = `Linked from ${state.target}`
    refs.treeScroll.append(title)
    renderNode(state.docTree, 0)
  }

  // Remaining files in project not directly linked from active root
  const otherFiles = (proj.files || []).filter((f) => !includedFiles.has(f))
  if (otherFiles.length > 0) {
    const title = document.createElement('div')
    title.className = 'tree-section-title'
    title.textContent = 'Other project files'
    refs.treeScroll.append(title)
    for (const rel of otherFiles) {
      const isActive = state.activeRelFile === rel
      const btn = document.createElement('button')
      btn.className = `tree-node${isActive ? ' active' : ''}`
      btn.style.paddingLeft = '8px'
      btn.title = rel
      const nameSpan = document.createElement('span')
      nameSpan.className = 'tree-node-name'
      nameSpan.textContent = rel
      btn.append(nameSpan)
      btn.addEventListener('click', () => void openLinkedFile(rel))
      refs.treeScroll.append(btn)
    }
  }
}

async function openLinkedFile(relPath, goToLine = null) {
  if (!state.projectDir || !relPath) return
  if (state.linkedDirty && state.activeRelFile && state.activeRelFile !== relPath && !isEditingTabSessionFile()) {
    // Auto-save linked file edits before switching so no edits are ever lost
    await saveLinkedFile(texEditor.getValue(), false)
  }

  // If switching back to the custom editor's own open document, restore docSession buffer
  if (MODE === 'editor' && state.docSession && relPath === state.tabRelFile) {
    state.activeRelFile = relPath
    state.linkedDirty = false
    texEditor.setReadOnly(state.docSession.readOnly)
    texEditor.setValue(state.docSession.value, { preserveSelection: false })
    updateEditorHeader()
    renderTreeUI()
    if (goToLine) texEditor.goToLine(goToLine)
    return
  }

  try {
    const res = await orca.plugin.request('tex.readFile', {
      projectDir: state.projectDir,
      relPath
    })
    state.activeRelFile = relPath
    state.linkedDirty = false
    texEditor.setReadOnly(false)
    texEditor.setValue(res.content || '', { preserveSelection: false })
    updateEditorHeader()
    renderTreeUI()
    if (goToLine) texEditor.goToLine(goToLine)
  } catch (err) {
    showToast(`Failed to open ${relPath}: ${err.message || err}`)
  }
}

async function saveLinkedFile(content, compile) {
  if (!state.projectDir || !state.activeRelFile) return
  try {
    await orca.plugin.request(
      'tex.writeFile',
      {
        projectDir: state.projectDir,
        relPath: state.activeRelFile,
        content,
        compile,
        target: state.target,
        engine: state.engine
      },
      { timeoutMs: 120_000 }
    )
    state.linkedDirty = false
    updateEditorHeader()
    renderTreeUI()
    void loadDocumentTree()
    showToast(compile ? `Saved ${state.activeRelFile} & compiled ${state.target}` : `Saved ${state.activeRelFile}`)
  } catch (err) {
    showToast(`Save failed: ${err.message || err}`)
  }
}

async function loadDocumentTree({ force = false } = {}) {
  if (!state.projectDir || !state.target) {
    state.docTree = null
    renderTreeUI()
    return
  }
  try {
    const res = await orca.plugin.request('tex.tree', {
      projectDir: state.projectDir,
      target: state.target,
      force
    })
    state.docTree = res.tree || null
    renderTreeUI()
  } catch {
    state.docTree = null
    renderTreeUI()
  }
}

function visibleNotes() {
  return state.notes.filter((note) => state.noteFilter === 'all' || note.status === state.noteFilter)
}

function renderNotesUI() {
  const openCount = state.notes.filter((n) => n.status === 'open').length
  if (refs.notesCountTop) refs.notesCountTop.textContent = String(openCount)
  if (refs.tabNotesBadge) refs.tabNotesBadge.textContent = String(openCount)
  refs.notesMdPath.textContent = state.relMdPath || '.texnote/notes.md'

  const selected = state.notes.filter((note) => state.checkedNoteIds.has(note.id))
  const checkedCount = selected.length
  refs.btnClearChecks.classList.toggle('hidden', checkedCount === 0)
  refs.btnCopyNotes.textContent = checkedCount ? 'Copy selected (' + checkedCount + ')' : 'Copy selected'
  const waitingForSource = selected.some((note) => pendingSources.has(note.id))
  refs.btnCopyNotes.disabled = checkedCount === 0 || waitingForSource
  if (waitingForSource) refs.btnCopyNotes.textContent = 'Finding source location…'
  refs.btnSelectVisible.disabled = visibleNotes().length === 0

  const visibleIds = new Set(visibleNotes().map((note) => note.id))
  const visible = state.notes
    .map((note, idx) => ({ note, memoNumber: idx + 1 }))
    .filter(({ note }) => visibleIds.has(note.id))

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
    chk.title = 'Select for copying'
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
    toggleBtn.disabled = pendingNotes.has(note.id) || pendingNoteUpdates.some(
      (update) => update.projectDir === state.projectDir && update.target === state.target && update.id === note.id && 'status' in update.patch
    )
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

    actions.append(editBtn, toggleBtn, delBtn)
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
    ok.textContent = result
      ? result.ok
        ? 'No LaTeX errors or warnings.'
        : result.error || 'Compilation failed.'
      : 'No build diagnostics yet.'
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

  refs.logPre.textContent = result?.logTail || result?.error || 'No build log yet.'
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

  sel.sourcePromise = orca.plugin.request('synctex.edit', {
      projectDir: state.projectDir,
      target: state.target,
      page: sel.page,
      xPt: sel.xPt,
      yPt: sel.yPt
    }).then((sync) => sync?.found && sync.relPath && sync.line
      ? { path: sync.relPath, line: sync.line }
      : null).catch(() => null)
  try {
    const source = await sel.sourcePromise
    if (state.pendingSelection !== sel) return
    if (source) {
      state.popoverSource = source
      refs.popoverSource.textContent = `${source.path}:${source.line}`
    } else {
      refs.popoverSource.textContent = `Page ${sel.page}`
    }
  } catch {
    if (state.pendingSelection !== sel) return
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

const pendingNotes = new Map()
const pendingSources = new Set()
const pendingNoteUpdates = []
const noteUpdateQueues = new Map()
let notesChangeVersion = 0

function mergePendingNotes(notes, projectDir, target) {
  const ids = new Set(notes.map((note) => note.id))
  const withPendingNotes = [...notes, ...Array.from(pendingNotes.values())
    .filter((item) => item.projectDir === projectDir && item.target === target && !ids.has(item.note.id))
    .map((item) => item.note)]
  return mergePendingNoteUpdates(withPendingNotes, pendingNoteUpdates, projectDir, target)
}

async function commitSelectionNote({ highlightOnly }) {
  const sel = state.pendingSelection
  if (!sel || !state.projectDir || !state.target) return
  const comment = highlightOnly ? '' : refs.popoverComment.value.trim()
  const color = state.popoverColor
  const source = state.popoverSource
  const projectDir = state.projectDir
  const target = state.target
  const workspaceId = state.workspace?.workspaceId
  const optimisticId = makeLocalNoteId()
  const now = new Date().toISOString()

  const optimisticNote = {
    id: optimisticId,
    page: sel.page,
    quote: sel.quote || '',
    rects: sel.rects || [],
    highlights: (sel.rects || []).length > 0 ? [{ page: sel.page, rects: sel.rects }] : [],
    comment,
    color,
    kind: sel.kind || 'text',
    source,
    status: 'open',
    createdAt: now,
    updatedAt: now
  }

  pendingNotes.set(optimisticId, { projectDir, target, note: optimisticNote })
  notesChangeVersion++
  if (!source && sel.sourcePromise) pendingSources.add(optimisticId)

  // Instant optimistic UI: close popover and paint highlight + card in 0ms
  closeSelectionPopover()
  state.notes = [...state.notes, optimisticNote]
  state.selectedNoteId = optimisticId
  pdfView.setNotes(state.notes, state.selectedNoteId)
  renderNotesUI()

  try {
    const res = await orca.plugin.request(
      'notes.add',
      {
        id: optimisticId,
        projectDir,
        target,
        page: sel.page,
        quote: sel.quote,
        rects: sel.rects,
        comment,
        color,
        kind: sel.kind || 'text',
        source,
        pdfHash: state.pdfHash
      },
      { timeoutMs: 120_000 }
    )
    pendingNotes.delete(optimisticId)
    if (state.projectDir === projectDir && state.target === target) {
      state.notes = mergePendingNotes(res.notes || state.notes, projectDir, target)
      state.relMdPath = res.relMdPath || state.relMdPath
      pdfView.setNotes(state.notes, state.selectedNoteId)
      renderNotesUI()
    }
    showToast(comment ? 'Comment saved' : 'Highlight saved', 1800)
    if (!source && sel.sourcePromise) {
      void sel.sourcePromise.then(async (resolvedSource) => {
        if (resolvedSource && state.workspace?.workspaceId === workspaceId) {
          await orca.plugin.request('notes.update', {
            projectDir, target, id: optimisticId, source: resolvedSource
          }, { timeoutMs: 120_000 })
        }
      }).catch(() => {
        showToast('Could not save the source location')
      }).finally(() => {
        pendingSources.delete(optimisticId)
        renderNotesUI()
      })
    }
  } catch (err) {
    pendingSources.delete(optimisticId)
    pendingNotes.delete(optimisticId)
    // Roll back optimistic note and restore popover with user's typed comment
    if (state.projectDir === projectDir && state.target === target) {
      state.notes = state.notes.filter((n) => n.id !== optimisticId)
      if (state.selectedNoteId === optimisticId) state.selectedNoteId = null
      pdfView.setNotes(state.notes, state.selectedNoteId)
      renderNotesUI()
    }
    if (state.projectDir === projectDir && state.target === target) {
      void openSelectionPopover(sel)
      refs.popoverComment.value = comment
    }
    showToast(`Failed to save note: ${err.message || err}`, 4000)
  }
}

// --- Worker RPC Operations ---

async function loadInitialState({ rescan = false, loadContent = true, preferCache = false } = {}) {
  try {
    const ws = await orca.plugin.request(
      'state.get',
      { rescan, fast: preferCache && !rescan },
      { timeoutMs: 60_000 }
    )
    applyWorkspaceState(ws, { adoptDefaultProject: loadContent })
    if (!loadContent) return ws
    if (state.projectDir && state.target) {
      await Promise.all([
        loadDocumentTree(),
        loadNotes(),
        loadPdfIfAvailable({ preferCache })
      ])
    } else if (ws.remoteError) {
      pdfView.clear(`Remote workspace connection error: ${ws.remoteError}`)
    } else {
      pdfView.clear(
        `No LaTeX project (\\documentclass) found in workspace "${ws.workspaceName || ''}" (${ws.workspacePath || ''}).`
      )
    }
    return ws
  } catch (err) {
    pdfView.clear(`Failed to connect to TeX Studio worker: ${err.message || err}`)
    return null
  }
}

function applyWorkspaceState(ws, { adoptDefaultProject = true } = {}) {
  if (state.workspace?.workspaceId !== ws.workspaceId) state.checkedNoteIds.clear()
  state.workspace = ws
  if (ws.settings) {
    state.engine = ws.settings.engine || 'auto'
    state.livePreview = ws.settings.livePreviewInEditor ?? true
    state.defaultColor = ws.settings.defaultHighlightColor || 'yellow'
  }
  if (adoptDefaultProject) {
    if (!state.projectDir || !ws.projects.some((p) => p.projectDir === state.projectDir)) {
      state.projectDir = ws.activeProjectDir
      state.target = ws.activeTarget
    }
  }
  renderWorkspaceSelectors()
  renderNotesUI()
}

async function selectProject(projectDir, target) {
  try {
    const ws = await orca.plugin.request('state.selectProject', { projectDir, target })
    state.projectDir = ws.activeProjectDir
    state.target = ws.activeTarget
    state.checkedNoteIds.clear()
    applyWorkspaceState(ws)
    scheduleSaveViewState()
    await Promise.all([loadDocumentTree(), loadNotes(), loadPdfIfAvailable({ preferCache: true })])
    if (MODE === 'panel' && state.panelTab === 'tex' && state.target) {
      await openLinkedFile(state.target)
    }
  } catch (err) {
    showToast(`Switch failed: ${err.message || err}`)
  }
}

let liveCompileRevision = 0

function scheduleLivePreviewCompile(nextText) {
  if (!state.livePreview || !state.projectDir || !state.target || !state.activeRelFile) return
  if (state.engine === 'script') return // build scripts run on saved files
  if (liveCompileTimer) clearTimeout(liveCompileTimer)
  const delay = state.workspace?.settings?.compileDebounceMs || 1200
  const selection = {
    revision: ++liveCompileRevision,
    workspaceId: state.workspace?.workspaceId,
    projectDir: state.projectDir,
    target: state.target,
    relFile: state.activeRelFile,
    text: nextText
  }
  liveCompileTimer = setTimeout(() => {
    liveCompileTimer = null
    submitLiveCompile(selection)
  }, delay)
}

const submitLiveCompile = createLatestTask(async (selection) => {
  if (!state.livePreview || state.engine === 'script' ||
      state.workspace?.workspaceId !== selection.workspaceId ||
      selection.revision !== liveCompileRevision || state.projectDir !== selection.projectDir ||
      state.target !== selection.target || state.activeRelFile !== selection.relFile) return
  await triggerCompile({ shadow: true, overlayText: selection.text })
})

async function triggerCompile({ shadow = false, overlayText = null } = {}) {
  if (!state.projectDir || !state.target) {
    showToast('Select a TeX project first.')
    return
  }
  const overlay =
    shadow && state.activeRelFile && typeof overlayText === 'string' && state.engine !== 'script'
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
      await loadPdfIfAvailable()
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

async function loadPdfIfAvailable({ preferCache = false } = {}) {
  pdfLoadRequested = true
  pdfLoadPreferCache = preferCache
  if (pdfLoadPromise) return pdfLoadPromise
  pdfLoadPromise = (async () => {
    while (pdfLoadRequested) {
      const useCache = pdfLoadPreferCache
      pdfLoadRequested = false
      pdfLoadPreferCache = false
      await loadPdf({ preferCache: useCache })
    }
  })()
  try {
    await pdfLoadPromise
  } finally {
    pdfLoadPromise = null
  }
}

async function loadPdf({ preferCache = false } = {}) {
  if (!state.projectDir || !state.target) return
  const projectDir = state.projectDir
  const target = state.target
  const isCurrent = () => state.projectDir === projectDir && state.target === target
  if (!pdfView.pdfDoc) pdfView.clear('Loading PDF…')
  try {
    const meta = await orca.plugin.request('pdf.meta', {
      projectDir,
      target,
      preferCache
    })
    if (!isCurrent()) return
    if (!meta?.exists || meta.totalChunks === 0) {
      pdfView.clear(`No PDF for ${state.target}. Click ▶ Compile to build.`)
      return
    }
    if (meta.hash && meta.hash === state.pdfHash && pdfView.pdfDoc) return

    const chunks = new Array(meta.totalChunks)
    // When served from worker RAM cache (chunkSize 512 KiB) or local disk, stream 4 chunks in parallel
    const servedFromRam = meta.chunkSize >= 524_288
    const batchSize = state.workspace?.isRemote && !servedFromRam ? 1 : 4
    for (let i = 0; i < meta.totalChunks; i += batchSize) {
      const batch = []
      for (let j = i; j < Math.min(meta.totalChunks, i + batchSize); j++) {
        batch.push(
          orca.plugin
            .request(
              'pdf.chunk',
              {
                projectDir,
                target,
                index: j,
                chunkSize: meta.chunkSize,
                hash: meta.hash
              },
              { timeoutMs: 45_000 }
            )
            .then((res) => {
              chunks[j] = base64ToUint8Array(res.dataBase64 || '')
            })
        )
      }
      await Promise.all(batch)
      if (!isCurrent()) return
      const empty = refs.pdfScroll.querySelector('.empty-state')
      if (empty && !pdfView.pdfDoc) {
        empty.textContent = 'Loading PDF… ' + Math.min(i + batchSize, meta.totalChunks) + ' / ' + meta.totalChunks
      }
    }

    const totalLen = chunks.reduce((acc, c) => acc + (c?.byteLength || 0), 0)
    if (totalLen !== meta.size) throw new Error('Incomplete PDF transfer')
    const merged = new Uint8Array(totalLen)
    let offset = 0
    for (const c of chunks) {
      if (!c) continue
      merged.set(c, offset)
      offset += c.byteLength
    }

    await pdfView.loadBytes(merged, meta.hash)
    if (!isCurrent()) return
    state.pdfHash = meta.hash
    pdfView.setNotes(state.notes, state.selectedNoteId)
  } catch (err) {
    if (isCurrent()) {
      state.pdfHash = null
      pdfView.clear(`Failed to render PDF: ${err.message || err}`)
    }
  }
}

async function loadNotes({ force = false } = {}) {
  if (!state.projectDir || !state.target) return
  const projectDir = state.projectDir
  const target = state.target
  const version = notesChangeVersion
  try {
    const res = await orca.plugin.request(
      'notes.list',
      {
        projectDir,
        target,
        force
      },
      { timeoutMs: 120_000 }
    )
    if (state.projectDir !== projectDir || state.target !== target || notesChangeVersion !== version) return
    state.notes = mergePendingNotes(res.notes || [], projectDir, target)
    state.relMdPath = res.relMdPath || '.texnote/notes.md'
    pdfView.setNotes(state.notes, state.selectedNoteId)
    renderNotesUI()
  } catch {
    // ignore
  }
}

async function updateNote(id, patch) {
  const projectDir = state.projectDir
  const target = state.target
  const workspaceId = state.workspace?.workspaceId
  const previous = state.notes.find((note) => note.id === id)
  if (!projectDir || !target || !previous) return
  const update = { projectDir, target, id, patch }
  pendingNoteUpdates.push(update)
  notesChangeVersion++
  const key = JSON.stringify([workspaceId, projectDir, target, id])
  const preceding = noteUpdateQueues.get(key) || Promise.resolve()
  state.notes = state.notes.map((n) => (n.id === id ? { ...n, ...patch } : n))
  pdfView.setNotes(state.notes, state.selectedNoteId)
  renderNotesUI()
  const request = preceding.then(() => orca.plugin.request(
    'notes.update',
    { projectDir, target, id, ...patch },
    { timeoutMs: 120_000 }
  ))
  const settled = request.catch(() => {})
  noteUpdateQueues.set(key, settled)
  try {
    const res = await request
    pendingNoteUpdates.splice(pendingNoteUpdates.indexOf(update), 1)
    if (state.workspace?.workspaceId === workspaceId && state.projectDir === projectDir && state.target === target) {
      state.notes = mergePendingNotes(res.notes || state.notes, projectDir, target)
      pdfView.setNotes(state.notes, state.selectedNoteId)
      renderNotesUI()
    }
  } catch (err) {
    pendingNoteUpdates.splice(pendingNoteUpdates.indexOf(update), 1)
    if (state.workspace?.workspaceId === workspaceId && state.projectDir === projectDir && state.target === target) {
      state.notes = state.notes.map((note) => {
        if (note.id !== id) return note
        const restored = { ...note }
        for (const field of Object.keys(patch)) {
          if (restored[field] === patch[field]) restored[field] = previous[field]
        }
        return restored
      })
      state.notes = mergePendingNotes(state.notes, projectDir, target)
      pdfView.setNotes(state.notes, state.selectedNoteId)
      renderNotesUI()
    }
    showToast(`Failed to update note: ${err.message || err}`, 3500)
  } finally {
    if (noteUpdateQueues.get(key) === settled) noteUpdateQueues.delete(key)
  }
}

async function deleteNote(id) {
  notesChangeVersion++
  const prevNotes = state.notes
  state.checkedNoteIds.delete(id)
  if (state.selectedNoteId === id) state.selectedNoteId = null
  state.notes = state.notes.filter((n) => n.id !== id)
  pdfView.setNotes(state.notes, state.selectedNoteId)
  renderNotesUI()
  try {
    const res = await orca.plugin.request(
      'notes.delete',
      {
        projectDir: state.projectDir,
        target: state.target,
        id
      },
      { timeoutMs: 120_000 }
    )
    state.notes = mergePendingNotes(res.notes || state.notes, state.projectDir, state.target)
    pdfView.setNotes(state.notes, state.selectedNoteId)
    renderNotesUI()
  } catch (err) {
    state.notes = prevNotes
    pdfView.setNotes(state.notes, state.selectedNoteId)
    renderNotesUI()
    showToast(`Failed to delete note: ${err.message || err}`, 3500)
  }
}

async function copySelectedNotes() {
  const selected = state.notes.filter((note) => state.checkedNoteIds.has(note.id))
  if (selected.length === 0) return
  const text = formatSelectedNotes(selected, state.projectDir)
  const input = document.createElement('textarea')
  input.value = text
  input.setAttribute('readonly', '')
  input.style.position = 'fixed'
  input.style.left = '-9999px'
  document.body.append(input)
  input.select()
  let copied = false
  try {
    copied = document.execCommand('copy')
  } catch {
    // Some embedded editors disable the copy command.
  } finally {
    input.remove()
  }
  if (!copied) {
    try {
      await navigator.clipboard.writeText(text)
      copied = true
    } catch {
      // Offer a selectable copy when clipboard access is unavailable.
    }
  }
  if (copied) {
    showToast('Copied ' + selected.length + ' comment(s)')
    return
  }

  const dialog = document.createElement('dialog')
  dialog.style.cssText = 'width:min(600px,90vw);padding:20px;border:1px solid #888;border-radius:8px'
  const instructions = document.createElement('p')
  instructions.textContent = 'Select and copy the text below with Cmd+C or Ctrl+C.'
  const content = document.createElement('textarea')
  content.className = 'ts-textarea'
  content.value = text
  content.readOnly = true
  content.rows = 14
  content.style.width = '100%'
  const close = document.createElement('button')
  close.className = 'ts-btn'
  close.textContent = 'Close'
  close.addEventListener('click', () => dialog.close())
  dialog.addEventListener('close', () => dialog.remove())
  dialog.append(instructions, content, close)
  document.body.append(dialog)
  dialog.showModal()
  content.focus()
  content.select()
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
      showToast('SyncTeX could not resolve source line (try recompiling with Auto/LuaLaTeX).')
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
  // In Editor mode, switch the left TeX editor in-place to the linked file right beside the PDF!
  if (MODE === 'editor') {
    await openLinkedFile(relPath, line)
    showToast(`Jumped to ${relPath}:${line}`)
    return
  }
  if (MODE === 'panel' && state.panelTab === 'tex') {
    await openLinkedFile(relPath, line)
    return
  }
  // In Panel PDF/Notes tab, open in Orca's native editor tab (or fallback to Quick TeX)
  try {
    await orca.plugin.request('tex.openInEditor', {
      projectDir: state.projectDir,
      relPath
    })
    showToast(`Opened ${relPath} (line ${line})`)
  } catch {
    if (MODE === 'panel') {
      switchPanelTab('tex')
      await openLinkedFile(relPath, line)
    }
  }
}

// --- Bootstrap ---

async function boot() {
  buildShell()

  // Restore saved UI layout, zoom, scroll position, and preferences across tab switches
  let savedView = null
  try {
    savedView = await orca.storage.get(`ui-view:${MODE}`)
  } catch {
    savedView = null
  }
  if (savedView && typeof savedView === 'object') {
    if (typeof savedView.showTreeSidebar === 'boolean') state.showTreeSidebar = savedView.showTreeSidebar
    if (typeof savedView.showNotesDrawer === 'boolean') state.showNotesDrawer = savedView.showNotesDrawer
    if (typeof savedView.engine === 'string') state.engine = savedView.engine
    if (typeof savedView.fitWidth === 'boolean') pdfView.fitWidth = savedView.fitWidth
    if (typeof savedView.zoom === 'number' && savedView.zoom >= 0.45 && savedView.zoom <= 3.0) {
      pdfView.scale = savedView.zoom
    }
    if (MODE === 'panel' && savedView.panelTab) {
      state.panelTab = savedView.panelTab
      if (refs.panelTabs) {
        refs.panelTabs.querySelectorAll('.panel-tab').forEach((btn) => {
          btn.classList.toggle('active', btn.dataset.tab === state.panelTab)
        })
      }
    }
    applyLayoutVisibility()
  }

  orca.plugin.on('workspace.updated', (ws) => {
    applyWorkspaceState(ws)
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
      void loadPdfIfAvailable({ preferCache: false })
    }
  })
  orca.plugin.on('notes.changed', (ev) => {
    if (ev.projectDir === state.projectDir && ev.target === state.target) {
      notesChangeVersion++
      state.notes = mergePendingNotes(ev.notes || [], ev.projectDir, ev.target)
      pdfView.setNotes(state.notes, state.selectedNoteId)
      renderNotesUI()
    }
  })

  if (MODE === 'editor' && orca.document) {
    const docSession = await startTexDocumentSession()
    state.docSession = docSession
    texEditor.setReadOnly(docSession.readOnly)
    texEditor.setValue(docSession.value, { preserveSelection: false })

    docSession.onReplace((nextText) => {
      if (isEditingTabSessionFile()) {
        texEditor.setValue(nextText, { preserveSelection: true })
      }
    })

    // Single fast matchDocument call (hits worker RAM docMatchCache in <1ms on tab switch!)
    let matched = false
    let matchDiag = ''
    try {
      const match = await orca.plugin.request(
        'tex.matchDocument',
        { text: docSession.value },
        { timeoutMs: 60_000 }
      )
      if (match?.matched) {
        matched = true
        if (match.state) {
          applyWorkspaceState(match.state, { adoptDefaultProject: false })
        }
        // Preserve user's saved engine/mode choices over settings defaults
        if (savedView?.engine) state.engine = savedView.engine
        state.projectDir = match.projectDir
        state.target = match.target
        state.tabRelFile = match.relFile
        state.activeRelFile = match.relFile
        if (
          savedView &&
          savedView.projectDir === state.projectDir &&
          savedView.target === state.target &&
          typeof savedView.scrollRatio === 'number'
        ) {
          pdfView.setPendingScrollRatio(savedView.scrollRatio)
        }
        renderWorkspaceSelectors()
        await Promise.all([
          loadDocumentTree(),
          loadNotes(),
          loadPdfIfAvailable({ preferCache: true })
        ])
      } else if (match?.diagnostics) {
        matchDiag = match.diagnostics
      }
    } catch (err) {
      matchDiag = `tex.matchDocument threw: ${err.message || err}`
      showToast(`Document match error: ${err.message || err}`, 4000)
    }

    if (!matched) {
      const ws = await loadInitialState({ loadContent: false, preferCache: true })
      state.projectDir = null
      state.target = null
      state.tabRelFile = null
      state.activeRelFile = null
      state.docTree = null
      renderWorkspaceSelectors()
      renderTreeUI()
      const diagText =
        matchDiag ||
        `v0.3.1 | workspace=${ws?.workspaceName || '(none)'} host=${ws?.hostId || 'local'} path=${ws?.workspacePath || ''} err=${ws?.remoteError || 'none'}`
      refs.logPre.textContent = diagText
      refs.pdfScroll.innerHTML = ''
      const box = document.createElement('div')
      box.className = 'empty-state'
      box.style.alignItems = 'stretch'
      box.style.textAlign = 'left'
      box.style.maxWidth = '560px'
      box.innerHTML = `
        <strong style="color:var(--ts-fg);">TeX Studio v0.3.1 — Could not auto-match this .tex file</strong>
        <div style="font-size:11.5px;">Select the Workspace and Project in the top bar, or copy these diagnostics:</div>
        <pre id="unmatched-diag" style="font-family:var(--ts-font-mono);font-size:10.5px;background:var(--ts-card);border:1px solid var(--ts-border);border-radius:6px;padding:8px;white-space:pre-wrap;word-break:break-all;max-height:240px;overflow:auto;"></pre>
        <div><button id="btn-copy-diag" class="ts-btn sm primary">Copy Diagnostics</button></div>
      `
      box.querySelector('#unmatched-diag').textContent = diagText
      box.querySelector('#btn-copy-diag').addEventListener('click', () => {
        void navigator.clipboard.writeText(diagText).then(() => showToast('Diagnostics copied'))
      })
      refs.pdfScroll.append(box)
      showToast('Could not auto-match this .tex file — see diagnostics in PDF pane.', 4500)
    }
  } else {
    if (savedView && typeof savedView.scrollRatio === 'number') {
      pdfView.setPendingScrollRatio(savedView.scrollRatio)
    }
    await loadInitialState({ loadContent: true, preferCache: true })
  }
}

void boot()
