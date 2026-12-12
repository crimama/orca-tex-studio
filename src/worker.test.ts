import { spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { detectEngine, parseLatexDiagnostics, resolveTexBinary } from './compiler'
import { findRemoteEnvironment, orcaCliCandidates, REMOTE_HELPER_PY, RemoteWorkspaceBridge } from './remote'
import { formatNotesForAi, getNotesPaths, readNotes, writeNotes } from './texnote'
import { buildTexDocumentTree, detectBuildScripts, selectBuildScriptForTarget } from './tree'
import * as main from './worker'

test('Orca CLI candidates omit an unset command on macOS and Linux', () => {
  assert.deepEqual(orcaCliCandidates('darwin'), ['orca', '/opt/homebrew/bin/orca', '/usr/local/bin/orca'])
  assert.deepEqual(orcaCliCandidates('linux'), ['orca-ide'])
  assert.equal(orcaCliCandidates('darwin', '/custom/orca')[0], '/custom/orca')
})

test('remote bridges use separate helper files', () => {
  const first = new RemoteWorkspaceBridge({} as any) as any
  const second = new RemoteWorkspaceBridge({} as any) as any
  assert.notEqual(first.helperPath, second.helperPath)
  assert.notEqual(first.helperB64Path, second.helperB64Path)
})

test('remote terminal retries only the original request and checks acceptance', async () => {
  const requestId = 'ad9beb5b-fd63-4c79-aee7-7e9376294725'
  const original = ['terminal', 'send', '--environment', 'paired', '--terminal', 'term-1', '--text', 'echo hello', '--enter']
  const calls: string[][] = []
  const bridge = new RemoteWorkspaceBridge({} as any, async (args) => {
    calls.push(args)
    if (calls.length === 1) {
      return { ok: false, error: { code: 'terminal_not_writable', message: `Terminal prompt request ID: ${requestId}` } }
    }
    return { ok: true, result: { send: { accepted: true } } }
  }) as any
  bridge.cliTerminals.set('term-1', 'paired')
  await bridge.terminalCall('terminal.sendText', { terminalId: 'term-1', text: 'echo hello', enter: true })
  assert.deepEqual(calls, [original, [...original, '--retry-request', requestId, '--wait-submit', '5']])

  const failures = [
    { ok: false, error: { code: 'terminal_not_writable', message: 'no request ID' } },
    { ok: false, error: { code: 'other', message: `Terminal prompt request ID: ${requestId}` } },
    { ok: true, result: { send: { accepted: false } } }
  ]
  for (const failure of failures) {
    let count = 0
    const failedBridge = new RemoteWorkspaceBridge({} as any, async () => { count++; return failure }) as any
    failedBridge.cliTerminals.set('term-1', 'paired')
    await assert.rejects(() => failedBridge.terminalCall('terminal.sendText', { terminalId: 'term-1', text: 'x' }))
    assert.equal(count, 1)
  }
  let count = 0
  const stuckBridge = new RemoteWorkspaceBridge({} as any, async () => {
    count++
    return { ok: false, error: { code: 'terminal_not_writable', message: `Terminal prompt request ID: ${requestId}` } }
  }) as any
  stuckBridge.cliTerminals.set('term-1', 'paired')
  await assert.rejects(() => stuckBridge.terminalCall('terminal.sendText', { terminalId: 'term-1', text: 'x' }), new RegExp(requestId))
  assert.equal(count, 4)
})

test('paired environment selection rejects missing, ambiguous and unreachable workspaces', async () => {
  const workspaceId = 'repo::/remote/project'
  const run = (ids: string[], hits: string[], failing?: string) => async (args: string[]) => {
    if (args[0] === 'environment') {
      return { ok: true, result: { environments: ids.map((id) => ({ id, runtimeId: id })) } }
    }
    const environment = args[args.indexOf('--environment') + 1]
    if (environment === failing) return { ok: false, error: { code: 'unavailable', message: 'offline' } }
    if (hits.includes(environment)) return { ok: true, result: { worktree: { id: workspaceId } } }
    return { ok: false, error: { code: 'selector_not_found' } }
  }
  assert.equal(await findRemoteEnvironment(workspaceId, run(['a', 'b'], ['b'])), 'b')
  await assert.rejects(() => findRemoteEnvironment(workspaceId, run(['a'], [])), /not found/)
  await assert.rejects(() => findRemoteEnvironment(workspaceId, run(['a', 'b'], ['a', 'b'])), /multiple/)
  await assert.rejects(() => findRemoteEnvironment(workspaceId, run(['a', 'b'], ['a'], 'b')), /offline/)
})

test('remote bridge uses paired CLI when host cannot resolve workspace', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tex-studio-paired-'))
  const workspaceId = 'repo::' + tmpDir
  const shell = spawn('bash', [], { cwd: tmpDir, stdio: ['pipe', 'pipe', 'pipe'] })
  let output = ''
  shell.stdout?.on('data', (data: Buffer) => { output += data.toString() })
  shell.stderr?.on('data', (data: Buffer) => { output += data.toString() })
  const calls: string[][] = []
  const run = async (args: string[]) => {
    calls.push(args)
    if (args[0] === 'environment') return { ok: true, result: { environments: [{ id: 'paired', runtimeId: 'remote' }] } }
    if (args[0] === 'worktree') return { ok: true, result: { worktree: { id: workspaceId } } }
    if (args[1] === 'create') return { ok: true, result: { terminal: { handle: 'term-paired' } } }
    if (args[1] === 'send') {
      const value = args[args.indexOf('--text') + 1]
      shell.stdin?.write(value + (args.includes('--enter') ? '\n' : ''))
      return { ok: true }
    }
    if (args[1] === 'read') {
      const lines = output.split('\n')
      const cursorIndex = args.indexOf('--cursor')
      const cursor = cursorIndex < 0 ? 0 : Number(args[cursorIndex + 1])
      return { ok: true, result: { terminal: { tail: lines.slice(cursor), nextCursor: String(lines.length - 1), latestCursor: String(lines.length - 1) } } }
    }
    if (args[1] === 'close') { shell.stdin?.end(); return { ok: true } }
    throw new Error('Unexpected CLI call')
  }
  const host = { call: async () => { throw new Error('no workspace has this id') } }
  const bridge = new RemoteWorkspaceBridge({ host } as any, run)
  try {
    const result = await bridge.call<{ path: string }>(workspaceId, 'pwd', {})
    assert.equal(result.path, tmpDir)
    const notes = Array.from({ length: 900 }, (_, i) => ({ id: String(i), comment: 'Korean comment 코멘트 ' + i + ' '.repeat(100) }))
    await fs.mkdir(path.join(tmpDir, '.texnote'))
    await fs.writeFile(path.join(tmpDir, '.texnote', 'notes.json'), JSON.stringify(notes))
    const chunks: Buffer[] = []
    let offset = 0
    let digest: string | undefined
    let total = 0
    let isGzip = false
    do {
      const part = await bridge.call<{ data: string; digest: string; total: number; gzip?: boolean }>(workspaceId, 'notesChunk', { projectDir: tmpDir, target: 'main.tex', offset, digest })
      const chunk = Buffer.from(part.data, 'base64')
      chunks.push(chunk)
      offset += chunk.length
      digest = part.digest
      total = part.total
      if (part.gzip) isGzip = true
    } while (offset < total)
    const rawBuf = Buffer.concat(chunks)
    const decodedBuf = isGzip ? (await import('node:zlib')).gunzipSync(rawBuf) : rawBuf
    assert.deepEqual(JSON.parse(decodedBuf.toString()).notes, notes)
    await bridge.call(workspaceId, 'notesWrite', { projectDir: tmpDir, target: 'main.tex', jsonContent: JSON.stringify(notes), mdContent: 'saved' })
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(tmpDir, '.texnote', 'notes.json'), 'utf8')), notes)
    await fs.writeFile(path.join(tmpDir, '.texnote', 'notes.json'), '{broken')
    await assert.rejects(() => bridge.call(workspaceId, 'notesChunk', { projectDir: tmpDir, target: 'main.tex', offset: 0 }))
    await assert.rejects(() => readNotes(tmpDir, 'main.tex'))
    assert.equal(await fs.readFile(path.join(tmpDir, '.texnote', 'notes.json'), 'utf8'), '{broken')
    assert.ok(calls.some((args) => args[1] === 'create' && args.includes('paired')))
    assert.ok(calls.some((args) => args[1] === 'read' && args.includes('--cursor')))
  } finally {
    await bridge.dispose()
    shell.kill('SIGKILL')
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('detectEngine chooses lualatex for kotex/fontspec, included preambles, and Korean text', () => {
  assert.equal(detectEngine('\\documentclass{article}\n\\usepackage{kotex}\n', 'auto'), 'lualatex')
  assert.equal(
    detectEngine('\\documentclass{IEEEtran}\n\\input{preamble_ko}\n', 'auto', '\\usepackage{kotex}\n'),
    'lualatex'
  )
  assert.equal(
    detectEngine('\\documentclass{article}\n\\begin{document}\n한국어 테스트\n\\end{document}\n', 'auto'),
    'lualatex'
  )
  assert.equal(detectEngine('% !TEX program = xelatex\n\\documentclass{article}\n', 'auto'), 'xelatex')
  assert.equal(detectEngine('\\documentclass{article}\n\\usepackage{times}\n', 'auto'), 'pdflatex')
  assert.equal(detectEngine('\\documentclass{article}\n', 'lualatex'), 'lualatex')
})

test('resolveTexBinary finds pdflatex and lualatex even when process.env.PATH is empty', () => {
  const prevPath = process.env.PATH
  try {
    process.env.PATH = ''
    const pdf = resolveTexBinary('pdflatex')
    const lua = resolveTexBinary('lualatex')
    assert.ok(pdf.resolved && pdf.resolved.endsWith('pdflatex'))
    assert.ok(lua.resolved && lua.resolved.endsWith('lualatex'))
  } finally {
    process.env.PATH = prevPath
  }
})

test('parseLatexDiagnostics extracts file-line errors and warnings', () => {
  const sampleLog = [
    './sec/1_intro.tex:42: Undefined control sequence.',
    'LaTeX Warning: Reference `fig:overview\' on page 2 undefined on input line 18.'
  ].join('\n')
  const diags = parseLatexDiagnostics(sampleLog)
  assert.equal(diags.length, 2)
  assert.equal(diags[0].severity, 'error')
  assert.equal(diags[0].file, 'sec/1_intro.tex')
  assert.equal(diags[0].line, 42)
  assert.equal(diags[1].severity, 'warning')
  assert.equal(diags[1].line, 18)
})

test('.texnote persistence preserves legacy anchor fields and generates notes.md', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tex-studio-notes-'))
  try {
    const texnoteDir = path.join(tmpDir, '.texnote')
    await fs.mkdir(texnoteDir, { recursive: true })
    const legacy = [
      {
        id: 'memo-legacy-1',
        page: 2,
        quote: 'High-Score Ambiguity',
        rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.02 }],
        comment: 'Clarify definition',
        source: { path: 'sec/1_intro.tex', line: 14 },
        status: 'open',
        anchorPdf: 'abc123',
        anchor: { version: 1, text: 'HighScore', prefix: 'a', suffix: 'b' }
      }
    ]
    await fs.writeFile(path.join(texnoteDir, 'notes.json'), JSON.stringify(legacy), 'utf8')

    const loaded = await readNotes(tmpDir, 'main.tex')
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0].anchorPdf, 'abc123')
    assert.equal(loaded[0].anchor?.text, 'HighScore')

    await writeNotes(tmpDir, 'main.tex', loaded)
    const { mdPath } = getNotesPaths(tmpDir, 'main.tex')
    const md = await fs.readFile(mdPath, 'utf8')
    assert.ok(md.includes('# PDF memos on main.pdf'))
    assert.ok(md.includes('Source: sec/1_intro.tex:14'))
    assert.ok(md.includes('Clarify definition'))

    const prompt = formatNotesForAi({
      workspacePath: tmpDir,
      projectDir: tmpDir,
      target: 'main.tex',
      allNotes: loaded,
      selectedNotes: loaded,
      style: 'inline'
    })
    assert.ok(prompt.includes('sec/1_intro.tex:14'))
    assert.ok(prompt.includes('.texnote/notes.md'))
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('worker discovers TeX project, compiles PDF, serves chunks, and sends notes to AI terminal', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tex-studio-ws-'))
  try {
    const texSource = [
      '\\documentclass{article}',
      '\\begin{document}',
      'Hello TeX Studio for Orca.',
      '\\end{document}',
      ''
    ].join('\n')
    await fs.writeFile(path.join(tmpDir, 'main.tex'), texSource, 'utf8')

    const host = mockHost({
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-1',
          branch: 'main',
          displayName: 'paper',
          terminals: [{ id: 'term-codex', title: 'Codex 1' }]
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'folder',
              name: 'paper',
              path: tmpDir,
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'agents.list': {
          agents: [
            {
              terminalId: 'term-codex',
              title: 'Codex 1',
              agent: 'codex',
              state: 'waiting',
              stateStartedAt: 1000
            }
          ]
        },
        'terminal.list': {
          terminals: [{ id: 'term-codex', title: 'Codex 1' }],
          truncated: false
        },
        'terminal.sendText': { accepted: true },
        'terminal.focus': { focused: true },
        'notifications.show': { delivered: true },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(main, { host })
    try {
      const state = (await worker.request('state.get', { rescan: true })) as {
        projects: Array<{ projectDir: string; targets: string[] }>
        activeProjectDir: string | null
        activeTarget: string | null
        agents: Array<{ terminalId: string; agent: string | null }>
      }
      assert.equal(state.projects.length, 1)
      assert.equal(state.activeProjectDir, tmpDir)
      assert.equal(state.activeTarget, 'main.tex')
      assert.equal(state.agents[0].agent, 'codex')

      // Compile the real TeX file
      const compileRes = (await worker.request('tex.compile', {
        projectDir: tmpDir,
        target: 'main.tex',
        engine: 'pdflatex'
      })) as { ok: boolean; hasPdf: boolean; pdfSize: number }
      assert.equal(compileRes.ok, true)
      assert.equal(compileRes.hasPdf, true)
      assert.ok(compileRes.pdfSize > 500)

      // Fetch PDF metadata & first chunk
      const meta = (await worker.request('pdf.meta', {
        projectDir: tmpDir,
        target: 'main.tex'
      })) as { exists: boolean; totalChunks: number; size: number }
      assert.equal(meta.exists, true)
      assert.ok(meta.totalChunks >= 1)

      const chunk0 = (await worker.request('pdf.chunk', {
        projectDir: tmpDir,
        target: 'main.tex',
        index: 0
      })) as { dataBase64: string; byteLength: number }
      const decoded = Buffer.from(chunk0.dataBase64, 'base64')
      assert.equal(decoded.subarray(0, 4).toString('ascii'), '%PDF')

      // Add a highlight + comment
      const added = (await worker.request('notes.add', {
        projectDir: tmpDir,
        target: 'main.tex',
        page: 1,
        quote: 'Hello TeX Studio for Orca.',
        rects: [{ x: 0.1, y: 0.1, w: 0.4, h: 0.02 }],
        comment: 'Make this sentence more concise.',
        color: 'yellow',
        source: { path: 'main.tex', line: 3 }
      })) as { note: { id: string } }
      assert.ok(added.note.id)
      const updated = (await worker.request('notes.update', {
        projectDir: tmpDir,
        target: 'main.tex',
        id: added.note.id,
        source: { path: 'sec/intro.tex', line: 12 }
      })) as { note: { source: { path: string; line: number } } }
      assert.deepEqual(updated.note.source, { path: 'sec/intro.tex', line: 12 })
      await worker.request('notes.update', {
        projectDir: tmpDir, target: 'main.tex', id: added.note.id, status: 'resolved'
      })
      assert.equal((await readNotes(tmpDir, 'main.tex'))[0].status, 'resolved')
      await assert.rejects(() => worker.request('notes.update', {
        projectDir: tmpDir, target: 'main.tex', id: 'missing', status: 'resolved'
      }), /Note was not found/)

      // Send comment to running Codex terminal
      const sent = (await worker.request('ai.sendNotes', {
        projectDir: tmpDir,
        target: 'main.tex',
        noteIds: [added.note.id],
        terminalId: 'term-codex',
        mode: 'insert',
        style: 'inline'
      })) as { sent: boolean; count: number; prompt: string }
      assert.equal(sent.sent, true)
      assert.equal(sent.count, 1)
      assert.ok(sent.prompt.includes('Make this sentence more concise.'))

      const sendCalls = worker.host.callsOf('terminal.sendText')
      assert.equal(sendCalls.length, 1)

      // Shadow live-preview compile with unsaved overlay buffer
      const shadowRes = (await worker.request('tex.compile', {
        projectDir: tmpDir,
        target: 'main.tex',
        engine: 'pdflatex',
        overlay: {
          relPath: 'main.tex',
          content: texSource.replace('Hello TeX Studio for Orca.', 'Shadow Live Preview Works.')
        }
      })) as { ok: boolean; hasPdf: boolean; isShadow: boolean }
      assert.equal(shadowRes.ok, true)
      assert.equal(shadowRes.hasPdf, true)
      assert.equal(shadowRes.isShadow, true)

      // Bidirectional SyncTeX view (TeX line -> PDF page)
      const syncView = (await worker.request('synctex.view', {
        projectDir: tmpDir,
        target: 'main.tex',
        relFile: 'main.tex',
        line: 3,
        column: 1
      })) as { found: boolean; page: number | null }
      assert.equal(syncView.found, true)
      assert.equal(syncView.page, 1)

      // Hook editor.save.before never blocks save
      const hookResult = await worker.hooks.fire('editor.save.before', {
        workspaceId: 'ws-1',
        path: path.join(tmpDir, 'main.tex'),
        text: texSource
      })
      assert.equal(hookResult.kind, 'continue')

      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('buildTexDocumentTree recursively links \\input files and extracts section headings', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tex-studio-tree-'))
  try {
    await fs.mkdir(path.join(tmpDir, 'sec_ko'), { recursive: true })
    await fs.mkdir(path.join(tmpDir, 'tables_ko'), { recursive: true })
    await fs.writeFile(
      path.join(tmpDir, 'main_ko.tex'),
      [
        '\\documentclass{article}',
        '\\input{preamble_ko}',
        '\\begin{document}',
        '\\input{sec_ko/1_intro}',
        '\\bibliography{main}',
        '\\end{document}'
      ].join('\n'),
      'utf8'
    )
    await fs.writeFile(path.join(tmpDir, 'preamble_ko.tex'), '\\usepackage{kotex}\n', 'utf8')
    await fs.writeFile(
      path.join(tmpDir, 'sec_ko/1_intro.tex'),
      '\\section{서론}\n\\subsection{배경}\n\\input{tables_ko/t1}\n',
      'utf8'
    )
    await fs.writeFile(path.join(tmpDir, 'tables_ko/t1.tex'), '% table 1\n', 'utf8')
    await fs.writeFile(path.join(tmpDir, 'main.bib'), '@article{a, title={A}}\n', 'utf8')
    await fs.writeFile(path.join(tmpDir, 'build_pdf_ko.sh'), '#!/bin/sh\necho ok\n', 'utf8')

    const tree = await buildTexDocumentTree(tmpDir, 'main_ko.tex')
    assert.equal(tree.relPath, 'main_ko.tex')
    assert.equal(tree.kind, 'root')
    assert.equal(tree.children.length, 3)
    assert.equal(tree.children[0].relPath, 'preamble_ko.tex')
    assert.equal(tree.children[0].kind, 'preamble')
    assert.equal(tree.children[1].relPath, 'sec_ko/1_intro.tex')
    assert.equal(tree.children[1].headings.length, 2)
    assert.equal(tree.children[1].headings[0].title, '서론')
    assert.equal(tree.children[1].children[0].relPath, 'tables_ko/t1.tex')
    assert.equal(tree.children[2].relPath, 'main.bib')
    assert.equal(tree.children[2].kind, 'bib')

    const scripts = await detectBuildScripts(tmpDir, ['main_ko.tex'])
    const chosen = selectBuildScriptForTarget(scripts, 'main_ko.tex')
    assert.equal(chosen?.label, 'build_pdf_ko.sh')
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('REMOTE_HELPER_PY handles discover, tree, compile, pdfMeta, pdfChunk, and notes on remote Linux host', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tex-studio-remote-py-'))
  try {
    const helperPath = path.join(tmpDir, 'helper.py')
    await fs.writeFile(helperPath, REMOTE_HELPER_PY, 'utf8')
    const projDir = path.join(tmpDir, 'paper')
    await fs.mkdir(path.join(projDir, 'sec'), { recursive: true })
    await fs.writeFile(
      path.join(projDir, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\n\\input{sec/intro}\n\\end{document}\n',
      'utf8'
    )
    await fs.writeFile(path.join(projDir, 'sec/intro.tex'), '\\section{Intro}\nHello remote!\n', 'utf8')

    const runHelper = (req: Record<string, unknown>) => {
      const b64In = Buffer.from(JSON.stringify(req), 'utf8').toString('base64')
      const res = spawnSync('python3', [helperPath, 'test1'], {
        input: b64In,
        encoding: 'utf8'
      })
      assert.equal(res.status, 0, res.stderr)
      const m = res.stdout.match(/<<<TS_B_test1>>>([\s\S]*?)<<<TS_E_test1>>>/)
      assert.ok(m, `Missing response markers in: ${res.stdout}`)
      const parsed = JSON.parse(Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8'))
      assert.equal(parsed.ok, true, parsed.error)
      return parsed.result
    }

    const disc = runHelper({ op: 'discover', workspacePath: tmpDir })
    assert.equal(disc.projects.length, 1)
    assert.equal(disc.projects[0].targets[0], 'main.tex')

    const treeRes = runHelper({ op: 'tree', projectDir: projDir, target: 'main.tex' })
    assert.equal(treeRes.tree.children[0].relPath, 'sec/intro.tex')
    assert.equal(treeRes.tree.children[0].headings[0].title, 'Intro')

    const comp = runHelper({ op: 'compile', projectDir: projDir, target: 'main.tex', engine: 'pdflatex' })
    assert.equal(comp.ok, true)
    assert.equal(comp.hasPdf, true)

    const meta = runHelper({ op: 'pdfMeta', projectDir: projDir, target: 'main.tex', chunkSize: 49152 })
    assert.equal(meta.exists, true)
    assert.ok(meta.totalChunks >= 1)

    const chunk = runHelper({ op: 'pdfChunk', projectDir: projDir, target: 'main.tex', index: 0, chunkSize: 49152 })
    assert.equal(Buffer.from(chunk.dataBase64, 'base64').subarray(0, 4).toString('ascii'), '%PDF')
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('worker remote mode boots over bash PTY, matches exact main_ko.tex, compiles, and streams PDF chunks', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tex-studio-remote-e2e-'))
  const projA = path.join(tmpDir, 'alpha_paper')
  const projB = path.join(tmpDir, 'tase_paper')
  let bashProc: ReturnType<typeof spawn> | null = null
  try {
    await fs.mkdir(projA, { recursive: true })
    await fs.mkdir(path.join(projB, 'sec_ko'), { recursive: true })
    await fs.writeFile(
      path.join(projA, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nAlpha English paper.\n\\end{document}\n',
      'utf8'
    )
    const mainKoText = [
      '\\documentclass{article}',
      '\\begin{document}',
      '\\input{sec_ko/intro}',
      '\\end{document}',
      ''
    ].join('\n')
    await fs.writeFile(path.join(projB, 'main_ko.tex'), mainKoText, 'utf8')
    await fs.writeFile(path.join(projB, 'sec_ko/intro.tex'), '\\section{Intro}\nRemote TASE test.\n', 'utf8')

    let termBuf = ''
    const host = mockHost({
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-remote-1',
          branch: 'main',
          displayName: 'FSAD-TTA',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-local-0',
              kind: 'folder',
              name: 'OtherMacProject',
              path: '/tmp/nonexistent-mac-dir',
              branch: 'main',
              hostId: 'local'
            },
            {
              id: 'ws-remote-1',
              kind: 'worktree',
              name: 'FSAD-TTA',
              path: tmpDir,
              branch: 'main',
              hostId: 'runtime:linux-server'
            }
          ],
          truncated: false
        },
        'agents.list': { agents: [] },
        'terminal.list': { terminals: [], truncated: false },
        'statusBar.update': { ok: true },
        'terminal.create': () => {
          bashProc = spawn('bash', [], { cwd: tmpDir, stdio: ['pipe', 'pipe', 'pipe'] })
          bashProc.stdout?.on('data', (d: Buffer) => {
            termBuf += d.toString('utf8')
          })
          bashProc.stderr?.on('data', (d: Buffer) => {
            termBuf += d.toString('utf8')
          })
          return { terminalId: 'term-remote-helper' }
        },
        'terminal.sendText': (params: unknown) => {
          const p = params as { text: string; enter?: boolean }
          const input = p.text + (p.enter ? '\n' : '')
          // Simulate PTY echoing sent text right into buffer!
          termBuf += input
          bashProc?.stdin?.write(input)
          return { accepted: true }
        },
        'terminal.read': (params: unknown) => {
          const p = params as { maxLines?: number }
          const lines = termBuf.split('\n')
          const limit = p.maxLines || 2000
          return { lines: lines.slice(-limit), truncated: lines.length > limit }
        },
        'terminal.close': () => {
          bashProc?.stdin?.end()
          bashProc?.kill('SIGKILL')
          return { closed: true }
        }
      }
    })

    const worker = await mountWorker(main, { host })
    try {
      const ws = (await worker.request('state.get', { rescan: true })) as {
        isRemote: boolean
        workspaceId: string
        projects: Array<{ projectDir: string }>
        remoteError?: string | null
      }
      assert.equal(ws.workspaceId, 'ws-remote-1')
      assert.equal(ws.isRemote, true)
      assert.equal(ws.remoteError ?? null, null)
      assert.equal(ws.projects.length, 2)

      // Exact match picks tase_paper/main_ko.tex, NOT alpha_paper/main.tex!
      const matched = (await worker.request('tex.matchDocument', { text: mainKoText })) as {
        matched: boolean
        projectDir: string
        relFile: string
        target: string
      }
      assert.equal(matched.matched, true)
      assert.equal(matched.projectDir, projB)
      assert.equal(matched.relFile, 'main_ko.tex')
      assert.equal(matched.target, 'main_ko.tex')

      // Compile remotely over the bash helper
      const comp = (await worker.request('tex.compile', {
        projectDir: projB,
        target: 'main_ko.tex',
        engine: 'pdflatex'
      })) as { ok: boolean; hasPdf: boolean; pdfSize: number }
      assert.equal(comp.ok, true)
      assert.equal(comp.hasPdf, true)
      assert.ok(comp.pdfSize > 500)

      // Stream PDF bytes back over the remote terminal bridge
      const callsAfterCompile = worker.host.callsOf('terminal.sendText').length
      const meta = (await worker.request('pdf.meta', {
        projectDir: projB,
        target: 'main_ko.tex'
      })) as { exists: boolean; totalChunks: number }
      assert.equal(meta.exists, true)
      assert.ok(meta.totalChunks >= 1)
      assert.equal(worker.host.callsOf('terminal.sendText').length, callsAfterCompile)

      const chunk0 = (await worker.request('pdf.chunk', {
        projectDir: projB,
        target: 'main_ko.tex',
        index: 0
      })) as { dataBase64: string }
      assert.equal(Buffer.from(chunk0.dataBase64, 'base64').subarray(0, 4).toString('ascii'), '%PDF')
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  } finally {
    if (bashProc && !bashProc.killed) bashProc.kill('SIGKILL')
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('tex.matchDocument does not false-match FINECap boilerplate and switches to FSAD-TTA main_ko.tex across workspaces', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tex-studio-crossws-'))
  const wsFinecap = path.join(tmpDir, 'FINECap')
  const wsFsad = path.join(tmpDir, 'FSAD-TTA')
  const finecapPaper = path.join(wsFinecap, 'PaperWorks', 'IEEE')
  const fsadPaper = path.join(wsFsad, 'PaperWorks', 'TASE-2027')
  const bashProcs: Array<ReturnType<typeof spawn>> = []
  try {
    await fs.mkdir(finecapPaper, { recursive: true })
    await fs.mkdir(fsadPaper, { recursive: true })

    const finecapMain = [
      '\\documentclass[journal]{IEEEtran}',
      '\\input{preamble}',
      '\\begin{document}',
      '\\title{FINECap: Unbiased Image Captioning}',
      '\\maketitle',
      '\\input{sec/0_abstract}',
      '\\input{sec/1_intro}',
      '\\input{sec/2_related_work}',
      '\\input{sec/3_method}',
      '\\input{sec/4_experiments}',
      '\\input{sec/6_conclusion}',
      '\\bibliographystyle{IEEEtran}',
      '\\bibliography{IEEEabrv,main}',
      '\\end{document}',
      ''
    ].join('\n')
    const fsadMainKo = [
      '\\documentclass[journal]{IEEEtran}',
      '\\input{preamble_ko}',
      '\\begin{document}',
      '\\title{ScopeAD: Few-Shot 산업 이상 국소화를 위한 관측 확장}',
      '\\maketitle',
      '\\input{sec_ko/0_abstract}',
      '\\input{sec_ko/1_intro}',
      '\\input{sec_ko/2_related_work}',
      '\\input{sec_ko/3_method}',
      '\\input{sec_ko/4_experiments}',
      '\\input{sec_ko/6_conclusion}',
      '\\bibliographystyle{IEEEtran}',
      '\\bibliography{IEEEabrv,main}',
      '\\end{document}',
      ''
    ].join('\n')

    await fs.writeFile(path.join(finecapPaper, 'main.tex'), finecapMain, 'utf8')
    await fs.writeFile(path.join(fsadPaper, 'main_ko.tex'), fsadMainKo, 'utf8')

    let termBuf = ''
    const host = mockHost({
      results: {
        // Simulate Orca reporting FINECap as focused while user clicks FSAD-TTA/main_ko.tex
        'workspace.readContext': {
          workspaceId: 'ws-finecap',
          branch: 'main',
          displayName: 'FINECap',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-finecap',
              kind: 'folder',
              name: 'FINECap',
              path: wsFinecap,
              branch: '',
              hostId: 'runtime:linux-server'
            },
            {
              id: 'ws-fsad',
              kind: 'worktree',
              name: 'FSAD-TTA',
              path: wsFsad,
              branch: 'refs/heads/main',
              hostId: 'runtime:linux-server'
            }
          ],
          truncated: false
        },
        'agents.list': { agents: [] },
        'terminal.list': { terminals: [], truncated: false },
        'statusBar.update': { ok: true },
        'terminal.create': () => {
          const p = spawn('bash', [], { cwd: tmpDir, stdio: ['pipe', 'pipe', 'pipe'] })
          p.stdout?.on('data', (d: Buffer) => {
            termBuf += d.toString('utf8')
          })
          p.stderr?.on('data', (d: Buffer) => {
            termBuf += d.toString('utf8')
          })
          bashProcs.push(p)
          return { terminalId: `term-remote-cross-${bashProcs.length}` }
        },
        'terminal.sendText': (params: unknown) => {
          const p = params as { text: string; enter?: boolean }
          const input = p.text + (p.enter ? '\n' : '')
          termBuf += input
          bashProcs[bashProcs.length - 1]?.stdin?.write(input)
          return { accepted: true }
        },
        'terminal.read': (params: unknown) => {
          const p = params as { maxLines?: number }
          const lines = termBuf.split('\n')
          return { lines: lines.slice(-(p.maxLines || 2000)), truncated: false }
        },
        'terminal.close': () => {
          for (const p of bashProcs) {
            try {
              p.stdin?.end()
              p.kill('SIGKILL')
            } catch {
              // ignore
            }
          }
          return { closed: true }
        }
      }
    })

    const worker = await mountWorker(main, { host })
    try {
      await worker.request('state.get', { rescan: true })
      const res = (await worker.request('tex.matchDocument', { text: fsadMainKo })) as {
        matched: boolean
        exact: boolean
        projectDir: string
        relFile: string
        target: string
        state: { workspaceId: string; workspaceName: string; isRemote: boolean }
      }
      assert.equal(res.matched, true)
      assert.equal(res.exact, true)
      assert.equal(res.projectDir, fsadPaper)
      assert.equal(res.relFile, 'main_ko.tex')
      assert.equal(res.target, 'main_ko.tex')
      assert.equal(res.state.workspaceId, 'ws-fsad')
      assert.equal(res.state.workspaceName, 'FSAD-TTA')
      assert.equal(res.state.isRemote, true)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  } finally {
    for (const p of bashProcs) {
      try {
        p.stdin?.end()
        if (!p.killed) p.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('synthesizes paired remote workspace from readContext when workspace.list only lists local Mac workspace', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tex-studio-ctx-synth-'))
  const macDir = path.join(tmpDir, 'mac-home')
  const linuxFsad = path.join(tmpDir, 'linux-fsad')
  const taseDir = path.join(linuxFsad, 'PaperWorks', 'TASE-2027')
  const bashProcs: Array<ReturnType<typeof spawn>> = []
  try {
    await fs.mkdir(macDir, { recursive: true })
    await fs.mkdir(taseDir, { recursive: true })
    const mainKoText = '\\documentclass[journal]{IEEEtran}\n\\begin{document}\nScopeAD Korean\n\\end{document}\n'
    await fs.writeFile(path.join(taseDir, 'main_ko.tex'), mainKoText, 'utf8')

    // Use a synthetic workspaceId whose ::path points to linuxFsad, while workspace.list ONLY returns MAC-hun!
    const pairedWsId = `4301fbbf-3d89-4d63-8cd6-9b7a8444a1ab::${linuxFsad}`
    let termBuf = ''
    const host = mockHost({
      results: {
        'workspace.readContext': {
          workspaceId: pairedWsId,
          branch: 'main',
          displayName: 'FSAD-TTA',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: `bdb8a22f-b33b-4e36-bc96-b9ec75d79acd::${macDir}`,
              kind: 'folder',
              name: 'MAC-hun',
              path: macDir,
              branch: '',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'agents.list': { agents: [] },
        'terminal.list': { terminals: [], truncated: false },
        'statusBar.update': { ok: true },
        'terminal.create': () => {
          const p = spawn('bash', [], { cwd: linuxFsad, stdio: ['pipe', 'pipe', 'pipe'] })
          p.stdout?.on('data', (d: Buffer) => {
            termBuf += d.toString('utf8')
          })
          p.stderr?.on('data', (d: Buffer) => {
            termBuf += d.toString('utf8')
          })
          bashProcs.push(p)
          return { terminalId: `term-synth-${bashProcs.length}` }
        },
        'terminal.sendText': (params: unknown) => {
          const p = params as { text: string; enter?: boolean }
          const input = p.text + (p.enter ? '\n' : '')
          termBuf += input
          bashProcs[bashProcs.length - 1]?.stdin?.write(input)
          return { accepted: true }
        },
        'terminal.read': (params: unknown) => {
          const p = params as { maxLines?: number }
          const lines = termBuf.split('\n')
          return { lines: lines.slice(-(p.maxLines || 2000)), truncated: false }
        },
        'terminal.close': () => {
          for (const p of bashProcs) {
            try {
              p.stdin?.end()
              p.kill('SIGKILL')
            } catch {
              // ignore
            }
          }
          return { closed: true }
        }
      }
    })

    const worker = await mountWorker(main, { host })
    try {
      const st = (await worker.request('state.get', { rescan: true })) as {
        workspaceId: string
        workspaceName: string
        workspacePath: string
        projects: Array<{ projectDir: string }>
      }
      assert.equal(st.workspaceId, pairedWsId)
      assert.equal(st.workspaceName, 'FSAD-TTA')
      assert.equal(st.workspacePath, linuxFsad)
      assert.equal(st.projects.length, 1)

      const matched = (await worker.request('tex.matchDocument', { text: mainKoText })) as {
        matched: boolean
        projectDir: string
        relFile: string
        target: string
      }
      assert.equal(matched.matched, true)
      assert.equal(matched.projectDir, taseDir)
      assert.equal(matched.relFile, 'main_ko.tex')
      assert.equal(matched.target, 'main_ko.tex')
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  } finally {
    for (const p of bashProcs) {
      try {
        p.stdin?.end()
        if (!p.killed) p.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('RemoteWorkspaceBridge lists paired remote agents/terminals, sends text, and launches agents via --environment', async () => {
  const { RemoteWorkspaceBridge } = await import('./remote')
  const wsId = '4301fbbf::/home/hun/Volume/RESEARCH/FSAD-TTA'
  const cliCalls: string[][] = []
  const fakeCli = async (args: string[]) => {
    cliCalls.push(args)
    if (args[0] === 'environment' && args[1] === 'list') {
      return { ok: true, result: { environments: [{ id: 'env-linux', runtimeId: 'rt-1', name: 'Linux' }] } }
    }
    if (args[0] === 'worktree' && args[1] === 'show') {
      return { ok: true, result: { worktree: { id: wsId } } }
    }
    if (args[0] === 'terminal' && args[1] === 'list') {
      return {
        ok: true,
        result: {
          terminals: [
            {
              handle: 'term_shell',
              tabId: 'tab0',
              leafId: 'leaf0',
              title: 'bash',
              connected: true,
              writable: true,
              lastOutputAt: 100
            },
            {
              handle: 'term_helper',
              tabId: 'tabH',
              leafId: 'leafH',
              title: 'TeX Studio Remote Helper',
              connected: true,
              writable: true
            },
            {
              handle: 'term_codex',
              tabId: 'tab1',
              leafId: 'leaf1',
              title: 'TASE-2027 국문 버전 작성',
              agentIdentity: 'codex',
              connected: true,
              writable: true,
              lastOutputAt: 200
            },
            {
              handle: 'term_agy',
              tabId: 'tab2',
              leafId: 'leaf2',
              title: null,
              agentIdentity: 'antigravity',
              connected: true,
              writable: true,
              lastOutputAt: 300
            }
          ]
        }
      }
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return {
        ok: true,
        result: {
          agents: [
            {
              orcaSessionId: 'sess-codex',
              agent: 'codex',
              state: 'waiting',
              paneKey: 'tab1:leaf1',
              title: 'TASE-2027 국문 버전 작성',
              updatedAt: 250
            },
            {
              orcaSessionId: 'sess-agy',
              agent: 'antigravity',
              state: 'working',
              paneKey: 'tab2:leaf2',
              title: null,
              updatedAt: 350
            }
          ]
        }
      }
    }
    if (args[0] === 'terminal' && args[1] === 'send') {
      return { ok: true, result: { accepted: true } }
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      return { ok: true, result: { terminal: { handle: 'term_launched' } } }
    }
    return { ok: false, error: { message: 'unexpected command: ' + args.join(' ') } }
  }

  const fakeOrca = { host: { call: async () => { throw new Error('unused') } } } as any
  const bridge = new RemoteWorkspaceBridge(fakeOrca, fakeCli)

  const sessions = await bridge.listRemoteAgentsAndTerminals(wsId)
  assert.equal(sessions.length, 3)
  assert.equal(sessions[0].isAgent, true)
  assert.equal(sessions[1].isAgent, true)
  assert.equal(sessions[2].isAgent, false)
  const codex = sessions.find((s) => s.terminalId === 'term_codex')
  assert.equal(codex?.agent, 'codex')
  assert.equal(codex?.state, 'waiting')
  const agy = sessions.find((s) => s.terminalId === 'term_agy')
  assert.equal(agy?.agent, 'antigravity')
  assert.equal(agy?.state, 'working')

  const sendRes = await bridge.sendToRemoteTerminal(wsId, 'term_codex', 'Review Memo 1', true)
  assert.equal(sendRes.accepted, true)
  const sendCall = cliCalls.find((c) => c[0] === 'terminal' && c[1] === 'send')
  assert.ok(sendCall?.includes('--environment'))
  assert.ok(sendCall?.includes('env-linux'))
  assert.ok(sendCall?.includes('--enter'))

  const launchRes = await bridge.launchRemoteAgent(wsId, 'codex', 'Fix section 1')
  assert.equal(launchRes.terminalId, 'term_launched')
  const launchCall = cliCalls.find((c) => c[0] === 'agent' && c[1] === 'launch')
  assert.ok(launchCall?.includes('--surface'))
  assert.ok(launchCall?.includes('terminal'))
})

test('REMOTE_HELPER_PY gzip-compresses large notes into a single notesChunk transfer', async () => {
  const zlib = await import('node:zlib')
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tex-studio-notes-gz-'))
  try {
    const helperPath = path.join(tmpDir, 'helper.py')
    await fs.writeFile(helperPath, REMOTE_HELPER_PY, 'utf8')
    await fs.mkdir(path.join(tmpDir, '.texnote'), { recursive: true })
    const manyNotes = Array.from({ length: 120 }, (_, i) => ({
      id: `memo-${i}`,
      page: (i % 10) + 1,
      quote: `Highlighted passage ${i} about Few-Shot Industrial Anomaly Localization and High-Score Ambiguity.`,
      rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.02 }],
      comment: `Please clarify experimental comparison and table caption for item ${i}.`,
      source: { path: 'sec_ko/3_method.tex', line: i + 1 },
      status: i % 2 === 0 ? 'open' : 'resolved'
    }))
    await fs.writeFile(
      path.join(tmpDir, '.texnote', 'notes.json'),
      JSON.stringify(manyNotes, null, 2),
      'utf8'
    )

    const b64In = Buffer.from(
      JSON.stringify({ op: 'notesChunk', projectDir: tmpDir, target: 'main.tex', offset: 0 }),
      'utf8'
    ).toString('base64')
    const res = spawnSync('python3', [helperPath, 'gz1'], { input: b64In, encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    const m = res.stdout.match(/<<<TS_B_gz1>>>([\s\S]*?)<<<TS_E_gz1>>>/)
    assert.ok(m)
    const parsed = JSON.parse(Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8'))
    assert.equal(parsed.ok, true, parsed.error)
    assert.equal(parsed.result.gzip, true)
    const chunkBuf = Buffer.from(parsed.result.data, 'base64')
    assert.equal(chunkBuf.length, parsed.result.total)
    const decoded = JSON.parse(zlib.gunzipSync(chunkBuf).toString('utf8'))
    assert.equal(decoded.notes.length, 120)
    assert.equal(decoded.notes[119].id, 'memo-119')
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('REMOTE_HELPER_PY atomic notesAdd/notesUpdate/notesDelete/notesAppendSent sync json and md without full round-trip', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tex-studio-notes-atomic-'))
  try {
    const helperPath = path.join(tmpDir, 'helper.py')
    await fs.writeFile(helperPath, REMOTE_HELPER_PY, 'utf8')
    const runOp = (req: Record<string, unknown>) => {
      const b64In = Buffer.from(JSON.stringify(req), 'utf8').toString('base64')
      const res = spawnSync('python3', [helperPath, 'at1'], { input: b64In, encoding: 'utf8' })
      assert.equal(res.status, 0, res.stderr)
      const m = res.stdout.match(/<<<TS_B_at1>>>([\s\S]*?)<<<TS_E_at1>>>/)
      assert.ok(m)
      const parsed = JSON.parse(Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8'))
      assert.equal(parsed.ok, true, parsed.error)
      return parsed.result
    }

    const note = {
      id: 'memo-fast-1',
      page: 2,
      quote: 'High-Score Ambiguity',
      rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.02 }],
      comment: 'Initial comment',
      color: 'yellow',
      source: { path: 'sec_ko/1_intro.tex', line: 12 },
      status: 'open'
    }
    const added = runOp({ op: 'notesAdd', projectDir: tmpDir, target: 'main_ko.tex', note })
    assert.equal(added.count, 1)
    assert.equal(added.relMdPath, '.texnote/notes-main_ko.md')
    const retried = runOp({ op: 'notesAdd', projectDir: tmpDir, target: 'main_ko.tex', note })
    assert.equal(retried.count, 1)

    const updated = runOp({
      op: 'notesUpdate',
      projectDir: tmpDir,
      target: 'main_ko.tex',
      id: 'memo-fast-1',
      patch: { comment: 'Updated comment', status: 'resolved' }
    })
    assert.equal(updated.note.status, 'resolved')

    runOp({
      op: 'notesAppendSent',
      projectDir: tmpDir,
      target: 'main_ko.tex',
      noteIds: ['memo-fast-1'],
      record: { agent: 'codex', terminalId: 'term_1', title: 'Codex', at: '2026-12-11T10:00:00Z', mode: 'insert' }
    })

    const jsonAfter = JSON.parse(
      await fs.readFile(path.join(tmpDir, '.texnote', 'notes-main_ko.json'), 'utf8')
    )
    assert.equal(jsonAfter.length, 1)
    assert.equal(jsonAfter[0].comment, 'Updated comment')
    assert.equal(jsonAfter[0].sentTo.length, 1)

    const mdAfter = await fs.readFile(path.join(tmpDir, '.texnote', 'notes-main_ko.md'), 'utf8')
    assert.ok(mdAfter.includes('# PDF memos on main_ko.pdf'))
    assert.ok(mdAfter.includes('Source: sec_ko/1_intro.tex:12'))
    assert.ok(mdAfter.includes('Updated comment'))

    const delRes = runOp({ op: 'notesDelete', projectDir: tmpDir, target: 'main_ko.tex', id: 'memo-fast-1' })
    assert.equal(delRes.count, 0)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('worker RAM cache serves repeat matchDocument, notes, and PDF chunks with zero remote terminal calls', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tex-studio-ramcache-'))
  const projDir = path.join(tmpDir, 'paper')
  const bashProcs: Array<ReturnType<typeof spawn>> = []
  try {
    await fs.mkdir(projDir, { recursive: true })
    const texSrc = '\\documentclass{article}\n\\begin{document}\nCache speed test.\n\\end{document}\n'
    await fs.writeFile(path.join(projDir, 'main.tex'), texSrc, 'utf8')

    let termBuf = ''
    let sendCount = 0
    const host = mockHost({
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-cache-1',
          branch: 'main',
          displayName: 'paper',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-cache-1',
              kind: 'folder',
              name: 'paper',
              path: tmpDir,
              branch: 'main',
              hostId: 'runtime:linux-server'
            }
          ],
          truncated: false
        },
        'agents.list': { agents: [] },
        'terminal.list': { terminals: [], truncated: false },
        'statusBar.update': { ok: true },
        'terminal.create': () => {
          const p = spawn('bash', [], { cwd: tmpDir, stdio: ['pipe', 'pipe', 'pipe'] })
          p.stdout?.on('data', (d: Buffer) => { termBuf += d.toString('utf8') })
          p.stderr?.on('data', (d: Buffer) => { termBuf += d.toString('utf8') })
          bashProcs.push(p)
          return { terminalId: `term-cache-${bashProcs.length}` }
        },
        'terminal.sendText': (params: unknown) => {
          sendCount++
          const p = params as { text: string; enter?: boolean }
          const input = p.text + (p.enter ? '\n' : '')
          termBuf += input
          bashProcs[bashProcs.length - 1]?.stdin?.write(input)
          return { accepted: true }
        },
        'terminal.read': (params: unknown) => {
          const p = params as { maxLines?: number }
          const lines = termBuf.split('\n')
          return { lines: lines.slice(-(p.maxLines || 2000)), truncated: false }
        },
        'terminal.close': () => {
          for (const p of bashProcs) {
            try { p.stdin?.end(); p.kill('SIGKILL') } catch {}
          }
          return { closed: true }
        }
      }
    })

    const worker = await mountWorker(main, { host })
    try {
      const m1 = (await worker.request('tex.matchDocument', { text: texSrc })) as { matched: boolean }
      assert.equal(m1.matched, true)
      await worker.request('tex.compile', { projectDir: projDir, target: 'main.tex', engine: 'pdflatex' })
      const meta1 = (await worker.request('pdf.meta', { projectDir: projDir, target: 'main.tex' })) as {
        exists: boolean; hash: string; totalChunks: number; chunkSize: number
      }
      assert.equal(meta1.exists, true)
      for (let i = 0; i < meta1.totalChunks; i++) {
        await worker.request('pdf.chunk', { projectDir: projDir, target: 'main.tex', index: i, chunkSize: meta1.chunkSize, hash: meta1.hash })
      }
      await worker.request('notes.list', { projectDir: projDir, target: 'main.tex' })
      await worker.request('tex.tree', { projectDir: projDir, target: 'main.tex' })

      // Simulate switching away from Orca tab and coming back!
      const sendsBeforeTabReturn = sendCount
      const m2 = (await worker.request('tex.matchDocument', { text: texSrc })) as { matched: boolean }
      assert.equal(m2.matched, true)
      const meta2 = (await worker.request('pdf.meta', { projectDir: projDir, target: 'main.tex', preferCache: true })) as {
        exists: boolean; hash: string; totalChunks: number; chunkSize: number
      }
      assert.equal(meta2.exists, true)
      assert.equal(meta2.hash, meta1.hash)
      const chunk2 = (await worker.request('pdf.chunk', { projectDir: projDir, target: 'main.tex', index: 0, chunkSize: meta2.chunkSize, hash: meta2.hash })) as {
        dataBase64: string
      }
      assert.equal(Buffer.from(chunk2.dataBase64, 'base64').subarray(0, 4).toString('ascii'), '%PDF')
      await worker.request('notes.list', { projectDir: projDir, target: 'main.tex' })
      await worker.request('tex.tree', { projectDir: projDir, target: 'main.tex' })

      // ZERO remote terminal commands executed on tab return!
      assert.equal(sendCount, sendsBeforeTabReturn)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  } finally {
    for (const p of bashProcs) {
      try { p.stdin?.end(); if (!p.killed) p.kill('SIGKILL') } catch {}
    }
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})
