import type { RequestHandler } from 'express'
import { connectToDatabase } from '../config/database.js'

/**
 * Ensures the cached MongoDB connection is open before database-backed handlers run.
 * Mount it on each domain router (`router.use(requireDatabase)`), so it runs after the
 * app-level chain (helmet … csrfGuard) and before rateLimit/authenticate (DESIGN §6.1).
 * Health and docs stay database-free. Failures surface as 503 SERVICE_UNAVAILABLE.
 */
export const requireDatabase: RequestHandler = async (_req, _res, next) => {
  await connectToDatabase()
  next()
}
