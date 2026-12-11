import { spawn, type ChildProcess } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fsSync from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type {
  CompileDiagnostic,
  CompileResult,
  SyncEditResult,
  SyncViewResult,
  TexProject
} from './protocol'
import { getTargetStem, readSavedTarget, recordBuildRevision } from './texnote'
import { detectBuildScripts, selectBuildScriptForTarget } from './tree'

const SKIP_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.orca',
  '.texnote',
  '.venv',
  'venv',
  'node_modules',
  '__pycache__',
  'dist',
  'build',
  'results',
  'results_remote',
  'checkpoints',
  'wandb',
  'data',
  'datasets'
])

const activeBuilds = new Map<string, ChildProcess>()

function listSubdirsMatching(baseDir: string, depth: number): string[] {
  const found: string[] = []
  try {
    if (!fsSync.existsSync(baseDir)) return found
    const entries = fsSync.readdirSync(baseDir, { withFileTypes: true })
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const full = path.join(baseDir, e.name)
      if (depth <= 1) {
        found.push(full)
      } else {
        found.push(...listSubdirsMatching(full, depth - 1))
      }
    }
  } catch {
    // ignore unreadable directories
  }
  return found
}

export function getCandidateBinDirs(customBinDir?: string): string[] {
  const dirs: string[] = []
  const seen = new Set<string>()
  const add = (dir: string | undefined | null) => {
    if (!dir) return
    const trimmed = dir.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    dirs.push(trimmed)
  }

  if (customBinDir) add(customBinDir)

  const envPath = process.env.PATH || ''
  for (const seg of envPath.split(path.delimiter)) {
    add(seg)
  }

  const home = process.env.HOME || os.homedir()
  if (process.platform === 'win32') {
    add(path.join(home, 'AppData', 'Local', 'Programs', 'MiKTeX', 'miktex', 'bin', 'x64'))
    add('C:\\Program Files\\MiKTeX\\miktex\\bin\\x64')
    for (const yearDir of listSubdirsMatching('C:\\texlive', 1)) {
      add(path.join(yearDir, 'bin', 'windows'))
      add(path.join(yearDir, 'bin', 'win32'))
    }
    for (const binDir of listSubdirsMatching(path.join(home, 'AppData', 'Roaming', 'TinyTeX', 'bin'), 1)) {
      add(binDir)
    }
  } else {
    // Standard Unix, macOS (MacTeX/Homebrew), Linux (TeX Live / TinyTeX) paths
    if (process.platform === 'darwin') {
      add('/Library/TeX/texbin')
      add('/opt/homebrew/bin')
      add('/opt/local/bin')
    }
    add('/usr/local/bin')
    add('/usr/bin')
    add('/bin')
    add('/snap/bin')
    add(path.join(home, '.local', 'bin'))

    for (const tinyDir of listSubdirsMatching(path.join(home, '.TinyTeX', 'bin'), 1)) {
      add(tinyDir)
    }
    for (const tlBase of ['/usr/local/texlive', '/opt/texlive', path.join(home, 'texlive')]) {
      for (const yearDir of listSubdirsMatching(tlBase, 1)) {
        for (const archDir of listSubdirsMatching(path.join(yearDir, 'bin'), 1)) {
          add(archDir)
        }
      }
    }
  }

  return dirs
}

export function resolveTexBinary(command: string, customBinDir?: string): {
  resolved: string | null
  searchPath: string
} {
  const dirs = getCandidateBinDirs(customBinDir)
  const searchPath = dirs.join(path.delimiter)

  // If caller passed an explicit path
  if (command.includes(path.sep) || command.includes('/')) {
    try {
      fsSync.accessSync(command, process.platform === 'win32' ? fsSync.constants.F_OK : fsSync.constants.X_OK)
      return { resolved: command, searchPath }
    } catch {
      return { resolved: null, searchPath }
    }
  }

  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext)
      try {
        fsSync.accessSync(
          candidate,
          process.platform === 'win32' ? fsSync.constants.F_OK : fsSync.constants.X_OK
        )
        return { resolved: candidate, searchPath }
      } catch {
        // continue
      }
    }
  }

  return { resolved: null, searchPath }
}

export async function discoverTexProjects(workspacePath: string, maxDepth = 4): Promise<TexProject[]> {
  const projectsByDir = new Map<string, { targets: Set<string>; files: Set<string> }>()

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(full, depth + 1)
      } else if (entry.isFile() && /\.(tex|ltx)$/i.test(entry.name)) {
        let head = ''
        try {
          const fh = await fs.open(full, 'r')
          const buf = Buffer.alloc(4096)
          const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
          await fh.close()
          head = buf.subarray(0, bytesRead).toString('utf8')
        } catch {
          continue
        }
        // Check if this file is a root TeX file (\documentclass outside comments)
        const isRoot = /^\s*\\documentclass\b/m.test(stripTexComments(head))
        if (isRoot) {
          let proj = projectsByDir.get(dir)
          if (!proj) {
            proj = { targets: new Set(), files: new Set() }
            projectsByDir.set(dir, proj)
          }
          proj.targets.add(entry.name)
        }
      }
    }
  }

  await walk(workspacePath, 0)

  const projects: TexProject[] = []
  for (const [projectDir, info] of projectsByDir.entries()) {
    const files = await collectProjectTexFiles(projectDir)
    const targets = Array.from(info.targets).sort((a, b) => {
      if (a === 'main.tex') return -1
      if (b === 'main.tex') return 1
      return a.localeCompare(b)
    })
    const savedTarget = await readSavedTarget(projectDir)
    const defaultTarget =
      savedTarget && targets.includes(savedTarget) ? savedTarget : targets[0]
    const relDir = path.relative(workspacePath, projectDir).replace(/\\/g, '/') || '.'
    const buildScripts = await detectBuildScripts(projectDir, targets)
    projects.push({
      projectDir,
      relDir,
      name: relDir === '.' ? path.basename(workspacePath) : relDir,
      targets,
      defaultTarget,
      files,
      buildScripts
    })
  }

  projects.sort((a, b) => a.relDir.localeCompare(b.relDir))
  return projects
}

async function collectProjectTexFiles(projectDir: string, maxDepth = 3): Promise<string[]> {
  const result: string[] = []
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(full, depth + 1)
      } else if (entry.isFile() && /\.(tex|ltx|bib|sty|cls)$/i.test(entry.name)) {
        result.push(path.relative(projectDir, full).replace(/\\/g, '/'))
      }
    }
  }
  await walk(projectDir, 0)
  return result.sort()
}

export function stripTexComments(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|[^\\])%.*/, '$1'))
    .join('\n')
}

export function detectEngine(texSource: string, configuredEngine: string, preambleExtra = ''): string {
  if (configuredEngine && configuredEngine !== 'auto') {
    return configuredEngine
  }
  const firstLines = texSource.split(/\r?\n/).slice(0, 20).join('\n')
  const magic = firstLines.match(/^\s*%\s*!TEX\s+(?:TS-)?program\s*=\s*(\w+)/im)
  if (magic) {
    const prog = magic[1].toLowerCase()
    if (['pdflatex', 'lualatex', 'xelatex', 'latexmk'].includes(prog)) return prog
  }
  const combined = stripTexComments(texSource + '\n' + preambleExtra)
  if (
    /\\usepackage(?:\[[^\]]*\])?\{(?:kotex|fontspec|luacode|unicode-math|xeCJK)\}/m.test(combined) ||
    /\\set(?:main|sans|mono)(?:hangul)?font\b/m.test(combined)
  ) {
    return 'lualatex'
  }
  // Korean manuscripts without legacy CJKutf8 package require LuaLaTeX (or XeLaTeX)
  if (/[\uAC00-\uD7A3]/.test(combined) && !/\\usepackage(?:\[[^\]]*\])?\{CJKutf8\}/m.test(combined)) {
    return 'lualatex'
  }
  return 'pdflatex'
}

async function readReferencedPreambles(workDir: string, texSource: string): Promise<string> {
  const beforeDoc = texSource.split(/\\begin\{document\}/)[0] || texSource
  const stripped = stripTexComments(beforeDoc)
  const matches = stripped.matchAll(/\\(?:input|include)\{([^}]+)\}/g)
  const chunks: string[] = []
  for (const m of matches) {
    const rawRef = m[1].trim()
    if (!rawRef || rawRef.includes('..')) continue
    const candidates = rawRef.endsWith('.tex') ? [rawRef] : [`${rawRef}.tex`, rawRef]
    for (const rel of candidates) {
      try {
        const content = await fs.readFile(path.join(workDir, rel), 'utf8')
        chunks.push(content.slice(0, 16_384))
        break
      } catch {
        // try next
      }
    }
  }
  return chunks.join('\n')
}

const BOILERPLATE_LINE_RE =
  /^\\(?:documentclass|usepackage|begin\{document\}|end\{document\}|maketitle|bibliographystyle|bibliography|input|include|tableofcontents|appendix|clearpage|newpage|centering|hline|toprule|midrule|bottomrule)\b/

function distinctiveLines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length >= 12 && !l.startsWith('%') && !BOILERPLATE_LINE_RE.test(l))
}

export async function matchTexDocument(
  projects: TexProject[],
  text: string,
  options: { allowFuzzy?: boolean } = {}
): Promise<{ projectDir: string; relFile: string; target: string; exact: boolean } | null> {
  const { allowFuzzy = true } = options
  const normalizedTarget = text.replace(/\r\n/g, '\n')
  const trimmedTarget = normalizedTarget.trimEnd()
  const targetHash = crypto.createHash('sha256').update(normalizedTarget).digest('hex')
  const trimmedHash = crypto.createHash('sha256').update(trimmedTarget).digest('hex')

  let bestFuzzy: { projectDir: string; relFile: string; target: string; score: number } | null = null
  const targetLines = new Set(distinctiveLines(normalizedTarget))

  for (const project of projects) {
    for (const relFile of project.files) {
      if (!/\.(tex|ltx)$/i.test(relFile)) continue
      const fullPath = path.join(project.projectDir, relFile)
      let content = ''
      try {
        content = (await fs.readFile(fullPath, 'utf8')).replace(/\r\n/g, '\n')
      } catch {
        continue
      }
      const inferredTarget = project.targets.includes(relFile) ? relFile : project.defaultTarget
      const hash = crypto.createHash('sha256').update(content).digest('hex')
      const cTrimHash = crypto.createHash('sha256').update(content.trimEnd()).digest('hex')
      if (hash === targetHash || cTrimHash === trimmedHash) {
        return { projectDir: project.projectDir, relFile, target: inferredTarget, exact: true }
      }
      if (allowFuzzy && targetLines.size >= 2) {
        const fileLines = distinctiveLines(content)
        if (fileLines.length < 2) continue
        let overlap = 0
        for (const l of fileLines) {
          if (targetLines.has(l)) overlap++
        }
        const score = (2 * overlap) / (fileLines.length + targetLines.size)
        if (score >= 0.72 && overlap >= 2 && (!bestFuzzy || score > bestFuzzy.score)) {
          bestFuzzy = { projectDir: project.projectDir, relFile, target: inferredTarget, score }
        }
      }
    }
  }

  if (bestFuzzy) {
    return {
      projectDir: bestFuzzy.projectDir,
      relFile: bestFuzzy.relFile,
      target: bestFuzzy.target,
      exact: false
    }
  }
  return null
}

export function parseLatexDiagnostics(logText: string): CompileDiagnostic[] {
  const diagnostics: CompileDiagnostic[] = []
  const seen = new Set<string>()
  const lines = logText.split(/\r?\n/)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    // -file-line-error format: ./sec/1_intro.tex:42: Undefined control sequence.
    const fle = line.match(/^(?:\.\/)?([^\s:]+\.(?:tex|ltx|sty|cls|bbl)):(\d+):\s*(.+)$/)
    if (fle) {
      const file = fle[1]
      const lineNum = Number(fle[2])
      const message = fle[3].trim()
      const key = `e:${file}:${lineNum}:${message}`
      if (!seen.has(key)) {
        seen.add(key)
        diagnostics.push({ file, line: lineNum, severity: 'error', message })
      }
      continue
    }
    // Traditional ! Error format
    if (line.startsWith('! ')) {
      const message = line.slice(2).trim()
      let lineNum: number | null = null
      for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
        const lm = lines[j].match(/^l\.(\d+)\b/)
        if (lm) {
          lineNum = Number(lm[1])
          break
        }
      }
      const key = `e::${lineNum}:${message}`
      if (!seen.has(key)) {
        seen.add(key)
        diagnostics.push({ file: '', line: lineNum, severity: 'error', message })
      }
      continue
    }
    // LaTeX / Package warnings
    const warn = line.match(/^(?:LaTeX|Package\s+\S+)\s+Warning:\s*(.+)$/)
    if (warn) {
      const message = warn[1].trim()
      const lineMatch = message.match(/input line (\d+)/)
      const lineNum = lineMatch ? Number(lineMatch[1]) : null
      const key = `w:${lineNum}:${message}`
      if (!seen.has(key)) {
        seen.add(key)
        diagnostics.push({ file: '', line: lineNum, severity: 'warning', message })
      }
    }
  }

  return diagnostics.slice(0, 80)
}

function runProcess(
  buildKey: string,
  command: string,
  args: string[],
  cwd: string,
  options: { timeoutMs?: number; customBinDir?: string } = {}
): Promise<{ code: number; stdout: string; stderr: string; cancelled: boolean }> {
  const { timeoutMs = 120_000, customBinDir } = options
  return new Promise((resolve) => {
    const prev = activeBuilds.get(buildKey)
    if (prev && !prev.killed) {
      try {
        prev.kill('SIGTERM')
      } catch {
        // ignore
      }
    }

    const { resolved, searchPath } = resolveTexBinary(command, customBinDir)
    if (!resolved) {
      resolve({
        code: 127,
        stdout: '',
        stderr: `Cannot find '${command}' executable on this Orca host (${process.platform}). Searched PATH: ${searchPath}. Install TeX Live / MacTeX or set "TeX binary directory" in TeX Studio settings.`,
        cancelled: false
      })
      return
    }

    const env = {
      ...process.env,
      PATH: searchPath,
      HOME: process.env.HOME || os.homedir(),
      max_print_line: '10000',
      TEXMFVAR: process.env.TEXMFVAR || '/tmp/texmf-var',
      TEXMFCACHE: process.env.TEXMFCACHE || '/tmp/texmf-cache',
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || '/tmp/cache'
    }

    const child = spawn(resolved, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    activeBuilds.set(buildKey, child)

    let stdout = ''
    let stderr = ''
    let settled = false
    let cancelled = false

    const timer = setTimeout(() => {
      if (!settled) {
        cancelled = true
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }
    }, timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      if (stdout.length > 200_000) stdout = stdout.slice(-150_000)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
      if (stderr.length > 100_000) stderr = stderr.slice(-80_000)
    })

    child.on('error', (err) => {
      clearTimeout(timer)
      if (activeBuilds.get(buildKey) === child) activeBuilds.delete(buildKey)
      if (!settled) {
        settled = true
        resolve({ code: 127, stdout, stderr: `${stderr}\n${err.message}`, cancelled })
      }
    })

    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (activeBuilds.get(buildKey) === child) activeBuilds.delete(buildKey)
      if (!settled) {
        settled = true
        if (signal === 'SIGTERM' || signal === 'SIGKILL') cancelled = true
        resolve({ code: code ?? 1, stdout, stderr, cancelled })
      }
    })
  })
}

async function prepareShadowDir(
  projectDir: string,
  overlayRelPath: string,
  overlayContent: string
): Promise<string> {
  const key = crypto.createHash('sha1').update(projectDir).digest('hex').slice(0, 12)
  const shadowDir = path.join(os.tmpdir(), 'orca-tex-studio-shadow', key)
  await fs.mkdir(shadowDir, { recursive: true })

  // Symlink top-level entries of projectDir except directories along overlayRelPath
  const overlaySegments = overlayRelPath.replace(/\\/g, '/').split('/').filter(Boolean)
  const topOverlay = overlaySegments[0]

  const entries = await fs.readdir(projectDir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === '.texnote' || entry.name === '.git') continue
    if (entry.name === topOverlay) continue
    const src = path.join(projectDir, entry.name)
    const dst = path.join(shadowDir, entry.name)
    try {
      const st = await fs.lstat(dst)
      if (st.isSymbolicLink()) {
        const target = await fs.readlink(dst)
        if (target === src) continue
      }
      await fs.rm(dst, { recursive: true, force: true })
    } catch {
      // does not exist
    }
    await fs.symlink(src, dst)
  }

  // Mirror path along overlayRelPath so sibling files are symlinked and overlay is written directly
  let curSrc = projectDir
  let curDst = shadowDir
  for (let i = 0; i < overlaySegments.length - 1; i++) {
    const seg = overlaySegments[i]
    curSrc = path.join(curSrc, seg)
    curDst = path.join(curDst, seg)
    try {
      const st = await fs.lstat(curDst)
      if (st.isSymbolicLink()) await fs.unlink(curDst)
    } catch {
      // ignore
    }
    await fs.mkdir(curDst, { recursive: true })
    const subEntries = await fs.readdir(curSrc, { withFileTypes: true })
    const nextSeg = overlaySegments[i + 1]
    for (const sub of subEntries) {
      if (sub.name === nextSeg) continue
      const sSrc = path.join(curSrc, sub.name)
      const sDst = path.join(curDst, sub.name)
      try {
        const st = await fs.lstat(sDst)
        if (st.isSymbolicLink() && (await fs.readlink(sDst)) === sSrc) continue
        await fs.rm(sDst, { recursive: true, force: true })
      } catch {
        // ignore
      }
      await fs.symlink(sSrc, sDst)
    }
  }

  const finalOverlayPath = path.join(shadowDir, ...overlaySegments)
  try {
    const st = await fs.lstat(finalOverlayPath)
    if (st.isSymbolicLink()) await fs.unlink(finalOverlayPath)
  } catch {
    // ignore
  }
  await fs.writeFile(finalOverlayPath, overlayContent, 'utf8')
  return shadowDir
}

export async function getPdfInfo(
  workDir: string,
  target: string
): Promise<{ exists: boolean; pdfPath: string; size: number; mtimeMs: number; hash: string | null }> {
  const stem = getTargetStem(target)
  const pdfPath = path.join(workDir, `${stem}.pdf`)
  try {
    const st = await fs.stat(pdfPath)
    const buf = await fs.readFile(pdfPath)
    const hash = crypto.createHash('sha256').update(buf).digest('hex')
    return { exists: true, pdfPath, size: st.size, mtimeMs: st.mtimeMs, hash }
  } catch {
    return { exists: false, pdfPath, size: 0, mtimeMs: 0, hash: null }
  }
}

export async function compileTexTarget(options: {
  projectDir: string
  target: string
  configuredEngine: string
  customBinDir?: string
  overlay?: { relPath: string; content: string } | null
}): Promise<CompileResult & { workDir: string }> {
  const started = Date.now()
  const { projectDir, target, configuredEngine, customBinDir, overlay } = options
  const isShadow = Boolean(overlay)
  const buildKey = `${projectDir}::${target}`

  let workDir = projectDir
  if (overlay) {
    workDir = await prepareShadowDir(projectDir, overlay.relPath, overlay.content)
  }

  let texSource = ''
  try {
    texSource = await fs.readFile(path.join(workDir, target), 'utf8')
  } catch (err) {
    return {
      ok: false,
      projectDir,
      workDir,
      target,
      engine: configuredEngine,
      pdfPath: null,
      hasPdf: false,
      pdfSize: 0,
      pdfMtimeMs: 0,
      pdfHash: null,
      durationMs: Date.now() - started,
      isShadow,
      diagnostics: [],
      logTail: '',
      error: `Cannot read ${target}: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  const preambleExtra = await readReferencedPreambles(workDir, texSource)
  const engine = detectEngine(texSource, configuredEngine, preambleExtra)
  const stem = getTargetStem(target)
  let combinedLog = ''

  if (configuredEngine === 'script') {
    const scripts = await detectBuildScripts(projectDir, [target])
    const chosen = selectBuildScriptForTarget(scripts, target)
    if (!chosen) {
      return {
        ok: false,
        projectDir,
        workDir,
        target,
        engine: 'script',
        pdfPath: null,
        hasPdf: false,
        pdfSize: 0,
        pdfMtimeMs: 0,
        pdfHash: null,
        durationMs: Date.now() - started,
        isShadow,
        diagnostics: [],
        logTail: '',
        error: 'No Makefile or build_pdf*.sh script found in this TeX project.'
      }
    }
    const res = await runProcess(buildKey, 'sh', ['-c', chosen.command], projectDir, {
      customBinDir
    })
    combinedLog = `$ ${chosen.command}\n${res.stdout}\n${res.stderr}`
    return await finishCompile({
      projectDir,
      workDir: projectDir,
      target,
      engine: chosen.label,
      isShadow: false,
      started,
      exitCode: res.code,
      cancelled: res.cancelled,
      combinedLog
    })
  }

  if (engine === 'latexmk') {
    const res = await runProcess(
      buildKey,
      'latexmk',
      ['-pdf', '-synctex=1', '-interaction=nonstopmode', '-file-line-error', target],
      workDir,
      { customBinDir }
    )
    combinedLog = `${res.stdout}\n${res.stderr}`
    return await finishCompile({
      projectDir,
      workDir,
      target,
      engine,
      isShadow,
      started,
      exitCode: res.code,
      cancelled: res.cancelled,
      combinedLog
    })
  }

  const latexArgs = ['-synctex=1', '-interaction=nonstopmode', '-file-line-error', target]
  const pass1 = await runProcess(buildKey, engine, latexArgs, workDir, { customBinDir })
  combinedLog += pass1.stdout + '\n' + pass1.stderr
  if (pass1.cancelled || pass1.code === 127) {
    return await finishCompile({
      projectDir,
      workDir,
      target,
      engine,
      isShadow,
      started,
      exitCode: pass1.code,
      cancelled: pass1.cancelled,
      combinedLog
    })
  }

  // Check if BibTeX is needed
  const auxPath = path.join(workDir, `${stem}.aux`)
  const bblPath = path.join(workDir, `${stem}.bbl`)
  let auxText = ''
  try {
    auxText = await fs.readFile(auxPath, 'utf8')
  } catch {
    // no aux
  }
  const hasBib = /\\bibdata\{/.test(auxText) && /\\citation\{/.test(auxText)
  let needRerun =
    /Rerun to get cross-references right|Label\(s\) may have changed|Citation .* undefined/i.test(
      pass1.stdout
    )

  if (hasBib) {
    let bblExists = false
    try {
      await fs.access(bblPath)
      bblExists = true
    } catch {
      bblExists = false
    }
    if (!bblExists || /Citation .* undefined/i.test(pass1.stdout)) {
      const bibRes = await runProcess(buildKey, 'bibtex', [stem], workDir, { customBinDir })
      combinedLog += '\n--- bibtex ---\n' + bibRes.stdout + '\n' + bibRes.stderr
      needRerun = true
    }
  }

  let finalCode = pass1.code
  let finalCancelled = pass1.cancelled

  if (needRerun && !finalCancelled) {
    const pass2 = await runProcess(buildKey, engine, latexArgs, workDir, { customBinDir })
    combinedLog += '\n--- pass 2 ---\n' + pass2.stdout + '\n' + pass2.stderr
    finalCode = pass2.code
    finalCancelled = pass2.cancelled
    if (
      !finalCancelled &&
      /Rerun to get cross-references right|Label\(s\) may have changed/i.test(pass2.stdout)
    ) {
      const pass3 = await runProcess(buildKey, engine, latexArgs, workDir, { customBinDir })
      combinedLog += '\n--- pass 3 ---\n' + pass3.stdout + '\n' + pass3.stderr
      finalCode = pass3.code
      finalCancelled = pass3.cancelled
    }
  }

  return await finishCompile({
    projectDir,
    workDir,
    target,
    engine,
    isShadow,
    started,
    exitCode: finalCode,
    cancelled: finalCancelled,
    combinedLog
  })
}

async function finishCompile(params: {
  projectDir: string
  workDir: string
  target: string
  engine: string
  isShadow: boolean
  started: number
  exitCode: number
  cancelled: boolean
  combinedLog: string
}): Promise<CompileResult & { workDir: string }> {
  const { projectDir, workDir, target, engine, isShadow, started, exitCode, cancelled, combinedLog } =
    params
  const pdf = await getPdfInfo(workDir, target)
  const diagnostics = parseLatexDiagnostics(combinedLog)
  const ok = !cancelled && exitCode === 0 && pdf.exists

  if (ok && !isShadow && pdf.hash) {
    try {
      await recordBuildRevision(projectDir, target, pdf.hash)
    } catch {
      // non-fatal
    }
  }

  const tailLines = combinedLog.trim().split(/\r?\n/).slice(-60).join('\n')
  return {
    ok,
    projectDir,
    workDir,
    target,
    engine,
    pdfPath: pdf.exists ? pdf.pdfPath : null,
    hasPdf: pdf.exists,
    pdfSize: pdf.size,
    pdfMtimeMs: pdf.mtimeMs,
    pdfHash: pdf.hash,
    durationMs: Date.now() - started,
    isShadow,
    diagnostics,
    logTail: tailLines,
    error: cancelled
      ? 'Compilation superseded or timed out'
      : ok
        ? undefined
        : diagnostics.find((d) => d.severity === 'error')?.message ||
          `LaTeX exited with code ${exitCode}`
  }
}

function runQuickCommand(
  command: string,
  args: string[],
  cwd: string,
  customBinDir?: string
): Promise<string> {
  return new Promise((resolve) => {
    const { resolved, searchPath } = resolveTexBinary(command, customBinDir)
    if (!resolved) {
      resolve('')
      return
    }
    const env = { ...process.env, PATH: searchPath, HOME: process.env.HOME || os.homedir() }
    const child = spawn(resolved, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      resolve(out)
    }, 5000)
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8')
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve('')
    })
    child.on('close', () => {
      clearTimeout(timer)
      resolve(out)
    })
  })
}

export async function syncPdfToTex(options: {
  projectDir: string
  workDir: string
  target: string
  page: number
  xPt: number
  yPt: number
  customBinDir?: string
}): Promise<SyncEditResult> {
  const { projectDir, workDir, target, page, xPt, yPt, customBinDir } = options
  const stem = getTargetStem(target)
  const pdfPath = path.join(workDir, `${stem}.pdf`)
  const out = await runQuickCommand(
    'synctex',
    ['edit', '-o', `${page}:${xPt.toFixed(2)}:${yPt.toFixed(2)}:${pdfPath}`],
    workDir,
    customBinDir
  )
  const inputMatch = out.match(/^Input:(.+)$/m)
  const lineMatch = out.match(/^Line:(\d+)$/m)
  const colMatch = out.match(/^Column:(-?\d+)$/m)
  if (!inputMatch || !lineMatch) {
    return { found: false, path: null, relPath: null, line: null, column: null }
  }
  let resolved = inputMatch[1].trim()
  // Map shadowDir path back to real projectDir
  if (workDir !== projectDir && resolved.startsWith(workDir)) {
    resolved = path.join(projectDir, path.relative(workDir, resolved))
  }
  const relPath = path.relative(projectDir, resolved).replace(/\\/g, '/')
  return {
    found: true,
    path: resolved,
    relPath: relPath.startsWith('..') ? path.basename(resolved) : relPath,
    line: Math.max(1, Number(lineMatch[1])),
    column: colMatch ? Number(colMatch[1]) : null
  }
}

export async function syncTexToPdf(options: {
  projectDir: string
  workDir: string
  target: string
  relFile: string
  line: number
  column?: number
  customBinDir?: string
}): Promise<SyncViewResult> {
  const { projectDir, workDir, target, relFile, line, column = 1, customBinDir } = options
  const stem = getTargetStem(target)
  const pdfPath = path.join(workDir, `${stem}.pdf`)
  const texPath = path.join(workDir, relFile)
  const out = await runQuickCommand(
    'synctex',
    ['view', '-i', `${line}:${column}:${texPath}`, '-o', pdfPath],
    workDir,
    customBinDir
  )
  const pageMatch = out.match(/^Page:(\d+)$/m)
  const xMatch = out.match(/^h:([\d.-]+)$/m)
  const yMatch = out.match(/^v:([\d.-]+)$/m)
  const wMatch = out.match(/^W:([\d.-]+)$/m)
  const hMatch = out.match(/^H:([\d.-]+)$/m)
  if (!pageMatch) {
    return { found: false, page: null, x: null, y: null, w: null, h: null }
  }
  return {
    found: true,
    page: Number(pageMatch[1]),
    x: xMatch ? Number(xMatch[1]) : null,
    y: yMatch ? Number(yMatch[1]) : null,
    w: wMatch ? Number(wMatch[1]) : null,
    h: hMatch ? Number(hMatch[1]) : null
  }
}
