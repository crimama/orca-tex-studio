import assert from 'node:assert/strict'
import test from 'node:test'
import { createLatestTask } from './latest-task.mjs'

test('live preview retains the latest request while a compile is running', async () => {
  const started = []
  let release
  const first = new Promise((resolve) => { release = resolve })
  let done
  const finished = new Promise((resolve) => { done = resolve })
  const submit = createLatestTask(async (value) => {
    started.push(value)
    if (value === 'first') await first
    if (value === 'latest') done()
  })

  submit('first')
  submit('intermediate')
  submit('latest')
  assert.deepEqual(started, ['first'])
  release()
  await finished
  assert.deepEqual(started, ['first', 'latest'])
})

test('live preview continues with the latest request after a task fails', async () => {
  const started = []
  const errors = []
  let release
  const first = new Promise((resolve) => { release = resolve })
  let done
  const finished = new Promise((resolve) => { done = resolve })
  const submit = createLatestTask(async (value) => {
    started.push(value)
    if (value === 'first') {
      await first
      throw new Error('compile failed')
    }
    done()
  }, (error) => errors.push(error.message))

  submit('first')
  submit('latest')
  release()
  await finished
  assert.deepEqual(started, ['first', 'latest'])
  assert.deepEqual(errors, ['compile failed'])
})
