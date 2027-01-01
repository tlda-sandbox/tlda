// The built Classroom page and a private class server on one address, as on the
// real one. `lag` is how long what the page sends over its socket takes to arrive.
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { Transform } from 'node:stream'

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json', '.wasm': 'application/wasm' }

export async function classroomSite({ dist, port }) {
  const self = { origin: '', lag: 0, close: () => { site.closeAllConnections?.(); site.close() } }
  const site = http.createServer((request, response) => {
    const { origin } = self
    const { pathname } = new URL(request.url, origin)
    const file = path.join(dist, path.normalize(['/', '/app.html'].includes(pathname) ? '/classroom.html' : pathname))
    if (!/^\/(api|docs|sync|classroom|git)\//.test(pathname) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      response.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' })
      const at = { http: origin, ws: origin.replace('http', 'ws') }
      return response.end(!file.endsWith('classroom.html') ? fs.readFileSync(file)
        : fs.readFileSync(file, 'utf8').replace(/window\.__TLDA_CONFIG__=.*?<\/script>/, `window.__TLDA_CONFIG__=${JSON.stringify({ name: 'made-up', database: at, store: at, licenseKey: '', pages: 'store', frontend: 'classroom', basePath: '/' })}</script>`))
    }
    request.pipe(http.request({ port: port(), path: request.url, method: request.method, headers: request.headers }, answer => { response.writeHead(answer.statusCode, answer.headers); answer.pipe(response) })
      // What stands in front of the real server says this while it is down.
      .on('error', () => response.headersSent ? response.destroy() : response.writeHead(502, { 'content-type': 'text/html' }).end('<h1>Bad gateway</h1>')))
  })
  const slowly = () => new Transform({ transform(chunk, _encoding, done) { setTimeout(done, self.lag, null, chunk) } })
  site.on('upgrade', (request, socket, head) => {
    const through = net.connect(port(), '127.0.0.1', () => {
      through.write(`${request.method} ${request.url} HTTP/1.1\r\n${request.rawHeaders.reduce((text, value, i) => text + value + (i % 2 ? '\r\n' : ': '), '')}\r\n`)
      through.write(head); socket.pipe(slowly()).pipe(through).pipe(socket)
    })
    for (const end of [socket, through]) end.on('error', () => { socket.destroy(); through.destroy() })
  })
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve))
  self.origin = `http://localhost:${site.address().port}`
  return self
}
