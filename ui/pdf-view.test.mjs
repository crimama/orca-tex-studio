import assert from 'node:assert/strict'
import test from 'node:test'
import { PdfPreviewView } from './pdf-view.mjs'

test('resolved notes disappear from PDF pages and reappear when reopened', () => {
  const previousDocument = globalThis.document
  globalThis.document = {
    createElement() {
      return { style: {}, addEventListener() {} }
    }
  }

  try {
    function makeLayer() {
      return {
        children: [],
        set innerHTML(value) {
          if (value === '') this.children = []
        },
        append(element) {
          this.children.push(element)
        }
      }
    }

    const firstPage = makeLayer()
    const secondPage = makeLayer()
    const view = Object.create(PdfPreviewView.prototype)
    view.pageEntries = new Map([
      [1, { annotLayer: firstPage, pageNum: 1 }],
      [2, { annotLayer: secondPage, pageNum: 2 }]
    ])
    const rect = { x: 0.1, y: 0.2, w: 0.3, h: 0.1 }
    const note = {
      id: 'note-1',
      status: 'open',
      highlights: [{ page: 1, rects: [rect] }, { page: 2, rects: [rect] }]
    }
    const legacyNote = { id: 'legacy', page: 1, rects: [rect] }

    view.setNotes([note, legacyNote], note.id)
    assert.equal(firstPage.children.length, 2)
    assert.equal(secondPage.children.length, 1)
    assert.match(firstPage.children[0].className, /selected/)

    view.setNotes([{ ...note, status: 'resolved' }, legacyNote], note.id)
    assert.equal(firstPage.children.length, 1)
    assert.equal(secondPage.children.length, 0)

    view.setNotes([note, legacyNote], note.id)
    assert.equal(firstPage.children.length, 2)
    assert.equal(secondPage.children.length, 1)
  } finally {
    globalThis.document = previousDocument
  }
})
