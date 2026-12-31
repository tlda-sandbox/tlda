import { gzip } from 'node:zlib'
import { promisify } from 'node:util'

const gzipAsync = promisify(gzip)

// Pages under /docs are assembled per request (a bridge is injected into the
// built HTML) and went out uncompressed: a 340 KB deck page, fetched once per
// arrangement on every rebuild. Compress an HTML body sent with `res.send`
// when the client accepts gzip. Off the event loop (zlib's thread pool), and
// level 6: 340 KB -> 93 KB in about 9 ms. Files, streams and non-HTML bodies
// are left exactly as they were.
export const gzipHtmlResponses = gzipResponses({ type: /^text\/html\b/i, minBytes: 1024 })

// The agents list, in the same way: 69 KB of JSON for 50 agents, 5 KB
// compressed. A small answer is not worth it.
export const gzipJsonResponses = gzipResponses({ type: /^application\/json\b/i, minBytes: 4096 })

function gzipResponses({ type, minBytes }) {
  return (req, res, next) => {
    const send = res.send.bind(res)
    res.send = body => {
      const matches = type.test(String(res.get('Content-Type') || ''))
      const bytes = typeof body === 'string' ? Buffer.from(body) : Buffer.isBuffer(body) ? body : null
      if (!matches || !bytes || bytes.length < minBytes || res.get('Content-Encoding')) return send(body)
      res.vary('Accept-Encoding')
      if (!req.acceptsEncodings('gzip')) return send(body)
      gzipAsync(bytes, { level: 6 }).then(compressed => {
        res.set('Content-Encoding', 'gzip')
        res.send = send
        send(compressed)
      }, error => {
        // Compression failing is no reason to fail the page.
        console.error(`[gzip] ${req.originalUrl}: sending uncompressed: ${error?.message || error}`)
        res.send = send
        send(body)
      })
      return res
    }
    next()
  }
}
