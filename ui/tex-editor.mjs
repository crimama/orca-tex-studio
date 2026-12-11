function escapeHtml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function highlightLatexLine(line) {
  let out = ''
  let i = 0
  const n = line.length
  while (i < n) {
    const ch = line[i]
    // Unescaped comment %
    if (ch === '%' && (i === 0 || line[i - 1] !== '\\')) {
      out += `<span class="tok-comment">${escapeHtml(line.slice(i))}</span>`
      break
    }
    // Inline math $...$
    if (ch === '$' && (i === 0 || line[i - 1] !== '\\')) {
      let j = i + 1
      if (j < n && line[j] === '$') j++
      while (j < n) {
        if (line[j] === '$' && line[j - 1] !== '\\') {
          if (j + 1 < n && line[j + 1] === '$') j++
          j++
          break
        }
        j++
      }
      out += `<span class="tok-math">${escapeHtml(line.slice(i, j))}</span>`
      i = j
      continue
    }
    // LaTeX command \foo
    if (ch === '\\') {
      let j = i + 1
      if (j < n && /[a-zA-Z@]/.test(line[j])) {
        while (j < n && /[a-zA-Z@*]/.test(line[j])) j++
      } else if (j < n) {
        j++
      }
      const cmd = line.slice(i, j)
      const cls =
        cmd === '\\begin' || cmd === '\\end' || cmd === '\\section' || cmd === '\\subsection'
          ? 'tok-env'
          : 'tok-cmd'
      out += `<span class="${cls}">${escapeHtml(cmd)}</span>`
      i = j
      continue
    }
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']') {
      out += `<span class="tok-brace">${escapeHtml(ch)}</span>`
      i++
      continue
    }
    out += escapeHtml(ch)
    i++
  }
  return out
}

function highlightLatex(text) {
  const lines = text.split('\n')
  return lines.map(highlightLatexLine).join('\n') + (text.endsWith('\n') ? '\n' : '')
}

export class TexCodeEditor {
  constructor(container, options = {}) {
    this.container = container
    this.onChange = options.onChange || (() => {})
    this.onCursorChange = options.onCursorChange || (() => {})
    this.onSaveShortcut = options.onSaveShortcut || (() => {})
    this.onSyncToPdf = options.onSyncToPdf || (() => {})
    this.preventSaveDefault = options.preventSaveDefault ?? false
    this._value = ''
    this._readOnly = false
    this._lineCount = 0

    this.shell = document.createElement('div')
    this.shell.className = 'tex-editor-shell'

    this.gutter = document.createElement('div')
    this.gutter.className = 'tex-gutter'
    this.gutter.textContent = '1'

    this.stack = document.createElement('div')
    this.stack.className = 'tex-editor-stack'

    this.pre = document.createElement('pre')
    this.pre.className = 'tex-highlight-pre'
    this.pre.setAttribute('aria-hidden', 'true')

    this.textarea = document.createElement('textarea')
    this.textarea.className = 'tex-textarea'
    this.textarea.spellcheck = false
    this.textarea.autocapitalize = 'off'
    this.textarea.autocomplete = 'off'
    this.textarea.setAttribute('wrap', 'off')

    this.stack.append(this.pre, this.textarea)
    this.shell.append(this.gutter, this.stack)
    this.container.append(this.shell)

    this._bindEvents()
  }

  _bindEvents() {
    this.textarea.addEventListener('input', () => {
      this._value = this.textarea.value
      this._renderDecorations()
      this._emitCursor()
      this.onChange(this._value)
    })

    this.textarea.addEventListener('scroll', () => {
      this.pre.scrollTop = this.textarea.scrollTop
      this.pre.scrollLeft = this.textarea.scrollLeft
      this.gutter.scrollTop = this.textarea.scrollTop
    })

    this.textarea.addEventListener('click', (e) => {
      this._emitCursor()
      if (e.altKey || e.metaKey) {
        const pos = this.getCursorPosition()
        this.onSyncToPdf(pos.line, pos.column)
      }
    })

    this.textarea.addEventListener('keyup', () => {
      this._emitCursor()
    })

    this.textarea.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        if (this.preventSaveDefault) e.preventDefault()
        this.onSaveShortcut(this._value)
        return
      }
      if (e.key === 'Tab' && !this._readOnly) {
        e.preventDefault()
        const start = this.textarea.selectionStart
        const end = this.textarea.selectionEnd
        const next = this._value.slice(0, start) + '  ' + this._value.slice(end)
        this.textarea.value = next
        this.textarea.selectionStart = this.textarea.selectionEnd = start + 2
        this._value = next
        this._renderDecorations()
        this.onChange(this._value)
      }
    })
  }

  _emitCursor() {
    const pos = this.getCursorPosition()
    this.onCursorChange(pos.line, pos.column)
  }

  _renderDecorations() {
    this.pre.innerHTML = highlightLatex(this._value)
    const lines = this._value.split('\n').length
    if (lines !== this._lineCount) {
      this._lineCount = lines
      const nums = new Array(lines)
      for (let i = 0; i < lines; i++) nums[i] = String(i + 1)
      this.gutter.textContent = nums.join('\n')
    }
    this.pre.scrollTop = this.textarea.scrollTop
    this.pre.scrollLeft = this.textarea.scrollLeft
    this.gutter.scrollTop = this.textarea.scrollTop
  }

  getValue() {
    return this._value
  }

  setValue(text, { preserveSelection = true } = {}) {
    if (text === this._value) return
    const selStart = this.textarea.selectionStart
    const selEnd = this.textarea.selectionEnd
    const scrollTop = this.textarea.scrollTop
    const scrollLeft = this.textarea.scrollLeft
    this._value = text
    this.textarea.value = text
    if (preserveSelection) {
      const clampedStart = Math.min(selStart, text.length)
      const clampedEnd = Math.min(selEnd, text.length)
      this.textarea.selectionStart = clampedStart
      this.textarea.selectionEnd = clampedEnd
      this.textarea.scrollTop = scrollTop
      this.textarea.scrollLeft = scrollLeft
    }
    this._renderDecorations()
  }

  setReadOnly(readOnly) {
    this._readOnly = Boolean(readOnly)
    this.textarea.readOnly = this._readOnly
  }

  getCursorPosition() {
    const pos = this.textarea.selectionStart || 0
    const before = this._value.slice(0, pos)
    const lines = before.split('\n')
    return {
      line: lines.length,
      column: lines[lines.length - 1].length + 1
    }
  }

  goToLine(lineNumber) {
    const lines = this._value.split('\n')
    const target = Math.max(1, Math.min(lines.length, Number(lineNumber) || 1))
    let offset = 0
    for (let i = 0; i < target - 1; i++) {
      offset += lines[i].length + 1
    }
    const lineEnd = offset + (lines[target - 1]?.length || 0)
    this.textarea.focus()
    this.textarea.setSelectionRange(offset, lineEnd)
    const lineHeight = parseFloat(getComputedStyle(this.textarea).lineHeight) || 19.5
    const targetTop = Math.max(0, (target - 5) * lineHeight)
    this.textarea.scrollTop = targetTop
    this.pre.scrollTop = targetTop
    this.gutter.scrollTop = targetTop
    this._emitCursor()
  }
}
