export function createLatestTask(run, onError = (error) => console.error('Live preview task failed:', error)) {
  let running = false
  let pending = null

  return function submit(value) {
    pending = value
    if (running) return
    running = true
    void (async () => {
      try {
        while (pending !== null) {
          const next = pending
          pending = null
          try {
            await run(next)
          } catch (error) {
            onError(error)
          }
        }
      } finally {
        running = false
      }
    })()
  }
}
