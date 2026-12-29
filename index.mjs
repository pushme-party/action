// Runs on the runner's own Node 24: nothing to install and nothing to build.
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'

const { env } = process
const API = (env.PUSHME_URL || 'https://pushme.party').replace(/\/+$/, '')
/** Short enough that no router on the way forgets the connection. */
const HOLD_SECONDS = 60
/** For the reply to get here once the API stops holding the request. */
const TRAVEL_SECONDS = 10
/** For each of the two requests that tidy up. A cancelled workflow only gives us a few seconds. */
const TIDY_SECONDS = 5
/** Asked to wait longer than this before a push can go out, we say so instead. */
const LONGEST_PAUSE_SECONDS = 120

const input = (name) => (env[`INPUT_${name.toUpperCase()}`] ?? '').trim()
const token = input('token').replace(/^https?:\/\/[^/]+\//, '')
/** Given buttons make it a question, also when there is something wrong with them. */
const isQuestion = (env.INPUT_BUTTONS ?? '') !== ''
/** Set when the workflow is cancelled. From then on, no answer counts. */
const cancelled = new AbortController()

/** GitHub reads lines that start with `::` as orders, so what goes in one is escaped the way it asks. */
const annotate = (level, text) => console.log(`::${level} title=pushme.party::${text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`)

/** The delimiter is random, so nothing in a value can end it early and set another output. */
function output(name, value) {
  const end = `end-${randomUUID()}`
  appendFileSync(env.GITHUB_OUTPUT, `${name}<<${end}\n${value}\n${end}\n`)
}

/** Ends early, with an error, when the workflow is cancelled. */
async function sleep(seconds) {
  const { signal } = cancelled
  signal.throwIfAborted()
  let onCancel
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, seconds * 1000)
    onCancel = () => (clearTimeout(timer), reject(signal.reason))
    signal.addEventListener('abort', onCancel)
  }).finally(() => signal.removeEventListener('abort', onCancel))
}

/** Why a request did not work, and in how many seconds it may work after all: null when trying again is no use. */
class Trouble extends Error {
  constructor(message, retryIn = null, code = null) {
    super(message)
    this.retryIn = retryIn
    this.code = code
  }
}

/** Seconds, from a `Retry-After` that is a number, a date, or neither. At least one, so nothing ever goes round without a pause. */
function pauseFrom(header) {
  const given = header?.trim()
  const seconds = Number.isFinite(Number(given)) ? Number(given) : (Date.parse(given) - Date.now()) / 1000
  return Math.max(1, given && !Number.isNaN(seconds) ? seconds : 5)
}

/** One request. `read` takes what we need from the reply, and returns undefined when that is not in it. */
async function request(method, path, read, { body, seconds = 30, signal = cancelled.signal } = {}) {
  const { host } = new URL(API)
  let response
  let text
  try {
    response = await fetch(`${API}${path}`, {
      method,
      // In a header, because addresses end up in logs. And not followed anywhere else, because it would go along.
      headers: { authorization: `Bearer ${token}`, 'user-agent': 'pushme-party/github-action', ...(body ? { 'content-type': 'application/json' } : {}) },
      redirect: 'manual',
      body: body && JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(seconds * 1000)]),
    })
    text = await response.text()
  } catch (error) {
    throw new Trouble(`Can't reach ${host} (${error.cause?.code ?? error.name}).`, 5)
  }
  let reply = null
  try {
    // What comes back may be shown, so it is cleaned of the token first.
    reply = JSON.parse(text.replaceAll(token, '<token>'))
  } catch {
    // Not from pushme.party, or not all of it.
  }
  const found = response.ok && reply?.status === 1 ? read(reply) : undefined
  if (found !== undefined) return found
  if (response.ok) throw new Trouble(`${host} answered with something this action cannot read.`, 5)
  const reason = Array.isArray(reply?.errors) ? reply.errors.join(' ') : `${host} answered with HTTP ${response.status}.`
  // The month's pushes being used up also answers 429, and no wait mends that.
  const isPassing = response.status >= 500 || (response.status === 429 && reply?.code !== 'quota')
  throw new Trouble(reason, isPassing ? pauseFrom(response.headers.get('retry-after')) : null, reply?.code)
}

/** Sends a push and returns its id. Tried a few times with the same key, so a push whose reply got lost is not sent twice. */
async function send(push) {
  const body = { ...push, dedupe: randomUUID() }
  const readId = ({ id }) => (/^[0-9a-z]{26}$/.test(id) ? id : undefined)
  for (let triesLeft = 3; ; triesLeft -= 1) {
    try {
      return await request('POST', '/1/messages.json', readId, { body })
    } catch (error) {
      if (error.retryIn === null || error.retryIn > LONGEST_PAUSE_SECONDS || !triesLeft) throw error
      await sleep(error.retryIn)
    }
  }
}

/**
 * Asks for the answer once: the value of the button that was tapped, null when nobody has yet, or 'gone' when nobody
 * will. Every look goes through here, so none of them believes anything but a tap on one of our buttons.
 */
async function look(id, values, wait, options) {
  const readAnswer = ({ answered, answer }) => {
    if (answered !== true) return null
    return values.includes(answer?.value) && answer.text === null ? { value: answer.value } : undefined
  }
  try {
    return await request('GET', `/1/messages/${id}/answer.json?wait=${wait}`, readAnswer, options)
  } catch (error) {
    if (error.code === 'gone') return 'gone'
    throw error
  }
}

async function waitForAnswer(id, values, until) {
  for (;;) {
    const askedAt = Date.now()
    const hold = Math.min(HOLD_SECONDS, Math.max(0, Math.ceil((until - askedAt) / 1000)))
    let pause = 0
    try {
      const answer = await look(id, values, hold, { seconds: hold + TRAVEL_SECONDS })
      if (answer || Date.now() >= until) return answer
      // Told "not yet" early: the server is not holding the request, so do not ask again at once.
      if (Date.now() - askedAt < hold * 1000 - 500) pause = 5
    } catch (error) {
      if (error.retryIn === null || Date.now() + error.retryIn * 1000 >= until) throw error
      pause = error.retryIn
    }
    if (pause) await sleep(Math.min(pause, (until - Date.now()) / 1000))
  }
}

/** Waits, and leaves no question behind that nobody waits for any more. */
async function hearAnswer(id, values, until) {
  let answer = null
  let trouble = null
  try {
    answer = await waitForAnswer(id, values, until)
  } catch (error) {
    trouble = error
  }
  if (!answer) {
    const tidying = { seconds: TIDY_SECONDS, signal: new AbortController().signal }
    const isTakenBack = await request('POST', `/1/messages/${id}/cancel.json`, () => true, tidying).catch(() => false)
    const isOver = !trouble || trouble.retryIn !== null
    if (isTakenBack && isOver && !cancelled.signal.aborted) {
      try {
        // Someone may have answered just before we took it back. That answer counts.
        const last = await look(id, values, 0, tidying)
        answer = last === 'gone' ? null : last
        trouble = null
      } catch {
        // Then what the wait ended in still stands.
      }
    }
  }
  // Cancelled is cancelled, whatever came in meanwhile.
  cancelled.signal.throwIfAborted()
  if (trouble) throw trouble
  return answer
}

const labelOf = (button) => String((typeof button === 'object' ? button?.label : button) ?? '').trim()
/** What comes back when a button is tapped, as the API makes it out. */
const valueOf = (button) => String(button.value ?? '').trim() || labelOf(button)

/** `Ship it, Not yet`, one on each line, or JSON. */
function readButtons(text) {
  let buttons
  try {
    buttons = text.trim().startsWith('[')
      ? JSON.parse(text)
      : text
          .split(text.includes('\n') ? '\n' : ',')
          .map((label) => label.trim())
          .filter(Boolean)
  } catch {
    throw new Error('`buttons` starts like JSON, but cannot be read as that.')
  }
  if (!buttons.length || !buttons.every(labelOf)) throw new Error('`buttons` has no text for a button. Write them like this: Ship it, Not yet')
  return buttons
}

/** `CI failed on main`, or a question when there are buttons. */
function defaultMessage() {
  const what = env.GITHUB_WORKFLOW ?? 'The workflow'
  const branch = env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME
  const where = branch ? ` on ${branch}` : ''
  if (isQuestion) return `${what} is waiting for you${where}. Go on?`
  const how = { success: 'succeeded', failure: 'failed', cancelled: 'was cancelled' }[input('status')] ?? 'finished'
  return `${what} ${how}${where}`
}

/** How long a question stays around: no longer than this waits. `ttl` does that, except for an emergency, which has `expire`. */
function lifetime(wait, priority) {
  const isEmergency = ['emergency', '2'].includes(priority.toLowerCase())
  return { ttl: wait, ...(isEmergency ? { expire: Math.min(Math.max(wait, 30), 10_800) } : {}) }
}

async function main() {
  if (!/^a[A-Za-z0-9]{29}$/.test(token)) {
    throw new Error(
      token
        ? '`token` does not look like the token of a source: 30 letters and numbers, starting with a. Copy it from https://pushme.party/app/sources'
        : 'There is no token. Add a repository secret named PUSHME_TOKEN and pass it as `token`. Pull requests from forks cannot read secrets.',
    )
  }
  console.log(`::add-mask::${token}`)
  if (!/^(https:\/\/[\w.-]+(:\d+)?|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/.test(API)) throw new Error('PUSHME_URL should look like https://pushme.party.')
  const wait = Number(input('wait') || 300)
  if (!Number.isInteger(wait) || wait < 0) throw new Error('`wait` is a number of seconds, such as 600.')
  const noAnswer = input('no-answer') || 'fail'
  if (!['fail', 'continue'].includes(noAnswer)) throw new Error('`no-answer` is fail or continue.')
  const buttons = isQuestion ? readButtons(env.INPUT_BUTTONS) : []
  const priority = input('priority')

  const id = await send({
    title: input('title') || env.GITHUB_REPOSITORY,
    message: input('message') || defaultMessage(),
    ...(input('url') ? { url: input('url') } : { url: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`, url_title: 'See the run' }),
    ...(priority ? { priority } : {}),
    ...(isQuestion ? { buttons, ...(wait ? lifetime(wait, priority) : {}) } : {}),
  })
  output('id', id)
  if (!isQuestion || !wait) return console.log(`Pushed (${id}).`)

  console.log(`Asked (${id}). Waiting up to ${wait} seconds for an answer.`)
  const until = Date.now() + wait * 1000
  const answer = await hearAnswer(id, buttons.map(valueOf), until)
  output('answer', answer?.value ?? '')
  // What it was is in the output. A log is for everyone who can see the run.
  if (answer?.value) return console.log('Answered.')
  // A question can run out a second before we stop waiting. Anything sooner was somebody's doing.
  const nobody = Date.now() < until - 2000 ? 'The question was taken back before anyone answered it.' : `Nobody answered within ${wait} seconds, so the question was taken back.`
  if (noAnswer === 'continue') return console.log(nobody)
  annotate('error', nobody)
  process.exitCode = 1
}

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => cancelled.abort())
try {
  await main()
} catch (error) {
  // A push that did not go out is no reason to fail a build. A question that was never asked is: nobody said yes.
  if (!cancelled.signal.aborted) annotate(isQuestion ? 'error' : 'warning', isQuestion ? `No answer: ${error.message}` : `Nothing was pushed: ${error.message}`)
  process.exitCode = cancelled.signal.aborted ? 130 : isQuestion ? 1 : 0
}
