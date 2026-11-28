import express from 'express'
import { MongoMemoryServer } from 'mongodb-memory-server'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.js'
import { connectionOptions, connectToDatabase, disconnectDatabase } from '../config/database.js'
import { env, envSchema } from '../config/env.js'
import mongoose from '../config/mongoose.js'
import { requireDatabase } from '../middleware/database.js'
import { errorResponseSchema } from '../schemas/error.js'

const secureHeaders = { 'X-Forwarded-Proto': 'https' }
const originalUri = env.MONGODB_URI

// A stand-in domain module (routes → controller → service → model), as later stories add.
const Probe =
  mongoose.models.DatabaseProbe ??
  mongoose.model('DatabaseProbe', new mongoose.Schema({ label: { type: String, required: true } }))

const probeService = {
  async createAndCount(label: string) {
    await Probe.create({ label })
    return Probe.countDocuments({ label })
  },
}

function probeApp() {
  const router = express.Router()
  router.use(requireDatabase)
  router.get('/probe', async (_req, res) => {
    res.json({ count: await probeService.createAndCount('probe') })
  })
  return createApp(router)
}

let server: MongoMemoryServer

beforeAll(async () => {
  server = await MongoMemoryServer.create()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await disconnectDatabase()
  env.MONGODB_URI = server.getUri()
})

afterAll(async () => {
  await disconnectDatabase()
  await server.stop()
  if (originalUri === undefined) delete env.MONGODB_URI
  else env.MONGODB_URI = originalUri
})

describe('T-20 cached MongoDB connection', () => {
  it('T-20 connects with a pool of at most 5 and without command buffering', async () => {
    env.MONGODB_URI = server.getUri()
    const connect = vi.spyOn(mongoose, 'connect')

    await connectToDatabase()

    expect(connect).toHaveBeenCalledWith(server.getUri(), connectionOptions)
    expect(connectionOptions.maxPoolSize).toBe(5)
    expect(mongoose.connection.readyState).toBe(1)
  })

  it('T-20 caches the connection promise on globalThis', async () => {
    env.MONGODB_URI = server.getUri()
    const pending = connectToDatabase()

    const cache = (globalThis as { __cdcMongoose?: { promise: unknown } }).__cdcMongoose
    expect(cache?.promise).toBe(pending)
    await pending
  })

  it('T-20 concurrent requests reuse one connection', async () => {
    env.MONGODB_URI = server.getUri()
    const connect = vi.spyOn(mongoose, 'connect')
    const app = probeApp()

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => request(app).get('/api/v1/probe').set(secureHeaders)),
    )

    expect(responses.map((response) => response.status)).toEqual(Array(10).fill(200))
    expect(connect).toHaveBeenCalledTimes(1)
    const [first, second] = await Promise.all([connectToDatabase(), connectToDatabase()])
    expect(first).toBe(second)
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('T-20 a failed connection returns 503 and the next request retries', async () => {
    env.MONGODB_URI = server.getUri()
    const connect = vi
      .spyOn(mongoose, 'connect')
      .mockRejectedValueOnce(new Error('server selection timed out'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = probeApp()

    const failed = await request(app).get('/api/v1/probe').set(secureHeaders)
    expect(failed.status).toBe(503)
    expect(errorResponseSchema.parse(failed.body).error.code).toBe('SERVICE_UNAVAILABLE')

    const retried = await request(app).get('/api/v1/probe').set(secureHeaders)
    expect(retried.status).toBe(200)
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it('T-20 a real unreachable server fails and a later attempt recovers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const connect = vi.spyOn(mongoose, 'connect')
    connect.mockImplementationOnce((uri, options) =>
      mongoose.connect(uri.replace(/:\d+/, ':1'), { ...options, serverSelectionTimeoutMS: 200 }),
    )

    await expect(connectToDatabase()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    await mongoose.disconnect()
    await expect(connectToDatabase()).resolves.toBe(mongoose)
  })

  it('T-20 domain services read and write through the cached connection', async () => {
    env.MONGODB_URI = server.getUri()
    await Probe.deleteMany({}).catch(() => {}) // not connected yet: bufferCommands is off

    const app = probeApp()
    const first = await request(app).get('/api/v1/probe').set(secureHeaders)
    const second = await request(app).get('/api/v1/probe').set(secureHeaders)

    expect(first.body.count).toBeGreaterThan(0)
    expect(second.body.count).toBe(first.body.count + 1)
  })

  it('T-20 never logs the connection string or driver message', async () => {
    const secretUri = 'mongodb://admin:s3cret-pass@127.0.0.1:27999/club'
    env.MONGODB_URI = secretUri
    vi.spyOn(mongoose, 'connect').mockRejectedValueOnce(
      Object.assign(new Error(`failed to connect to ${secretUri}`), {
        name: 'MongooseServerSelectionError',
      }),
    )
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    const response = await request(probeApp()).get('/api/v1/probe').set(secureHeaders)

    expect(response.status).toBe(503)
    expect(JSON.stringify(response.body)).not.toContain('s3cret')
    const logged = JSON.stringify(log.mock.calls)
    expect(logged).toContain('MongooseServerSelectionError')
    expect(logged).not.toContain('s3cret')
    expect(logged).not.toContain('127.0.0.1')
  })
})

describe('T-20 deliberate health and test setup', () => {
  it('T-20 health responds without a database', async () => {
    delete env.MONGODB_URI
    const connect = vi.spyOn(mongoose, 'connect')

    const response = await request(createApp()).get('/api/v1/health').set(secureHeaders)

    expect(response.status).toBe(200)
    expect(connect).not.toHaveBeenCalled()
  })

  it('T-20 database-backed routes return 503 when MONGODB_URI is missing', async () => {
    delete env.MONGODB_URI
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const connect = vi.spyOn(mongoose, 'connect')

    const response = await request(probeApp()).get('/api/v1/probe').set(secureHeaders)

    expect(response.status).toBe(503)
    expect(connect).not.toHaveBeenCalled()
  })

  it('T-20 tests refuse to connect to the shared (non-local) database', async () => {
    env.MONGODB_URI = 'mongodb+srv://user:pass@cluster0.example.mongodb.net/colmandevclub'
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const connect = vi.spyOn(mongoose, 'connect')

    await expect(connectToDatabase()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(connect).not.toHaveBeenCalled()
  })
})

describe('T-20 MONGODB_URI validation', () => {
  const production = {
    NODE_ENV: 'production',
    VERCEL_ENV: 'production',
    APP_ORIGIN: 'https://colmandevclub.vercel.app',
    GMAIL_USER: 'club@example.com',
    GMAIL_APP_PASSWORD: 'abcdabcdabcdabcd',
  }
  const atlas = 'mongodb+srv://app:pw@cluster0.example.mongodb.net/colmandevclub'
  const fields = (input: Record<string, string>) => {
    const result = envSchema.safeParse(input)
    return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'))
  }

  it.each([
    ['production', production],
    ['preview', { NODE_ENV: 'production', VERCEL_ENV: 'preview' }],
  ])('T-20 requires MONGODB_URI in %s', (_name, input) => {
    expect(fields(input)).toContain('MONGODB_URI')
    expect(fields({ ...input, MONGODB_URI: atlas })).not.toContain('MONGODB_URI')
  })

  it('R-44.1 deployed environments require a TLS mongodb+srv URI', () => {
    expect(fields({ ...production, MONGODB_URI: 'mongodb://10.0.0.1:27017/club' })).toEqual([
      'MONGODB_URI',
    ])
  })

  it('T-20 MONGODB_URI is optional locally and in tests', () => {
    expect(fields({ NODE_ENV: 'development' })).toEqual([])
    expect(fields({ NODE_ENV: 'test', MONGODB_URI: 'mongodb://127.0.0.1:27017/' })).toEqual([])
  })

  it.each(['https://cluster0.mongodb.net', 'not a uri', 'mongodb://'])(
    'T-20 rejects a malformed MONGODB_URI: %s',
    (uri) => {
      expect(fields({ NODE_ENV: 'development', MONGODB_URI: uri })).toEqual(['MONGODB_URI'])
    },
  )

  it('T-20 validation issues never contain the URI', () => {
    const result = envSchema.safeParse({ ...production, MONGODB_URI: 'mongodb://u:topsecret@h/db' })
    expect(JSON.stringify(result.error?.issues)).not.toContain('topsecret')
  })
})
