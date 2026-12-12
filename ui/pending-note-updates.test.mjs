import assert from 'node:assert/strict'
import test from 'node:test'
import { mergePendingNoteUpdates } from './pending-note-updates.mjs'

test('pending resolves survive stale lists and preserve other note changes', () => {
  const notes = [
    { id: 'a', status: 'open', comment: 'before' },
    { id: 'b', status: 'open', comment: 'updated elsewhere' }
  ]
  const updates = [
    { projectDir: 'project', target: 'main.tex', id: 'a', patch: { status: 'resolved' } },
    { projectDir: 'project', target: 'main.tex', id: 'a', patch: { comment: 'edited' } },
    { projectDir: 'other', target: 'main.tex', id: 'b', patch: { status: 'resolved' } }
  ]
  assert.deepEqual(mergePendingNoteUpdates(notes, updates, 'project', 'main.tex'), [
    { id: 'a', status: 'resolved', comment: 'edited' },
    { id: 'b', status: 'open', comment: 'updated elsewhere' }
  ])
  assert.equal(notes[0].status, 'open')
  updates.push({ projectDir: 'project', target: 'main.tex', id: 'a', patch: { status: 'open' } })
  assert.equal(mergePendingNoteUpdates(notes, updates, 'project', 'main.tex')[0].status, 'open')
})
