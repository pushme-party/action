// Loaded before the action: time passes a hundred times as fast for it. The stand-in for the API keeps up with that.
export const SPEED = 100

const { setTimeout: slow } = globalThis
const { now } = Date
const startedAt = now()
const { timeout } = AbortSignal

globalThis.setTimeout = (work, delay, ...rest) => slow(work, delay / SPEED, ...rest)
Date.now = () => startedAt + (now() - startedAt) * SPEED
AbortSignal.timeout = (delay) => timeout.call(AbortSignal, Math.ceil(delay / SPEED))
