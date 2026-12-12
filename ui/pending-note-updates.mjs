export function mergePendingNoteUpdates(notes, updates, projectDir, target) {
  return notes.map((note) => {
    let merged = note
    for (const update of updates) {
      if (update.projectDir === projectDir && update.target === target && update.id === note.id) {
        merged = { ...merged, ...update.patch }
      }
    }
    return merged
  })
}
