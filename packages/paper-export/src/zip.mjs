// Zero-dependency PKZIP archive builder using Node's built-in node:zlib.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32Buffer(buf) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buf) >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date(Date.UTC(2026, 0, 1, 0, 0, 0))) {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function normalizeArchiveEntryPath(entryPath) {
  const norm = String(entryPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = norm.split('/').filter(Boolean);
  if (!parts.length || parts.some(p => p === '.' || p === '..')) {
    throw new Error(`Invalid archive entry path: ${JSON.stringify(entryPath)}`);
  }
  return parts.join('/');
}

/**
 * Build a standard PKZIP Buffer from an array of `{ path, data, mtime? }` entries.
 */
export function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  const sorted = [...entries]
    .map(entry => ({
      relPath: normalizeArchiveEntryPath(entry.path),
      raw: Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8'),
      mtime: entry.mtime instanceof Date ? entry.mtime : undefined,
    }))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));

  for (const item of sorted) {
    const nameBuf = Buffer.from(item.relPath, 'utf8');
    const crc = crc32Buffer(item.raw);
    const uncompressedSize = item.raw.length;
    // PNGs and already-compressed assets often do not shrink further; keep STORE when smaller.
    const deflated = uncompressedSize > 0 ? zlib.deflateRawSync(item.raw, { level: 6 }) : item.raw;
    const useDeflate = uncompressedSize > 0 && deflated.length < uncompressedSize;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : item.raw;
    const compressedSize = payload.length;
    const { dosTime, dosDate } = dosDateTime(item.mtime);
    const flags = 0x0800; // UTF-8 filename bit

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed (2.0)
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressedSize, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressedSize, 20);
    centralHeader.writeUInt32LE(uncompressedSize, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // number of this disk
  eocd.writeUInt16LE(0, 6); // disk where central dir starts
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function writeZipArchive(zipPath, entries) {
  const absZip = path.resolve(zipPath);
  fs.mkdirSync(path.dirname(absZip), { recursive: true });
  const buf = createZipBuffer(entries);
  fs.writeFileSync(absZip, buf);
  return { zipPath: absZip, bytes: buf.length, entryCount: entries.length };
}

export function zipDirectory(dirPath, zipPath, { filter } = {}) {
  const root = path.resolve(dirPath);
  const absZip = path.resolve(zipPath);
  const entries = [];
  function walk(current) {
    for (const ent of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, ent.name);
      if (full === absZip) continue;
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (filter && !filter(rel, ent)) continue;
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        entries.push({ path: rel, data: fs.readFileSync(full) });
      }
    }
  }
  walk(root);
  return writeZipArchive(absZip, entries);
}
