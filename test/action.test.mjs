/** Runs the action as a runner does: a process of its own, told what to do through its environment. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const TOKEN = 'aFAKEfakeFAKEfakeFAKEfake12345'
const ID = '01kd0000000000000000000001'
const ACTION = fileURLToPath(new URL('../index.mjs', import.meta.url))
const FAST_CLOCK = new URL('./fast-clock.mjs', import.meta.url).href
/** As in fast-clock.mjs. The seconds in these tests are the action's, and take a hundredth of one. */
const SPEED = 100
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let api
let folder

/** What the action needs of the API, as its contract describes it. */
async function fakeApi() {
  const state = { id: ID, seen: [], pushes: [], troubles: [], answer: null, afterSeconds: 0, canceled: false, isDown: () => false, isSilent: () => false, asAnswered: (reply) => reply }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://api')
    let text = ''
    for await (const chunk of request) text += chunk
    const body = text ? JSON.parse(text) : {}
    state.seen.push({ method: request.method, address: request.url, path: url.pathname, wait: url.searchParams.get('wait'), authorization: request.headers.authorization, body, at: Date.now() })
    const reply = (status, value, headers = {}) => {
      const whole = typeof value === 'string' ? value : JSON.stringify(value)
      response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(trouble === 'half' ? whole.slice(0, whole.length / 2) : whole)
    }
    const trouble = state.troubles.shift()
    if (trouble === 'cut' || state.isDown(url.pathname)) return request.socket.destroy()
    if (state.isSilent(url.pathname)) return
    if (trouble?.status) return reply(trouble.status, trouble.text ?? { status: 0, errors: ['Something is wrong.'], ...trouble.body }, trouble.headers)
    if (request.headers.authorization !== `Bearer ${TOKEN}`) return reply(401, { status: 0, code: 'unauthorized', errors: ['application token is invalid'] })
    if (url.pathname.endsWith('/cancel.json')) {
      await state.onCancel?.()
      state.canceled = true
      return reply(200, { status: 1, canceled: 1 })
    }
    if (url.pathname.endsWith('/answer.json')) {
      const until = Date.now() + (Number(url.searchParams.get('wait')) * 1000) / SPEED
      const isAnswered = () => Boolean(state.answer && Date.now() >= state.askedAt + (state.afterSeconds * 1000) / SPEED)
      while (!isAnswered() && !state.canceled && Date.now() < until && !response.destroyed) await sleep(2)
      const answered = isAnswered()
      if (!answered && state.canceled) return reply(410, { status: 0, code: 'gone', errors: ['This push was taken back, so nobody will answer it.'] })
      const answer = answered ? { value: state.answer, label: state.answer, text: null, by: 'guest_1', device: null, at: 1 } : null
      return reply(200, state.asAnswered({ status: 1, id: ID, answered, answer }))
    }
    assert.equal(url.pathname, '/1/messages.json')
    if (!state.pushes.some((push) => push.dedupe === body.dedupe)) state.pushes.push(body)
    state.askedAt ??= Date.now()
    return reply(200, { status: 1, id: state.id, request: ID, answer: null })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return Object.assign(state, {
    url: `http://127.0.0.1:${server.address().port}`,
    stop: () => {
      server.closeAllConnections()
      return new Promise((resolve) => server.close(resolve))
    },
  })
}

async function run(inputs, { env = {}, meanwhile } = {}) {
  const outputFile = join(folder, 'output')
  await rm(outputFile, { force: true })
  const startedAt = Date.now()
  const child = spawn(process.execPath, [`--import=${FAST_CLOCK}`, ACTION], {
    env: {
      PATH: process.env.PATH,
      PUSHME_URL: api.url,
      GITHUB_OUTPUT: outputFile,
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_REPOSITORY: 'octo/site',
      GITHUB_RUN_ID: '42',
      GITHUB_WORKFLOW: 'CI',
      GITHUB_REF_NAME: 'main',
      // What action.yml fills in.
      INPUT_WAIT: '300',
      'INPUT_NO-ANSWER': 'fail',
      INPUT_BUTTONS: '',
      INPUT_STATUS: 'success',
      INPUT_TOKEN: TOKEN,
      ...Object.fromEntries(Object.entries(inputs).map(([name, value]) => [`INPUT_${name.toUpperCase()}`, value])),
      ...env,
    },
  })
  let log = ''
  child.stdout.on('data', (chunk) => (log += chunk))
  child.stderr.on('data', (chunk) => (log += chunk))
  const done = new Promise((resolve) => child.once('close', (code) => resolve(code)))
  await meanwhile?.(child)
  const code = await done
  assert.ok(!log.replace(`::add-mask::${TOKEN}\n`, '').includes(TOKEN), `it showed the token:\n${log}`)
  for (const { address, body } of api.seen) assert.ok(!`${address}${JSON.stringify(body)}`.includes(TOKEN), 'the token belongs in a header')
  // Read the way the runner reads it.
  const written = await readFile(outputFile, 'utf8').catch(() => '')
  const outputs = Object.fromEntries([...written.matchAll(/^(\w+)<<(end-[\w-]+)\n(.*?)\n\2\n/gms)].map(([, name, , value]) => [name, value]))
  return { code, log, outputs, seconds: ((Date.now() - startedAt) * SPEED) / 1000 }
}

beforeEach(async () => {
  api = await fakeApi()
  folder = await mkdtemp(join(tmpdir(), 'pushme-action-'))
})
afterEach(async () => {
  await api.stop()
  await rm(folder, { recursive: true })
})

describe('telling', () => {
  test('says how the job went and links to the run', async () => {
    const { code, log, outputs } = await run({ status: 'failure' })
    assert.equal(code, 0)
    const { dedupe, ...push } = api.pushes[0]
    assert.ok(dedupe)
    assert.deepEqual(push, { title: 'octo/site', message: 'CI failed on main', url: 'https://github.com/octo/site/actions/runs/42', url_title: 'See the run' })
    assert.deepEqual(outputs, { id: ID })
    assert.match(log, new RegExp(`^Pushed \\(${ID}\\)\\.$`, 'm'))
  })

  test('knows the other ways a job can go, and the branch of a pull request', async () => {
    await run({ status: 'success' }, { env: { GITHUB_HEAD_REF: 'new-logo', GITHUB_REF_NAME: '7/merge' } })
    await run({ status: 'cancelled' })
    assert.deepEqual(
      api.pushes.map((push) => push.message),
      ['CI succeeded on new-logo', 'CI was cancelled on main'],
    )
  })

  test('says what it is told to', async () => {
    await run({ message: 'Released 2.0', title: 'site', url: 'https://example.com', priority: 'loud' })
    const { dedupe: _, ...push } = api.pushes[0]
    assert.deepEqual(push, { title: 'site', message: 'Released 2.0', url: 'https://example.com', priority: 'loud' })
  })

  test('tries again, and still sends once', async () => {
    api.troubles.push({ status: 503 }, 'cut', 'half')
    assert.equal((await run({ message: 'Hello' })).code, 0)
    assert.equal(api.seen.length, 4)
    assert.equal(new Set(api.seen.map((request) => request.body.dedupe)).size, 1)
    assert.equal(api.pushes.length, 1)
  })

  test('waits as long as Retry-After says, and never goes round without a pause', async () => {
    for (const [given, least, most] of [
      ['20', 20, 30],
      // The action's clock is some seconds ahead by then.
      [new Date(Date.now() + 100_000).toUTCString(), 60, 110],
      ['', 5, 12],
      ['soon', 5, 12],
      ['0', 1, 8],
      ['-10', 1, 8],
      ['Wed, 21 Oct 2026 07:28:00 GMT', 1, 8],
    ]) {
      api.seen.length = 0
      api.troubles.push({ status: 429, body: { code: 'rate' }, headers: { 'retry-after': given } })
      await run({ message: 'Hello' })
      const pause = ((api.seen[1].at - api.seen[0].at) * SPEED) / 1000
      assert.ok(pause >= least - 0.2 && pause < most, `it waited ${pause} seconds for "${given}"`)
    }
    // Ten minutes are not worth a runner's time.
    api.seen.length = 0
    api.troubles.push({ status: 429, body: { code: 'rate', errors: ['Too many pushes at once.'] }, headers: { 'retry-after': '600' } })
    assert.match((await run({ message: 'Hello' })).log, /::warning .*Too many pushes at once\./)
    assert.equal(api.seen.length, 1)
  })

  test('never fails a build because a push did not go out', async () => {
    api.troubles.push({ status: 429, body: { code: 'quota', errors: ['This month is used up.\nMore on the 1st: 100%'] } })
    const quota = await run({ message: 'Hello' })
    assert.equal(quota.code, 0)
    assert.match(quota.log, /^::warning title=pushme\.party::Nothing was pushed: This month is used up\.%0AMore on the 1st: 100%25$/m)
    assert.equal(api.seen.length, 1)
    const fork = await run({ message: 'Hello', token: '' })
    assert.deepEqual([fork.code, /Pull requests from forks cannot read secrets/.test(fork.log)], [0, true])
    const { log } = await run({ message: 'Hello', token: 'hunter2' })
    assert.match(log, /does not look like the token of a source/)
    assert.ok(!log.includes('hunter2'))
    await api.stop()
    assert.match((await run({ message: 'Hello' })).log, /::warning .*Can't reach 127\.0\.0\.1:\d+ \(ECONNREFUSED\)/)
    api = await fakeApi()
  })

  test('shows nothing from outside that the runner could take for an order', async () => {
    api.id = 'x\n::error::made up'
    const { code, log, outputs } = await run({ message: 'Hello' })
    assert.deepEqual([code, outputs], [0, {}])
    assert.doesNotMatch(log, /made up/)
    assert.match(log, /::warning .*answered with something this action cannot read/)
  })

  test('gives the token to nobody but the API', async () => {
    const met = []
    const stranger = createServer((request, response) => (met.push(request.headers), response.end(JSON.stringify({ status: 1, id: ID }))))
    await new Promise((resolve) => stranger.listen(0, '127.0.0.1', resolve))
    for (const status of [301, 307]) {
      api.troubles.push({ status, headers: { location: `http://127.0.0.1:${stranger.address().port}/` }, text: '' })
      assert.match((await run({ message: 'Hello' })).log, new RegExp(`::warning .*answered with HTTP ${status}\\.`))
    }
    stranger.close()
    assert.deepEqual([met, api.seen.length], [[], 2])
    // Nor to the log, when the API repeats it: `run` looks for it there.
    api.troubles.push({ status: 400, body: { errors: [`${TOKEN} is not a token`] } })
    assert.match((await run({ message: 'Hello' })).log, /<token> is not a token/)
    for (const url of ['http://pushme.party', 'https://pushme.party/?a=b', 'https://me@pushme.party', 'nonsense'])
      assert.match((await run({ message: 'Hello' }, { env: { PUSHME_URL: url } })).log, /PUSHME_URL should look like/)
    assert.equal((await run({ message: 'Hello' }, { env: { PUSHME_URL: `${api.url}/` } })).outputs.id, ID)
  })
})

describe('asking', () => {
  const question = { message: 'Deploy?', buttons: 'Ship it, Not yet' }

  test('hands over the button that was tapped, and keeps it out of the log', async () => {
    Object.assign(api, { answer: 'Ship it', afterSeconds: 130 })
    const { code, log, outputs } = await run(question)
    assert.deepEqual([code, outputs.answer], [0, 'Ship it'])
    assert.match(log, /^Answered\.$/m)
    assert.doesNotMatch(log, /Ship it/)
    assert.deepEqual([api.pushes[0].buttons, api.pushes[0].ttl, api.pushes[0].expire], [['Ship it', 'Not yet'], 300, undefined])
    assert.equal(api.canceled, false)
    // One request a minute.
    assert.deepEqual(
      api.seen.map(({ wait }) => wait),
      [null, '60', '60', '60'],
    )
  })

  test('takes buttons on lines of their own, or as JSON', async () => {
    api.answer = 'yes'
    assert.equal((await run({ ...question, buttons: 'yes\nShip it, now\n\nNot yet\n' })).outputs.answer, 'yes')
    // The API trims a value, and goes by the text when there is none.
    assert.equal((await run({ ...question, buttons: ' [{"label":"Ship it","value":" yes "},"Not yet"]' })).outputs.answer, 'yes')
    assert.equal((await run({ ...question, buttons: '[{"label":" yes ","value":""},{"label":"Look","url":"https://example.com"}]' })).outputs.answer, 'yes')
    assert.deepEqual(api.pushes.map((push) => push.buttons).slice(0, 2), [
      ['yes', 'Ship it, now', 'Not yet'],
      [{ label: 'Ship it', value: ' yes ' }, 'Not yet'],
    ])
  })

  test('fails for buttons it cannot read, instead of sending a plain push', async () => {
    for (const buttons of [' ', ',', '\n', '[]', '["Ship it"', '["Ship it",""]', '[{"value":"yes"}]', '[null]']) {
      const { code, log, outputs } = await run({ ...question, buttons })
      assert.deepEqual([code, outputs], [1, {}], buttons)
      assert.match(log, /^::error title=pushme\.party::No answer: `buttons`/m)
    }
    assert.equal(api.seen.length, 0)
  })

  test('has a question of its own', async () => {
    api.answer = 'Yes'
    await run({ buttons: 'Yes,No' })
    assert.equal(api.pushes[0].message, 'CI is waiting for you on main. Go on?')
  })

  test('fails when nobody taps, and takes the question back', async () => {
    const { code, log, outputs } = await run({ ...question, wait: '1' })
    assert.deepEqual([code, outputs.answer, api.canceled], [1, '', true])
    assert.match(log, /^::error title=pushme\.party::Nobody answered within 1 seconds, so the question was taken back\.$/m)
  })

  test('goes on without an answer when told to', async () => {
    const { code, log, outputs } = await run({ ...question, wait: '1', 'no-answer': 'continue' })
    assert.deepEqual([code, outputs.answer, api.canceled], [0, '', true])
    assert.match(log, /^Nobody answered within 1 seconds/m)
    const unclear = await run({ ...question, 'no-answer': 'ignore' })
    assert.deepEqual([unclear.code, /`no-answer` is fail or continue/.test(unclear.log)], [1, true])
    assert.equal(api.pushes.length, 1)
  })

  test('believes nothing but a tap on one of its own buttons, at the first look and at the last', async () => {
    const tapped = { value: 'Ship it', label: 'Ship it', text: null, by: 'guest_1', device: null, at: 1 }
    const odd = [
      { answered: 'true', answer: tapped },
      { answered: 1, answer: tapped },
      { answered: true, answer: null },
      { answered: true },
      { answered: true, answer: { ...tapped, value: 'ship it' } },
      { answered: true, answer: { ...tapped, value: 'Ship it', text: 'Ship it' } },
      { answered: true, answer: { ...tapped, value: ['Ship it'] } },
    ]
    for (const reply of odd) {
      api.canceled = false
      // The last look comes after taking the question back.
      for (const looksOdd of [() => true, () => api.canceled]) {
        api.asAnswered = (usual) => (looksOdd() ? { status: 1, id: ID, ...reply } : usual)
        api.onCancel = () => (api.answer = 'Ship it')
        const { code, outputs } = await run({ ...question, wait: '1', 'no-answer': 'continue' })
        assert.ok(!outputs.answer, `${JSON.stringify(reply)} became ${outputs.answer}, and exit code ${code}`)
        Object.assign(api, { answer: null, canceled: false })
      }
    }
  })

  test('says that it could not find out, also when told to go on without an answer', async () => {
    api.isDown = (path) => path.endsWith('/answer.json')
    const { code, log, outputs } = await run({ ...question, wait: '30', 'no-answer': 'continue' })
    assert.deepEqual([code, outputs.answer, api.canceled], [1, undefined, true])
    assert.match(log, /^::error title=pushme\.party::No answer: Can't reach /m)
  })

  test('nobody having answered in time stays true when the last look fails', async () => {
    api.onCancel = () => (api.isDown = (path) => path.endsWith('/answer.json'))
    const { code, log } = await run({ ...question, wait: '30', 'no-answer': 'continue' })
    assert.equal(code, 0)
    assert.match(log, /^Nobody answered within 30 seconds/m)
  })

  test('a line that went dead does not keep it much longer than the time it was given', async () => {
    api.isSilent = (path) => path !== '/1/messages.json'
    const { code, log, seconds } = await run({ ...question, wait: '100' })
    assert.equal(code, 1)
    assert.match(log, /No answer: Can't reach 127\.0\.0\.1:\d+ \(TimeoutError\)/)
    assert.ok(seconds < 160, `it took ${seconds} seconds`)
  })

  test('counts an answer that came just as time ran out', async () => {
    api.onCancel = () => (api.answer = 'Ship it')
    const { code, outputs } = await run({ ...question, wait: '1' })
    assert.deepEqual([code, outputs.answer], [0, 'Ship it'])
  })

  test('stops at once when someone else takes the question back', async () => {
    const { code, log, seconds } = await run(question, {
      meanwhile: async () => {
        while (!api.seen.some(({ path }) => path.endsWith('/answer.json'))) await sleep(2)
        api.canceled = true
      },
    })
    assert.equal(code, 1)
    assert.match(log, /The question was taken back before anyone answered it\./)
    assert.ok(seconds < 60, `it went on for ${seconds} seconds`)
    // One that ran out goes the same way, a moment before the time is up.
    api.canceled = true
    assert.match((await run({ ...question, wait: '1' })).log, /Nobody answered within 1 seconds/)
  })

  test('does not wait when told not to', async () => {
    const { code, outputs } = await run({ ...question, wait: '0' })
    assert.deepEqual([code, outputs.answer, outputs.id, api.seen.length], [0, undefined, ID, 1])
  })

  test('keeps waiting when the connection drops', async () => {
    Object.assign(api, { answer: 'Ship it', afterSeconds: 20 })
    api.troubles.push(undefined, 'cut', { status: 502 }, 'half', 'cut')
    assert.equal((await run(question)).outputs.answer, 'Ship it')
  })

  test('each try waits for what is left of the time, not for what was left at the first', async () => {
    // Down for all but the last twenty seconds or so.
    api.isDown = (path) => path.endsWith('/answer.json') && Date.now() < api.askedAt + (80 * 1000) / SPEED
    const firstLook = () => api.seen.find(({ path }) => path.endsWith('/answer.json')).at
    const { code, seconds } = await run({ ...question, wait: '100' })
    assert.equal(code, 1)
    // Its hundred seconds begin once it has heard that the question is out, which is when it first looks for an answer.
    const tries = api.seen.filter(({ path }) => path.endsWith('/answer.json')).map(({ wait, at }) => ({ wait: Number(wait), left: 100 - ((at - firstLook()) * SPEED) / 1000 }))
    assert.ok(tries.some(({ left }) => left <= 21), 'it tried again near the end')
    // The last look waits for nothing. Of the others, ten of these seconds may pass on the way on a busy computer.
    for (const { wait, left } of tries.filter(({ wait }) => wait > 0)) assert.ok(wait <= left + 10, `it asked for ${wait} seconds with ${left} left`)
    assert.ok(seconds < 130, `it took ${seconds} seconds`)
  })

  test('an emergency stops repeating when nobody waits any more', async () => {
    api.answer = 'Ship it'
    for (const [priority, wait, expire] of [
      ['emergency', '600', 600],
      ['Emergency', '5', 30],
      ['2', '86400', 10_800],
      ['loud', '600', undefined],
    ]) {
      await run({ ...question, priority, wait })
      assert.equal(api.pushes.at(-1).expire, expire, `${priority}, ${wait}`)
    }
  })

  test('fails when it could not ask, so nothing that needs a yes goes on', async () => {
    for (const token of ['', 'aWRONGwrongWRONGwrongWRONG1234']) {
      const { code, log, outputs } = await run({ ...question, token })
      assert.deepEqual([code, outputs.answer], [1, undefined])
      assert.match(log, /^::error title=pushme\.party::No answer: /m)
    }
    assert.equal((await run({ ...question, wait: 'forever' })).code, 1)
  })

  test('takes the question back when the workflow is cancelled', async () => {
    for (const signal of ['SIGINT', 'SIGTERM']) {
      api.canceled = false
      api.seen.length = 0
      const { code, outputs, seconds } = await run(question, {
        meanwhile: async (child) => {
          while (!api.seen.some((request) => request.path.endsWith('/answer.json'))) await sleep(2)
          child.kill(signal)
        },
      })
      assert.deepEqual([code, outputs.answer, api.canceled], [130, undefined, true])
      // GitHub gives us seven and a half seconds of its own time, which are 750 here.
      assert.ok(seconds < 400, `it took ${seconds} seconds`)
    }
  })

  test('cancelled is cancelled, even when an answer comes in while it tidies up', async () => {
    const { code, log, outputs } = await run({ ...question, wait: '1' }, {
      meanwhile: async (child) => {
        api.onCancel = async () => {
          api.answer = 'Ship it'
          child.kill('SIGINT')
          await sleep(200)
        }
      },
    })
    assert.deepEqual([code, outputs], [130, { id: ID }])
    assert.doesNotMatch(log, /Answered|::error/)
  })

  test('cannot be tricked into setting another output', async () => {
    api.answer = 'x\nend-1\nid<<end-1\nstolen'
    const { outputs } = await run({ ...question, buttons: JSON.stringify([{ label: 'x', value: api.answer }]) })
    assert.deepEqual(outputs, { id: ID, answer: api.answer })
  })
})
