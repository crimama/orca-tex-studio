import * as pdfjsLib from './vendor/pdf.min.mjs'
import * as pdfjsWorker from './vendor/pdf.worker.min.mjs'

if (!globalThis.pdfjsWorker) {
  globalThis.pdfjsWorker = pdfjsWorker
}

const CMAP_URL = new URL('./vendor/cmaps/', import.meta.url).href
const STANDARD_FONT_URL = new URL('./vendor/standard_fonts/', import.meta.url).href

export class PdfPreviewView {
  constructor(scrollContainer, options = {}) {
    this.scrollContainer = scrollContainer
    this.onCreateSelection = options.onCreateSelection || (() => {})
    this.onSelectNote = options.onSelectNote || (() => {})
    this.onSyncToSource = options.onSyncToSource || (() => {})
    this.onPageInfoChange = options.onPageInfoChange || (() => {})

    this.pdfDoc = null
    this.pdfBytes = null
    this.pdfHash = null
    this.scale = 1.15
    this.fitWidth = true
    this.boxMode = false
    this.notes = []
    this.selectedNoteId = null
    this.pageEntries = new Map() // pageNum -> { wrap, canvas, textLayer, annotLayer, viewport, pageNum, rendered, rendering }
    this._renderToken = 0
    this._boxDrag = null
    this._observer = null
    this._pendingScrollRatio = null
    this.onScrollRatioChange = options.onScrollRatioChange || (() => {})

    this._bindContainerEvents()
  }

  _bindContainerEvents() {
    this.scrollContainer.addEventListener('mouseup', (e) => {
      if (this.boxMode) return
      setTimeout(() => this._handleTextSelection(e), 10)
    })

    this.scrollContainer.addEventListener('scroll', () => {
      this._reportVisiblePage()
      if (this.scrollContainer.scrollHeight > 0 && this.pdfDoc) {
        this.onScrollRatioChange(this.scrollContainer.scrollTop / this.scrollContainer.scrollHeight)
      }
    })
  }

  setPendingScrollRatio(ratio) {
    if (typeof ratio === 'number' && ratio > 0 && ratio <= 1) {
      this._pendingScrollRatio = ratio
    }
  }

  setBoxMode(enabled) {
    this.boxMode = Boolean(enabled)
    for (const entry of this.pageEntries.values()) {
      entry.wrap.classList.toggle('box-mode', this.boxMode)
    }
  }

  getZoomPercent() {
    return Math.round(this.scale * 100)
  }

  async setScale(nextScale, { fitWidth = false } = {}) {
    this.fitWidth = fitWidth
    this.scale = Math.max(0.45, Math.min(3.0, nextScale))
    if (this.pdfDoc) {
      await this._renderAllPages({ preserveScroll: true })
    }
  }

  async zoomFitWidth() {
    this.fitWidth = true
    if (this.pdfDoc) {
      await this._renderAllPages({ preserveScroll: true })
    }
  }

  async loadBytes(bytes, hash) {
    const sameHash = Boolean(hash && hash === this.pdfHash && this.pdfDoc)
    if (sameHash) return

    this.pdfBytes = bytes
    this.pdfHash = null

    if (this.pdfDoc) {
      try {
        await this.pdfDoc.destroy()
      } catch {
        // ignore
      }
      this.pdfDoc = null
    }

    const loadingTask = pdfjsLib.getDocument({
      data: bytes.slice(),
      cMapUrl: CMAP_URL,
      cMapPacked: true,
      standardFontDataUrl: STANDARD_FONT_URL,
      useSystemFonts: true,
      isEvalSupported: false
    })
    this.pdfDoc = await loadingTask.promise
    await this._renderAllPages({ preserveScroll: true })
    this.pdfHash = hash
  }

  clear(message = 'No compiled PDF yet. Click Compile to build.') {
    this._renderToken++
    if (this._observer) {
      this._observer.disconnect()
      this._observer = null
    }
    if (this.pdfDoc) {
      try {
        void this.pdfDoc.destroy()
      } catch {
        // ignore
      }
      this.pdfDoc = null
    }
    this.pdfHash = null
    this.pageEntries.clear()
    this.scrollContainer.innerHTML = ''
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.textContent = message
    this.scrollContainer.append(empty)
    this.onPageInfoChange({ currentPage: 0, totalPages: 0, zoom: this.getZoomPercent() })
  }

  async _renderAllPages({ preserveScroll = true } = {}) {
    if (!this.pdfDoc) return
    const token = ++this._renderToken
    if (this._observer) {
      this._observer.disconnect()
      this._observer = null
    }

    const prevScrollRatio =
      this._pendingScrollRatio != null
        ? this._pendingScrollRatio
        : preserveScroll && this.scrollContainer.scrollHeight > 0
          ? this.scrollContainer.scrollTop / this.scrollContainer.scrollHeight
          : 0
    this._pendingScrollRatio = null

    const firstPage = await this.pdfDoc.getPage(1)
    if (token !== this._renderToken) return

    if (this.fitWidth) {
      const baseViewport = firstPage.getViewport({ scale: 1 })
      const available = Math.max(260, this.scrollContainer.clientWidth - 28)
      this.scale = Math.max(0.45, Math.min(2.6, available / baseViewport.width))
    }

    this.pageEntries.clear()
    this.scrollContainer.innerHTML = ''

    const total = this.pdfDoc.numPages
    const firstViewport = firstPage.getViewport({ scale: this.scale })
    const dpr = Math.min(window.devicePixelRatio || 1, 2)

    // Create lightweight placeholders for all pages immediately so total scroll height is exact
    const frag = document.createDocumentFragment()
    for (let pageNum = 1; pageNum <= total; pageNum++) {
      const wrap = document.createElement('div')
      wrap.className = 'pdf-page-wrap' + (this.boxMode ? ' box-mode' : '')
      wrap.dataset.page = String(pageNum)
      wrap.style.width = `${Math.floor(firstViewport.width)}px`
      wrap.style.height = `${Math.floor(firstViewport.height)}px`

      const canvas = document.createElement('canvas')
      canvas.style.width = `${Math.floor(firstViewport.width)}px`
      canvas.style.height = `${Math.floor(firstViewport.height)}px`

      const textLayer = document.createElement('div')
      textLayer.className = 'textLayer'
      textLayer.style.setProperty('--scale-factor', String(firstViewport.scale))

      const annotLayer = document.createElement('div')
      annotLayer.className = 'annot-layer'

      const label = document.createElement('div')
      label.className = 'pdf-page-label'
      label.textContent = `${pageNum} / ${total}`

      wrap.append(canvas, textLayer, annotLayer, label)
      frag.append(wrap)

      const entry = {
        wrap,
        canvas,
        textLayer,
        annotLayer,
        viewport: firstViewport,
        pageNum,
        rendered: false,
        rendering: false,
        dpr
      }
      this.pageEntries.set(pageNum, entry)
      this._bindPageInteractions(entry)
      this._renderPageNotes(entry)
    }
    this.scrollContainer.append(frag)

    // Restore scroll position immediately before rendering visible pages
    if (prevScrollRatio > 0 && this.scrollContainer.scrollHeight > 0) {
      this.scrollContainer.scrollTop = Math.round(prevScrollRatio * this.scrollContainer.scrollHeight)
    }
    this._reportVisiblePage()

    // Render pages intersecting viewport (+ 700px lookahead) first, lazily render others on scroll
    if (typeof IntersectionObserver !== 'undefined') {
      this._observer = new IntersectionObserver(
        (entries) => {
          for (const item of entries) {
            if (!item.isIntersecting) continue
            const pNum = Number(item.target.dataset.page)
            const entry = this.pageEntries.get(pNum)
            if (entry && !entry.rendered && !entry.rendering) {
              void this._renderSinglePage(entry, token).catch((err) => console.error('PDF page render failed', err))
            }
          }
        },
        { root: this.scrollContainer, rootMargin: '700px 0px' }
      )
    }

    // Eagerly render currently visible page and its neighbors immediately
    const viewTop = this.scrollContainer.scrollTop
    const viewBottom = viewTop + Math.max(400, this.scrollContainer.clientHeight)
    const eager = []
    for (const entry of this.pageEntries.values()) {
      const top = entry.wrap.offsetTop
      const bottom = top + entry.wrap.offsetHeight
      if (bottom >= viewTop - 400 && top <= viewBottom + 600) {
        eager.push(entry)
      }
    }
    if (eager.length === 0 && this.pageEntries.has(1)) {
      eager.push(this.pageEntries.get(1))
    }
    for (const entry of eager) {
      if (token !== this._renderToken) return
      await this._renderSinglePage(entry, token)
    }
    if (this._observer) {
      for (const entry of this.pageEntries.values()) {
        this._observer.observe(entry.wrap)
      }
    } else {
      for (const entry of this.pageEntries.values()) {
        if (token !== this._renderToken) return
        await this._renderSinglePage(entry, token)
      }
    }
  }

  async _renderSinglePage(entry, token) {
    if (!this.pdfDoc || token !== this._renderToken || entry.rendered || entry.rendering) return
    entry.rendering = true
    try {
      const page = await this.pdfDoc.getPage(entry.pageNum)
      if (token !== this._renderToken) return
      const viewport = page.getViewport({ scale: this.scale })
      entry.viewport = viewport
      const w = Math.floor(viewport.width)
      const h = Math.floor(viewport.height)
      entry.wrap.style.width = `${w}px`
      entry.wrap.style.height = `${h}px`
      entry.canvas.width = Math.floor(viewport.width * entry.dpr)
      entry.canvas.height = Math.floor(viewport.height * entry.dpr)
      entry.canvas.style.width = `${w}px`
      entry.canvas.style.height = `${h}px`
      entry.textLayer.style.setProperty('--scale-factor', String(viewport.scale))

      const ctx = entry.canvas.getContext('2d')
      if (ctx) {
        ctx.setTransform(entry.dpr, 0, 0, entry.dpr, 0, 0)
        await page.render({ canvasContext: ctx, viewport }).promise
      }
      if (token !== this._renderToken) return

      try {
        const textContent = await page.getTextContent()
        if (token !== this._renderToken) return
        entry.textLayer.innerHTML = ''
        const tl = new pdfjsLib.TextLayer({
          textContentSource: textContent,
          container: entry.textLayer,
          viewport
        })
        await tl.render()
      } catch {
        // continue even if page has no extractable text layer
      }

      entry.rendered = true
      this._renderPageNotes(entry)
    } finally {
      entry.rendering = false
    }
  }

  _bindPageInteractions(entry) {
    const { wrap, pageNum } = entry

    // Alt+Click or Cmd+Click -> SyncTeX to TeX source
    wrap.addEventListener('click', (e) => {
      if (this.boxMode) return
      if (!(e.altKey || e.metaKey)) return
      const rect = wrap.getBoundingClientRect()
      const xPx = e.clientX - rect.left
      const yPx = e.clientY - rect.top
      const xPt = xPx / entry.viewport.scale
      const yPt = yPx / entry.viewport.scale
      this.onSyncToSource({ page: pageNum, xPt, yPt })
    })

    // Box highlight drag mode
    wrap.addEventListener('mousedown', (e) => {
      if (!this.boxMode || e.button !== 0) return
      e.preventDefault()
      const rect = wrap.getBoundingClientRect()
      const startX = e.clientX - rect.left
      const startY = e.clientY - rect.top
      const draft = document.createElement('div')
      draft.className = 'box-draft'
      draft.style.left = `${startX}px`
      draft.style.top = `${startY}px`
      draft.style.width = '0px'
      draft.style.height = '0px'
      wrap.append(draft)

      const onMove = (ev) => {
        const curX = Math.max(0, Math.min(rect.width, ev.clientX - rect.left))
        const curY = Math.max(0, Math.min(rect.height, ev.clientY - rect.top))
        const x = Math.min(startX, curX)
        const y = Math.min(startY, curY)
        const w = Math.abs(curX - startX)
        const h = Math.abs(curY - startY)
        draft.style.left = `${x}px`
        draft.style.top = `${y}px`
        draft.style.width = `${w}px`
        draft.style.height = `${h}px`
      }

      const onUp = (ev) => {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
        draft.remove()
        const curX = Math.max(0, Math.min(rect.width, ev.clientX - rect.left))
        const curY = Math.max(0, Math.min(rect.height, ev.clientY - rect.top))
        const x = Math.min(startX, curX)
        const y = Math.min(startY, curY)
        const w = Math.abs(curX - startX)
        const h = Math.abs(curY - startY)
        if (w < 8 || h < 8) return
        const normRect = {
          x: x / rect.width,
          y: y / rect.height,
          w: w / rect.width,
          h: h / rect.height
        }
        const xPt = (x + w * 0.5) / viewport.scale
        const yPt = (y + h * 0.5) / viewport.scale
        this.onCreateSelection({
          page: pageNum,
          quote: `[Region on page ${pageNum}]`,
          rects: [normRect],
          kind: 'box',
          xPt,
          yPt,
          clientX: ev.clientX,
          clientY: ev.clientY
        })
      }

      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    })
  }

  _handleTextSelection(mouseEvent) {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return
    const quote = sel.toString().trim()
    if (!quote) return

    const range = sel.getRangeAt(0)
    let ancestor = range.commonAncestorContainer
    if (ancestor.nodeType === Node.TEXT_NODE) ancestor = ancestor.parentElement
    const pageWrap = ancestor?.closest?.('.pdf-page-wrap')
    if (!pageWrap || !this.scrollContainer.contains(pageWrap)) return

    const pageNum = Number(pageWrap.dataset.page)
    const entry = this.pageEntries.get(pageNum)
    if (!entry) return

    const pageRect = pageWrap.getBoundingClientRect()
    const rawRects = Array.from(range.getClientRects()).filter((r) => r.width > 1 && r.height > 1)
    if (rawRects.length === 0) return

    const normRects = rawRects.map((r) => ({
      x: Math.max(0, (r.left - pageRect.left) / pageRect.width),
      y: Math.max(0, (r.top - pageRect.top) / pageRect.height),
      w: Math.min(1, r.width / pageRect.width),
      h: Math.min(1, r.height / pageRect.height)
    }))

    const first = rawRects[0]
    const xPt = (first.left - pageRect.left + first.width * 0.5) / entry.viewport.scale
    const yPt = (first.top - pageRect.top + first.height * 0.5) / entry.viewport.scale

    this.onCreateSelection({
      page: pageNum,
      quote,
      rects: normRects,
      kind: 'text',
      xPt,
      yPt,
      clientX: mouseEvent.clientX,
      clientY: first.top
    })
  }

  setNotes(notes, selectedNoteId = null) {
    this.notes = Array.isArray(notes) ? notes : []
    this.selectedNoteId = selectedNoteId
    for (const entry of this.pageEntries.values()) {
      this._renderPageNotes(entry)
    }
  }

  _renderPageNotes(entry) {
    const { annotLayer, pageNum } = entry
    annotLayer.innerHTML = ''

    for (const note of this.notes) {
      const groups =
        Array.isArray(note.highlights) && note.highlights.length > 0
          ? note.highlights.filter((h) => Number(h.page) === pageNum)
          : Number(note.page) === pageNum
            ? [{ page: pageNum, rects: note.rects || [] }]
            : []

      const color = note.color || 'yellow'
      const isSelected = note.id === this.selectedNoteId
      const isResolved = note.status === 'resolved'
      const isBox = note.kind === 'box'

      for (const grp of groups) {
        for (const r of grp.rects || []) {
          const el = document.createElement('div')
          el.className = [
            'hl-rect',
            `color-${color}`,
            isBox ? 'kind-box' : '',
            isResolved ? 'resolved' : '',
            isSelected ? 'selected' : ''
          ]
            .filter(Boolean)
            .join(' ')
          el.style.left = `${r.x * 100}%`
          el.style.top = `${r.y * 100}%`
          el.style.width = `${r.w * 100}%`
          el.style.height = `${r.h * 100}%`
          el.title = note.comment || note.quote || 'Highlight'
          el.addEventListener('click', (ev) => {
            ev.stopPropagation()
            this.onSelectNote(note.id)
          })
          annotLayer.append(el)
        }
      }
    }
  }

  scrollToNote(note) {
    const entry = this.pageEntries.get(Number(note.page))
    if (!entry) return
    const firstRect = note.rects?.[0]
    const yOffset = firstRect ? firstRect.y * entry.wrap.offsetHeight : 0
    const targetTop = Math.max(0, entry.wrap.offsetTop + yOffset - 80)
    this.scrollContainer.scrollTo({ top: targetTop, behavior: 'smooth' })
  }

  scrollToPdfPoint(pageNum, xPt, yPt) {
    const entry = this.pageEntries.get(Number(pageNum))
    if (!entry) return
    const xPx = (Number(xPt) || 40) * entry.viewport.scale
    const yPx = (Number(yPt) || 40) * entry.viewport.scale
    const targetTop = Math.max(0, entry.wrap.offsetTop + yPx - 120)
    this.scrollContainer.scrollTo({ top: targetTop, behavior: 'smooth' })

    const pulse = document.createElement('div')
    pulse.className = 'synctex-pulse'
    pulse.style.left = `${Math.max(4, xPx - 14)}px`
    pulse.style.top = `${Math.max(4, yPx - 14)}px`
    pulse.style.width = '140px'
    pulse.style.height = '24px'
    entry.annotLayer.append(pulse)
    setTimeout(() => pulse.remove(), 1900)
  }

  _reportVisiblePage() {
    if (!this.pdfDoc || this.pageEntries.size === 0) return
    const top = this.scrollContainer.scrollTop + 60
    let current = 1
    for (const [pageNum, entry] of this.pageEntries.entries()) {
      if (entry.wrap.offsetTop <= top) current = pageNum
    }
    this.onPageInfoChange({
      currentPage: current,
      totalPages: this.pdfDoc.numPages,
      zoom: this.getZoomPercent()
    })
  }
}
