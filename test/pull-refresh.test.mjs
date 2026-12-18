import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchAllOpenPullRequests } from '../api.js'

function reply(name, number) {
  return Response.json({ data: { repository: {
    nameWithOwner: 'sample/' + name,
    pullRequests: { nodes: [{ number }] },
  } } })
}

test('large selections bound concurrent reads and keep results and failures in selection order', async t => {
  const repos = Array.from({ length: 42 }, (_, i) => 'sample/project-' + i)
  let active = 0, peak = 0
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const { name } = JSON.parse(init.body).variables
    const index = Number(name.split('-')[1])
    peak = Math.max(peak, ++active)
    if (index % 2 === 0) await new Promise(setImmediate)
    active--
    if (index === 2 || index === 7) throw new Error('offline')
    return reply(name, index + 1)
  })
  const result = await fetchAllOpenPullRequests('fixture', repos)
  assert.deepEqual(result.rows.map(row => row.repository), repos.filter((_, i) => i !== 2 && i !== 7))
  assert.deepEqual(result.errors, [
    { repository: 'sample/project-2', message: 'offline' },
    { repository: 'sample/project-7', message: 'offline' },
  ])
  assert.ok(peak > 1 && peak <= 6, 'bounded parallelism')
})

test('missing pull data is a per-repository failure, not a successful empty list', async t => {
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const { name } = JSON.parse(init.body).variables
    if (name === 'broken') return new Response('partial')
    if (name === 'missing') return Response.json({ data: { repository: null } })
    if (name === 'empty') return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } })
    return reply(name, 5)
  })
  const result = await fetchAllOpenPullRequests('fixture', ['sample/broken', 'sample/ok', 'sample/missing', 'sample/empty'])
  assert.deepEqual(result.rows.map(row => row.number), [5])
  assert.deepEqual(result.errors.map(error => error.repository), ['sample/broken', 'sample/missing'])
})

const settle = () => new Promise(resolve => setTimeout(resolve, 0))

test('a slow repository does not hold back the reads queued behind it', async t => {
  const repos = Array.from({ length: 8 }, (_, i) => 'sample/project-' + i)
  const started = []
  let releaseFirst
  const firstHeld = new Promise(resolve => { releaseFirst = resolve })
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const { name } = JSON.parse(init.body).variables
    started.push(name)
    if (name === 'project-0') await firstHeld
    return reply(name, started.length)
  })
  const pending = fetchAllOpenPullRequests('fixture', repos)
  await settle()
  assert.ok(started.includes('project-6') && started.includes('project-7'),
    'freed slots start the next repositories while the first read is still pending')
  releaseFirst()
  const result = await pending
  assert.deepEqual(result.rows.map(row => row.repository), repos)
})

test('a superseded refresh starts no further reads', async t => {
  const repos = Array.from({ length: 8 }, (_, i) => 'sample/project-' + i)
  const started = []
  let current = true
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const { name } = JSON.parse(init.body).variables
    started.push(name)
    await settle()
    return reply(name, 1)
  })
  const pending = fetchAllOpenPullRequests('fixture', repos, { isCurrent: () => current })
  current = false
  await pending
  assert.deepEqual(started, repos.slice(0, 6).map(repo => repo.split('/')[1]))
})
