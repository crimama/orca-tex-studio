import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { TexBuildScript, TexDocNode, TexHeading } from './protocol'

function stripComment(line: string): string {
  return line.replace(/(^|[^\\])%.*/, '$1')
}

export function extractTexHeadings(content: string): TexHeading[] {
  const headings: TexHeading[] = []
  const lines = content.split(/\r?\n/)
  const levelMap: Record<string, number> = {
    chapter: 0,
    section: 1,
    subsection: 2,
    subsubsection: 3,
    paragraph: 4
  }
  for (let i = 0; i < lines.length; i++) {
    const clean = stripComment(lines[i])
    const m = clean.match(/\\(chapter|section|subsection|subsubsection|paragraph)\*?(?:\[[^\]]*\])?\{([^}]*)\}/)
    if (m) {
      headings.push({
        level: levelMap[m[1]] ?? 1,
        title: m[2].replace(/\s+/g, ' ').trim(),
        line: i + 1
      })
    }
  }
  return headings
}

type IncludeRef = {
  raw: string
  line: number
  kind: 'tex' | 'bib'
}

export function extractTexIncludes(content: string): IncludeRef[] {
  const refs: IncludeRef[] = []
  const lines = content.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const clean = stripComment(lines[i])
    const texMatches = clean.matchAll(/\\(?:input|include|subfile)\{([^}]+)\}/g)
    for (const m of texMatches) {
      const raw = m[1].trim()
      if (raw && !raw.includes('..')) {
        refs.push({ raw, line: i + 1, kind: 'tex' })
      }
    }
    const bibMatches = clean.matchAll(/\\(?:bibliography|addbibresource)\{([^}]+)\}/g)
    for (const m of bibMatches) {
      for (const part of m[1].split(',')) {
        const raw = part.trim()
        if (raw && !raw.includes('..')) {
          refs.push({ raw, line: i + 1, kind: 'bib' })
        }
      }
    }
  }
  return refs
}

async function resolveIncludeRelPath(
  projectDir: string,
  ref: IncludeRef
): Promise<{ relPath: string; exists: boolean }> {
  const normalized = ref.raw.replace(/\\/g, '/')
  const candidates =
    ref.kind === 'bib'
      ? normalized.endsWith('.bib')
        ? [normalized]
        : [`${normalized}.bib`, normalized]
      : /\.(tex|ltx)$/i.test(normalized)
        ? [normalized]
        : [`${normalized}.tex`, normalized]

  for (const cand of candidates) {
    try {
      await fs.access(path.join(projectDir, cand))
      return { relPath: cand, exists: true }
    } catch {
      // try next
    }
  }
  return { relPath: candidates[0], exists: false }
}

function classifyNodeKind(relPath: string, isRoot: boolean, refKind: 'tex' | 'bib'): TexDocNode['kind'] {
  if (isRoot) return 'root'
  if (refKind === 'bib' || /\.bib$/i.test(relPath)) return 'bib'
  if (/preamble/i.test(path.basename(relPath))) return 'preamble'
  return 'section'
}

export async function buildTexDocumentTree(
  projectDir: string,
  target: string
): Promise<TexDocNode> {
  const visited = new Set<string>()

  async function walk(
    relPath: string,
    isRoot: boolean,
    refKind: 'tex' | 'bib',
    includedFrom: string | null,
    includeLine: number | null,
    depth: number
  ): Promise<TexDocNode> {
    const label = path.basename(relPath)
    const kind = classifyNodeKind(relPath, isRoot, refKind)
    if (visited.has(relPath) || depth > 5) {
      return {
        relPath,
        label,
        kind,
        exists: true,
        includedFrom,
        includeLine,
        headings: [],
        children: []
      }
    }
    visited.add(relPath)

    let content = ''
    let exists = true
    try {
      content = await fs.readFile(path.join(projectDir, relPath), 'utf8')
    } catch {
      exists = false
    }

    const headings = exists && refKind === 'tex' ? extractTexHeadings(content) : []
    const children: TexDocNode[] = []

    if (exists && refKind === 'tex') {
      const refs = extractTexIncludes(content)
      for (const ref of refs) {
        const resolved = await resolveIncludeRelPath(projectDir, ref)
        // Skip bundled IEEEabrv.bib unless it's explicitly edited or keep only existing bibs
        if (ref.kind === 'bib' && !resolved.exists) continue
        const child = await walk(
          resolved.relPath,
          false,
          ref.kind,
          relPath,
          ref.line,
          depth + 1
        )
        children.push(child)
      }
    }

    return {
      relPath,
      label,
      kind,
      exists,
      includedFrom,
      includeLine,
      headings,
      children
    }
  }

  return await walk(target, true, 'tex', null, null, 0)
}

export async function detectBuildScripts(
  projectDir: string,
  targets: string[]
): Promise<TexBuildScript[]> {
  const scripts: TexBuildScript[] = []
  let entries: string[] = []
  try {
    entries = await fs.readdir(projectDir)
  } catch {
    return scripts
  }
  const entrySet = new Set(entries)

  if (entrySet.has('build_pdf_ko.sh')) {
    const koTarget = targets.find((t) => /ko|kor/i.test(t)) || null
    scripts.push({
      label: 'build_pdf_ko.sh',
      command: 'sh build_pdf_ko.sh',
      forTarget: koTarget
    })
  }
  if (entrySet.has('build_pdf.sh')) {
    const mainTarget = targets.find((t) => t === 'main.tex') || targets[0] || null
    scripts.push({
      label: 'build_pdf.sh',
      command: 'sh build_pdf.sh',
      forTarget: mainTarget
    })
  }
  if (entrySet.has('Makefile')) {
    try {
      const mk = await fs.readFile(path.join(projectDir, 'Makefile'), 'utf8')
      if (/^ko\s*:/m.test(mk)) {
        const koTarget = targets.find((t) => /ko/i.test(t)) || null
        scripts.push({ label: 'make ko', command: 'make ko', forTarget: koTarget })
      }
      if (/^kor\s*:/m.test(mk)) {
        const korTarget = targets.find((t) => t === 'main.tex') || null
        scripts.push({ label: 'make kor', command: 'make kor', forTarget: korTarget })
      }
      if (/^eng\s*:/m.test(mk)) {
        const engTarget = targets.find((t) => /eng/i.test(t)) || null
        scripts.push({ label: 'make eng', command: 'make eng', forTarget: engTarget })
      }
      if (/^all\s*:/m.test(mk) && !scripts.some((s) => s.command === 'make all')) {
        scripts.push({ label: 'make all', command: 'make all', forTarget: null })
      }
    } catch {
      // ignore
    }
  }
  return scripts
}

export function selectBuildScriptForTarget(
  scripts: TexBuildScript[],
  target: string
): TexBuildScript | null {
  if (!scripts || scripts.length === 0) return null
  const exact = scripts.find((s) => s.forTarget === target)
  if (exact) return exact
  const stem = path.basename(target).replace(/\.(tex|ltx)$/i, '').toLowerCase()
  if (stem.includes('ko')) {
    const ko = scripts.find((s) => /ko/i.test(s.label))
    if (ko) return ko
  }
  if (stem.includes('eng')) {
    const eng = scripts.find((s) => /eng/i.test(s.label))
    if (eng) return eng
  }
  return scripts.find((s) => !s.forTarget) || scripts[0]
}
