import { Router } from 'express'
import { requireRead } from '../lib/auth.mjs'
import { classroomPrincipal } from './classroom-api.mjs'

/**
 * The call and its transcripts belong to the people who work here. A classroom
 * student can reach the same server, and is refused both.
 */
export function isClassroomStudent(req) {
  const store = req.app.locals.classroomStore
  if (!store) return false
  return (req.app.locals.resolveClassroomPrincipal || classroomPrincipal)(req, store)?.role === 'student'
}

export function refuseStudents(req, res, next) {
  if (isClassroomStudent(req)) return res.status(403).json({ error: 'Calls are not open to classroom students' })
  next()
}

export function createCallRouter(call) {
  const router = Router()
  router.use(requireRead, refuseStudents)

  router.get('/', async (req, res) => { res.json({ meetings: await call.list() }) })

  router.get('/:id/transcript.md', async (req, res) => {
    const source = await call.read(req.params.id)
    if (source === null) return res.status(404).json({ error: 'There is no transcript of that call' })
    res.set('Cache-Control', 'private, no-store')
    if (req.query.render !== '1') return res.type('text/markdown').send(source)
    const { renderMarkdownColumnHtml } = await import('../lib/build-markdown.mjs')
    const title = source.slice(2, source.indexOf('\n'))
    const after = Number(req.query.after) || 0
    if (after) {
      const added = source.split('\n').slice(after).join('\n')
      if (!added.trim()) return res.sendStatus(204)
      return res.type('html').send(renderMarkdownColumnHtml({ source: '\n'.repeat(after) + added, title, isTaskDoc: false }))
    }
    const html = renderMarkdownColumnHtml({ source, title, isTaskDoc: false })
    const { meeting } = call.state()
    res.type('html').send(meeting === req.params.id ? html.replace('</body>', `<script>(${followTranscript})()</script></body>`) : html)
  })
  return router
}

/** Runs in an open transcript: adds what is said below, and moves nothing. */
/* global document, location, DOMParser */
function followTranscript() {
  const lineOf = element => Number(element.dataset.sourceEndLine)
  let last = Math.max(0, ...[...document.querySelectorAll('[data-source-end-line]')].map(lineOf))
  const look = async () => {
    try {
      const response = await fetch(location.pathname + '?render=1&after=' + last)
      if (response.status === 200) {
        const added = new DOMParser().parseFromString(await response.text(), 'text/html')
        for (const element of added.querySelectorAll('body > [data-source-end-line]')) {
          if (lineOf(element) <= last) continue
          last = lineOf(element)
          document.body.append(element)
        }
      }
    } catch { /* the server is away for a moment; the next look finds the same lines */ }
    setTimeout(look, 2000)
  }
  setTimeout(look, 2000)
}
