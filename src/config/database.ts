import type { ConnectOptions } from 'mongoose'
import mongoose from './mongoose.js'
import { env } from './env.js'
import { ApiError } from '../middleware/errors.js'

/**
 * T-20, DESIGN §6.1: one connection per function instance, cached on globalThis so
 * warm serverless invocations (and module reloads) reuse it. maxPoolSize stays small
 * because every deployment shares one Atlas M0 database and its connection limit.
 */
export const connectionOptions = {
  maxPoolSize: 5,
  // Fail fast instead of queueing queries when there is no connection.
  bufferCommands: false,
  serverSelectionTimeoutMS: 5_000,
} as const satisfies ConnectOptions

type ConnectionCache = { promise: Promise<typeof mongoose> | null }

const globalWithCache = globalThis as typeof globalThis & { __cdcMongoose?: ConnectionCache }
const cache: ConnectionCache = (globalWithCache.__cdcMongoose ??= { promise: null })

// Tests must never reach the shared Atlas database (there is only one).
const LOCAL_URI = /^mongodb:\/\/(?:[^@/]*@)?(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?]|$)/

/**
 * Resolves with the connected Mongoose instance. Concurrent callers share the same
 * in-flight promise; a failed attempt clears the cache so the next call retries.
 * Rejects with SERVICE_UNAVAILABLE (503) and logs only the error class name,
 * never the URI or the driver message (which can contain hosts or credentials).
 */
export function connectToDatabase(): Promise<typeof mongoose> {
  if (cache.promise) return cache.promise

  const uri = env.MONGODB_URI
  if (!uri) return Promise.reject(unavailable('MissingMongoUri'))
  if (env.NODE_ENV === 'test' && !LOCAL_URI.test(uri)) {
    return Promise.reject(unavailable('NonLocalTestDatabase'))
  }

  const attempt = mongoose.connect(uri, connectionOptions).catch((error: unknown) => {
    if (cache.promise === attempt) cache.promise = null
    throw unavailable(error instanceof Error ? error.name : 'UnknownError')
  })
  cache.promise = attempt
  return attempt
}

/** Closes the cached connection. For tests and one-off scripts, not request handlers. */
export async function disconnectDatabase(): Promise<void> {
  cache.promise = null
  await mongoose.disconnect()
}

function unavailable(reason: string): ApiError {
  console.error({ event: 'database.connect_failed', reason })
  return new ApiError('SERVICE_UNAVAILABLE')
}
