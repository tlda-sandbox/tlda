// A private class server behind something that can be slow or find it down, as the
// real one is. It adds no page of its own. `lag` is how long what the page sends over
// its socket takes to arrive.
import http from 'node:http'
import net from 'node:net'
import { Transform } from 'node:stream'

export async function classroomSite({ port }) {
  const self = { origin: '', lag: 0, close: () => { site.closeAllConnections?.(); site.close() } }
  const site = http.createServer((request, response) => {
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
