import { inflateRawSync } from 'node:zlib';

/**
 * Minimal ZIP reader for WhatsApp "Export chat" archives (the .txt plus the photos and voice notes
 * when exported "with media"). Stored and deflated entries only, no encryption, no ZIP64.
 * Bounded: entry count, per-file and total uncompressed size (a zip bomb stops at the limit).
 */
export interface ZipEntry {
  name: string;
  bytes: Buffer;
}

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

export function isZip(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

export function readZip(
  input: Uint8Array,
  limits: { maxEntries?: number; maxFileBytes?: number; maxTotalBytes?: number; accept?: (name: string) => boolean } = {},
): ZipEntry[] {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const maxEntries = limits.maxEntries ?? 2000;
  const maxFile = limits.maxFileBytes ?? 16 * 1024 * 1024;
  const maxTotal = limits.maxTotalBytes ?? 64 * 1024 * 1024;
  // End of central directory: last 22 bytes + up to 64 KB comment.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65_535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('The .zip file is damaged or not a zip.');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count > maxEntries) throw new ZipError(`The .zip has more than ${maxEntries} files.`);
  const out: ZipEntry[] = [];
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new ZipError('The .zip file is damaged.');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/') || name.startsWith('__MACOSX/')) continue;
    if (limits.accept && !limits.accept(name)) continue;
    if (flags & 0x1) throw new ZipError('The .zip is password protected.');
    if (usize > maxFile) continue; // too big to keep: skipped, the chat text still imports
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new ZipError('The .zip file is damaged.');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + csize);
    if (data.length !== csize) throw new ZipError('The .zip file is damaged.');
    let bytes: Buffer;
    if (method === 0) bytes = Buffer.from(data);
    else if (method === 8) {
      try {
        bytes = inflateRawSync(data, { maxOutputLength: maxFile });
      } catch {
        continue; // unreadable or larger than it claims: skip this file
      }
    } else continue;
    total += bytes.length;
    if (total > maxTotal) throw new ZipError('The files in the .zip are too large together. Export the chat without media.');
    out.push({ name: name.replace(/^.*[\\/]/, ''), bytes });
  }
  return out;
}
