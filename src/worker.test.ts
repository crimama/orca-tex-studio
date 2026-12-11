import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { detectEngine, parseLatexDiagnostics, resolveTexBinary } from './compiler'
import { formatNotesForAi, getNotesPaths, readNotes, writeNotes } from './texnote'
import * as main from './worker'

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
