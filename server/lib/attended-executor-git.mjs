import { timingSafeEqual } from 'node:crypto'
import express from 'express'
import { createGitHttpHandler } from './git-http.mjs'

export function createAttendedExecutorGitApp({ token, repositoryForProject }) {
  if (!token) throw new Error('the attended executor Git listener requires a dedicated token')
  const secret = Buffer.from(token)
  const app = express()
  app.use(createGitHttpHandler({
    uploadPackOnly: true,
    resolveIdentity(candidate) {
      const received = Buffer.from(candidate)
      return received.length === secret.length && timingSafeEqual(received, secret)
    },
    repositoryForProject,
  }))
  app.use((_req, res) => res.status(403).end('attended executor access is fetch-only'))
  return app
}
