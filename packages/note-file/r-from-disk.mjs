// R in a page that was opened from a disk. Its worker reads R's packages out of
// Blobs, and Safari doesn't let a worker of such a page read one: "The I/O read
// operation failed." So there the worker keeps the bytes of each Blob it makes,
// and reads those.
import { WEBR_CDN_BASE_URL } from '../tlda-notebook/src/runtime/webr-helpers.mjs'

function keepBytes() {
  const kept = new WeakMap(), Plain = self.Blob, read = FileReaderSync.prototype.readAsArrayBuffer
  const bytesOf = part => part instanceof ArrayBuffer ? new Uint8Array(part) : ArrayBuffer.isView(part) ? new Uint8Array(part.buffer, part.byteOffset, part.byteLength) : null
  self.Blob = class extends Plain {
    constructor(parts = [], options) {
      super(parts, options)
      const bytes = parts.length === 1 && bytesOf(parts[0])
      if (bytes) kept.set(this, bytes)
    }
    slice(from = 0, to = this.size, type = '') {
      const bytes = kept.get(this)
      return bytes ? new self.Blob([bytes.subarray(from, to)], { type }) : super.slice(from, to, type)
    }
  }
  FileReaderSync.prototype.readAsArrayBuffer = function (blob) {
    const bytes = kept.get(blob)
    return bytes ? bytes.slice().buffer : read.call(this, blob)
  }
}

/** To be called before R is started. */
export function rFromDisk() {
  if (self.origin !== 'null') return
  // The one worker in a note is R's, which is made from a Blob as its script is on another site.
  const script = () => URL.createObjectURL(new Blob([`(${keepBytes})();importScripts(${JSON.stringify(`${WEBR_CDN_BASE_URL}webr-worker.js`)})`], { type: 'text/javascript' }))
  window.Worker = class extends Worker {
    constructor(address, options) { super(String(address).startsWith('blob:') ? script() : address, options) }
  }
}
