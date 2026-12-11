import * as crypto from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { HighlightColor, NoteSentRecord, TexNote } from './protocol'

export function getTargetStem(target: string): string {
  const base = path.basename(target)
  return base.replace(/\.(tex|ltx)$/i, '') || 'main'
}

export function getTexnoteDir(projectDir: string): string {
  return path.join(projectDir, '.texnote')
}

export function getNotesPaths(projectDir: string, target: string): {
  dir: string
  jsonPath: string
  mdPath: string
  relMdPath: string
  relJsonPath: string
} {
  const dir = getTexnoteDir(projectDir)
  const stem = getTargetStem(target)
  const isDefaultMain = stem === 'main'
  const jsonName = isDefaultMain ? 'notes.json' : `notes-${stem}.json`
  const mdName = isDefaultMain ? 'notes.md' : `notes-${stem}.md`
  return {
    dir,
    jsonPath: path.join(dir, jsonName),
    mdPath: path.join(dir, mdName),
    relJsonPath: path.posix.join('.texnote', jsonName),
    relMdPath: path.posix.join('.texnote', mdName)
  }
}

export async function readSavedTarget(projectDir: string): Promise<string | null> {
  try {
    const raw = await fs.readFile(path.join(getTexnoteDir(projectDir), 'target.json'), 'utf8')
    const parsed = JSON.parse(raw) as { target?: unknown }
    return typeof parsed?.target === 'string' && parsed.target.trim() ? parsed.target.trim() : null
  } catch {
    return null
  }
}

export async function writeSavedTarget(projectDir: string, target: string): Promise<void> {
  const dir = getTexnoteDir(projectDir)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    path.join(dir, 'target.json'),
    JSON.stringify({ target }),
    'utf8'
  )
}

export async function recordBuildRevision(
  projectDir: string,
  target: string,
  pdfHash: string
): Promise<void> {
  const dir = getTexnoteDir(projectDir)
  await fs.mkdir(dir, { recursive: true })
  const buildPath = path.join(dir, 'build.json')
  let data: { targets?: Record<string, { revision: string; at: string }> } = {}
  try {
    const raw = await fs.readFile(buildPath, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') data = parsed
  } catch {
    // ignore missing or corrupt build.json
  }
  const targets = data.targets && typeof data.targets === 'object' ? { ...data.targets } : {}
  targets[target] = { revision: pdfHash, at: new Date().toISOString() }
  await fs.writeFile(buildPath, JSON.stringify({ ...data, targets }), 'utf8')
}

export function generateNoteId(): string {
  const ts = Date.now().toString(36)
  const rand = crypto.randomBytes(6).toString('base64url').replace(/[^a-z0-9]/gi, '').toLowerCase()
  return `memo-${ts}-${rand.slice(0, 10)}`
}

function normalizeNote(raw: Record<string, unknown>, fallbackIndex: number): TexNote {
  const rects = Array.isArray(raw.rects) ? raw.rects : []
  const highlights = Array.isArray(raw.highlights)
    ? raw.highlights
    : rects.length > 0
      ? [{ page: Number(raw.page) || 1, rects }]
      : undefined
  const status = raw.status === 'resolved' ? 'resolved' : 'open'
  const color = typeof raw.color === 'string' ? (raw.color as HighlightColor) : undefined
  return {
    ...raw,
    id: typeof raw.id === 'string' && raw.id ? raw.id : `memo-legacy-${fallbackIndex}`,
    page: Math.max(1, Number(raw.page) || 1),
    quote: typeof raw.quote === 'string' ? raw.quote : '',
    rects: rects as TexNote['rects'],
    highlights: highlights as TexNote['highlights'],
    comment: typeof raw.comment === 'string' ? raw.comment : '',
    color,
    status
  }
}

export async function readNotes(projectDir: string, target: string): Promise<TexNote[]> {
  const { jsonPath } = getNotesPaths(projectDir, target)
  try {
    const raw = await fs.readFile(jsonPath, 'utf8')
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) throw new Error(`Invalid notes file: ${jsonPath}`)
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item, idx) => normalizeNote(item, idx))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export function renderNotesMarkdown(target: string, notes: TexNote[]): string {
  const pdfName = `${getTargetStem(target)}.pdf`
  const lines: string[] = [`# PDF memos on ${pdfName}`, '']
  if (notes.length === 0) {
    return lines.join('\n')
  }
  notes.forEach((note, idx) => {
    const metaParts = [`page ${note.page}`, note.status]
    if (note.color && note.color !== 'yellow') metaParts.push(note.color)
    lines.push(`## Memo ${idx + 1} (${metaParts.join(', ')})`)
    if (note.source?.path) {
      const lineSpec = note.source.endLine && note.source.endLine !== note.source.line
        ? `${note.source.line}-${note.source.endLine}`
        : `${note.source.line}`
      lines.push(`Source: ${note.source.path}:${lineSpec}`)
    }
    if (note.quote.trim()) {
      for (const qLine of note.quote.trim().split(/\r?\n/)) {
        lines.push(`> ${qLine}`)
      }
      lines.push('')
    }
    if (note.comment.trim()) {
      lines.push(note.comment.trim())
      lines.push('')
    } else {
      lines.push('(Highlight only — no comment text)')
      lines.push('')
    }
  })
  return lines.join('\n')
}

export async function writeNotes(
  projectDir: string,
  target: string,
  notes: TexNote[]
): Promise<{ jsonPath: string; mdPath: string; relMdPath: string }> {
  const paths = getNotesPaths(projectDir, target)
  await fs.mkdir(paths.dir, { recursive: true })
  const jsonContent = JSON.stringify(notes, null, 2) + '\n'
  const mdContent = renderNotesMarkdown(target, notes)
  // Atomic-ish write via temp file to avoid partial reads by AI CLIs
  const tmpJson = `${paths.jsonPath}.tmp-${process.pid}`
  const tmpMd = `${paths.mdPath}.tmp-${process.pid}`
  await fs.writeFile(tmpJson, jsonContent, 'utf8')
  await fs.rename(tmpJson, paths.jsonPath)
  await fs.writeFile(tmpMd, mdContent, 'utf8')
  await fs.rename(tmpMd, paths.mdPath)
  return { jsonPath: paths.jsonPath, mdPath: paths.mdPath, relMdPath: paths.relMdPath }
}

export function formatNotesForAi(options: {
  workspacePath: string | null
  projectDir: string
  target: string
  allNotes: TexNote[]
  selectedNotes: TexNote[]
  style: 'inline' | 'pointer'
  instruction?: string
}): string {
  const { workspacePath, projectDir, target, allNotes, selectedNotes, style, instruction } = options
  const paths = getNotesPaths(projectDir, target)
  const relProject = workspacePath
    ? path.relative(workspacePath, projectDir).replace(/\\/g, '/') || '.'
    : projectDir
  const mdRef = relProject === '.' ? paths.relMdPath : `${relProject}/${paths.relMdPath}`
  const pdfName = `${getTargetStem(target)}.pdf`

  const indexById = new Map<string, number>()
  allNotes.forEach((n, idx) => indexById.set(n.id, idx + 1))

  const headerInstruction =
    instruction?.trim() ||
    'Please review and address the following PDF highlight/comment review notes in the LaTeX source.'

  if (style === 'pointer') {
    const memoRefs = selectedNotes.map((n) => {
      const num = indexById.get(n.id)
      const loc = n.source?.path ? `${n.source.path}:${n.source.line}` : `page ${n.page}`
      return num ? `Memo ${num} (${loc})` : `${n.id} (${loc})`
    })
    return [
      headerInstruction,
      `Project: ${relProject} (target: ${target}, PDF: ${pdfName})`,
      `Notes file: ${mdRef}`,
      `Target items: ${memoRefs.join(', ')}`,
      'Read the notes file above for exact quotes, source locations, and comments, then edit the referenced .tex files accordingly.'
    ].join('\n')
  }

  const blocks: string[] = [
    headerInstruction,
    `Project: ${relProject} (target: ${target}, PDF: ${pdfName})`,
    `Synced notes file: ${mdRef}`,
    ''
  ]

  for (const note of selectedNotes) {
    const num = indexById.get(note.id)
    const label = num ? `Memo ${num}` : note.id
    const srcPath = note.source?.path
      ? relProject === '.'
        ? `${note.source.path}:${note.source.line}`
        : `${relProject}/${note.source.path}:${note.source.line}`
      : null
    blocks.push(`### ${label} (page ${note.page}, ${note.status})`)
    if (srcPath) blocks.push(`- Source: \`${srcPath}\``)
    if (note.quote.trim()) {
      const compactQuote = note.quote.trim().replace(/\r?\n/g, ' ')
      blocks.push(`- Highlighted text: "${compactQuote}"`)
    }
    if (note.comment.trim()) {
      blocks.push(`- Comment: ${note.comment.trim()}`)
    } else {
      blocks.push(`- Comment: (Highlighted passage — please review clarity/correctness)`)
    }
    blocks.push('')
  }

  return blocks.join('\n').trim()
}

export function appendSentRecord(note: TexNote, record: NoteSentRecord): TexNote {
  const prev = Array.isArray(note.sentTo) ? note.sentTo : []
  return {
    ...note,
    sentTo: [...prev, record],
    updatedAt: record.at
  }
}
