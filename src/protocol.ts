export type HighlightColor = 'yellow' | 'green' | 'blue' | 'pink' | 'orange'

export type NormRect = {
  x: number
  y: number
  w: number
  h: number
}

export type NoteSource = {
  path: string
  line: number
  endLine?: number
}

export type NoteAnchor = {
  version: 1
  text: string
  prefix: string
  suffix: string
}

export type NoteSentRecord = {
  agent?: string | null
  terminalId?: string | null
  title?: string | null
  at: string
  mode?: 'insert' | 'submit' | 'launch'
}

export type TexNote = {
  id: string
  page: number
  quote: string
  rects: NormRect[]
  highlights?: Array<{ page: number; rects: NormRect[] }>
  comment: string
  color?: HighlightColor
  kind?: 'text' | 'box'
  source?: NoteSource | null
  status: 'open' | 'resolved'
  createdAt?: string
  updatedAt?: string
  sentTo?: NoteSentRecord[]
  anchorPdf?: string
  anchorState?: string
  anchor?: NoteAnchor
  [key: string]: unknown
}

export type TexHeading = {
  level: number
  title: string
  line: number
}

export type TexDocNode = {
  relPath: string
  label: string
  kind: 'root' | 'preamble' | 'section' | 'bib' | 'other'
  exists: boolean
  includedFrom?: string | null
  includeLine?: number | null
  headings: TexHeading[]
  children: TexDocNode[]
}

export type TexBuildScript = {
  label: string
  command: string
  forTarget?: string | null
}

export type TexProject = {
  projectDir: string
  relDir: string
  name: string
  targets: string[]
  defaultTarget: string
  files: string[]
  buildScripts?: TexBuildScript[]
}

export type CompileDiagnostic = {
  file: string
  line: number | null
  severity: 'error' | 'warning'
  message: string
}

export type CompileResult = {
  ok: boolean
  projectDir: string
  target: string
  engine: string
  pdfPath: string | null
  hasPdf: boolean
  pdfSize: number
  pdfMtimeMs: number
  pdfHash: string | null
  durationMs: number
  isShadow: boolean
  diagnostics: CompileDiagnostic[]
  logTail: string
  error?: string
}

export type PdfMeta = {
  exists: boolean
  projectDir: string
  target: string
  pdfPath: string | null
  size: number
  mtimeMs: number
  hash: string | null
  chunkSize: number
  totalChunks: number
  isShadow: boolean
}

export type LiveAgentSession = {
  terminalId: string
  title: string
  agent: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done' | 'terminal'
  stateStartedAt: number
  sessionId?: string | null
  isAgent: boolean
}

export type WorkspaceSummary = {
  id: string
  name: string
  path: string
  branch: string | null
  hostId: string | null
  isRemote: boolean
}

export type WorkspaceState = {
  workspaceId: string | null
  workspaceName: string | null
  workspacePath: string | null
  hostId: string | null
  isRemote: boolean
  platform: string
  branch: string | null
  workspaces: WorkspaceSummary[]
  projects: TexProject[]
  activeProjectDir: string | null
  activeTarget: string | null
  agents: LiveAgentSession[]
  remoteError?: string | null
  settings: {
    engine: string
    texBinDir: string
    autoCompileOnSave: boolean
    livePreviewInEditor: boolean
    compileDebounceMs: number
    defaultSendMode: 'insert' | 'submit'
    defaultPromptStyle: 'inline' | 'pointer'
    defaultHighlightColor: HighlightColor
  }
}

export type SyncEditResult = {
  found: boolean
  path: string | null
  relPath: string | null
  line: number | null
  column: number | null
}

export type SyncViewResult = {
  found: boolean
  page: number | null
  x: number | null
  y: number | null
  w: number | null
  h: number | null
}
