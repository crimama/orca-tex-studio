export function formatSelectedNotes(notes, projectDir) {
  const blocks = notes.map((note, index) => {
    const file = note.source?.path || 'Unavailable'
    const line = Number.isInteger(note.source?.line) && note.source.line > 0 ? note.source.line : 'Unavailable'
    return [
      `Comment ${index + 1}`,
      `File: ${file}`,
      `Line: ${line}`,
      `PDF page: ${note.page}`,
      `Original:\n${note.quote || '(empty)'}`,
      `Comment:\n${note.comment || '(empty)'}`
    ].join('\n')
  })
  return [`Project: ${projectDir || 'Unavailable'}`, ...blocks].join('\n\n')
}
