import { assert, mockEditorHost, test } from 'orca/testing'
import { mergeTexContent, startTexDocumentSession } from './sync'

test('mergeTexContent merges disjoint edits from user and AI agent cleanly', () => {
  const base = ['\\section{Intro}', 'Line A', 'Line B', 'Line C'].join('\n')
  const mine = ['\\section{Intro}', 'Line A edited by user', 'Line B', 'Line C'].join('\n')
  const outside = ['\\section{Intro}', 'Line A', 'Line B', 'Line C edited by AI'].join('\n')
  const merged = mergeTexContent(base, outside, mine)
  assert.equal(
    merged,
    ['\\section{Intro}', 'Line A edited by user', 'Line B', 'Line C edited by AI'].join('\n')
  )
})

test('startTexDocumentSession merges an external AI write while an edit waits', async () => {
  const initial = ['\\section{Intro}', 'First line', 'Second line'].join('\n')
  const host = mockEditorHost({ text: initial })
  const doc = await startTexDocumentSession()
  try {
    doc.change(['\\section{Intro}', 'First line (user)', 'Second line'].join('\n'))
    host.replace(['\\section{Intro}', 'First line', 'Second line (AI)'].join('\n'))
    await host.flush()
    assert.equal(
      host.text,
      ['\\section{Intro}', 'First line (user)', 'Second line (AI)'].join('\n')
    )
  } finally {
    doc.dispose()
    host.dispose()
  }
})
