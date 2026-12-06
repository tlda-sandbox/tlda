import { timingSafeEqual } from 'node:crypto'
import express from 'express'
import { createGitHttpHandler } from './git-http.mjs'

export function createPrimaryBookExecutorGitApp({ token, isBookProject, repositoryForProject }) {
  if (!token) throw new Error('the primary book Git listener requires a dedicated token')
  const secret = Buffer.from(token)
  const app = express()
  app.use(createGitHttpHandler({
    uploadPackOnly: true,
    resolveIdentity(candidate) {
      const received = Buffer.from(candidate)
      return received.length === secret.length && timingSafeEqual(received, secret)
    },
    async repositoryForProject(project) {
      if (!await isBookProject(project)) throw new Error('project is outside the active primary book')
      return repositoryForProject(project)
    },
  }))
  app.use((_req, res) => res.status(403).end('primary book executor access is fetch-only'))
  return app
}
