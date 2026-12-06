import { spawn } from 'node:child_process'
import { basename, dirname } from 'node:path'

function studentCredential(req) {
  const supplied = req.headers['x-tlda-student-token']
  if (typeof supplied === 'string' && supplied) return supplied
  const authorization = req.headers.authorization
  if (!authorization?.startsWith('Basic ')) return null
  const decoded = Buffer.from(authorization.slice(6), 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  return colon > 0 ? decoded.slice(colon + 1) : null
}

function sendGit(req, res, repository, endpoint, query) {
  const child = spawn('git', ['http-backend'], {
    env: {
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: dirname(repository),
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: `/${basename(repository)}/${endpoint}`,
      REQUEST_METHOD: req.method,
      QUERY_STRING: query,
      REMOTE_USER: 'classroom-student',
      CONTENT_TYPE: req.headers['content-type'] || '',
      CONTENT_LENGTH: req.headers['content-length'] || '',
      HTTP_CONTENT_ENCODING: req.headers['content-encoding'] || '',
      HTTP_GIT_PROTOCOL: req.headers['git-protocol'] === 'version=2' ? 'version=2' : '',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'receive.denyNonFastForwards',
      GIT_CONFIG_VALUE_0: 'true',
      GIT_CONFIG_KEY_1: 'transfer.hideRefs',
      GIT_CONFIG_VALUE_1: 'refs/handin',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let header = Buffer.alloc(0)
  let acceptedHeaders = false
  const fail = () => {
    if (!res.headersSent) res.status(502).end('Classroom could not serve this Git draft.')
    else res.destroy()
  }
  child.on('error', fail)
  child.stderr.resume()
  child.stdin.on('error', () => {})
  req.on('aborted', () => child.kill())
  res.on('close', () => {
    if (!res.writableFinished) child.kill()
  })
  function readHeader(chunk) {
    header = Buffer.concat([header, chunk])
    const delimiter = /\r?\n\r?\n/.exec(header.toString('latin1'))
    if (!delimiter && header.length <= 16_384) return
    if (!delimiter || delimiter.index > 16_384) {
      child.kill()
      fail()
      return
    }
    for (const line of header.subarray(0, delimiter.index).toString('latin1').split(/\r?\n/)) {
      const colon = line.indexOf(':')
      if (colon < 1) continue
      const name = line.slice(0, colon).toLowerCase()
      const value = line.slice(colon + 1).trim()
      if (name === 'status') res.statusCode = Number.parseInt(value, 10)
      if (['content-type', 'expires', 'pragma', 'cache-control'].includes(name)) res.setHeader(name, value)
    }
    acceptedHeaders = true
    child.stdout.removeListener('data', readHeader)
    const body = header.subarray(delimiter.index + delimiter[0].length)
    if (body.length) res.write(body)
    child.stdout.pipe(res)
  }
  child.stdout.on('data', readHeader)
  child.on('close', () => {
    if (!acceptedHeaders && !res.writableEnded) fail()
  })
  req.pipe(child.stdin)
}

export function createClassroomDraftGit({ resolveDraft }) {
  return async function classroomDraftGit(req, res, next) {
    const url = new URL(req.url, 'http://localhost')
    const match = url.pathname.match(/^\/git\/classroom\/assignments\/([A-Za-z0-9._-]+)\/draft\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/)
    if (!match) return next()
    const [, rawAssignment, endpoint] = match
    const assignment = decodeURIComponent(rawAssignment)
    if (assignment === '.' || assignment === '..') return res.status(400).end('Invalid assignment identifier.')
    const service = url.searchParams.get('service')
    const discovery = req.method === 'GET' && endpoint === 'info/refs' &&
      ['git-upload-pack', 'git-receive-pack'].includes(service)
    const request = req.method === 'POST' && ['git-upload-pack', 'git-receive-pack'].includes(endpoint)
    if (!discovery && !request) return res.status(405).end('Unsupported Git draft request.')
    try {
      const token = studentCredential(req)
      const repository = token && await resolveDraft(token, assignment)
      if (!repository) {
        res.setHeader('WWW-Authenticate', 'Basic realm="Classroom draft"')
        return res.status(401).end('Classroom credentials are required for this draft.')
      }
      sendGit(req, res, repository, endpoint, discovery ? `service=${service}` : '')
    } catch (error) {
      next(error)
    }
  }
}
