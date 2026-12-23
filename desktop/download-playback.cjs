const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createHash } = require('node:crypto');
const { directoryUnchanged, fileIdentity, statFile, validDestination } = require('./download-journal.cjs');

function mediaRange(value, size) {
  if (!value) return [0, size - 1];
  const match = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? [start, end] : null;
}

// Hold the same verified descriptor for all seeks. An untrusted renderer
// can supply neither a path nor a range outside this completed download.
async function openVerifiedMedia(record, destination) {
  if (record?.phase !== 'COMPLETED' || !validDestination(destination) ||
      path.extname(destination).toLowerCase() !== path.extname(record.destination).toLowerCase() ||
      !(await directoryUnchanged(destination))) throw new Error('文件位置已变化，请重新定位');
  const stat = await statFile(destination);
  if (!stat?.isFile()) throw new Error('未找到文件，请接回磁盘或重新定位');
  const file = await fs.open(destination, 'r');
  try {
    const before = await file.stat({ bigint: true });
    if (!fileIdentity(stat) || fileIdentity(before) !== fileIdentity(stat) || before.size !== BigInt(record.size)) {
      throw new Error('文件已变化，请定位原文件');
    }
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (let offset = 0; offset < record.size;) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, record.size - offset), offset);
      if (!bytesRead) throw new Error('文件不完整，请重新下载');
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (hash.digest('hex') !== record.sha256) throw new Error('文件内容不匹配，请定位原文件');
    return { file, size: record.size, modified: before.mtimeNs, id: randomUUID(),
      type: path.extname(destination).toLowerCase() === '.mp4' ? 'video/mp4' : 'video/mp2t' };
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function serveMedia(media, request, signal) {
  const headers = new Headers({
    'Content-Security-Policy': "sandbox; default-src 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
    'Content-Type': media.type, 'Accept-Ranges': 'bytes',
  });
  const value = request.headers.get('range');
  const range = mediaRange(value, media.size);
  if (!range) {
    headers.set('Content-Range', 'bytes */' + media.size);
    return new Response(null, { status: 416, headers });
  }
  const [start, end] = range;
  headers.set('Content-Length', String(end - start + 1));
  if (value) headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + media.size);
  let position = start;
  const stream = new ReadableStream({
    async pull(controller) {
      signal.throwIfAborted();
      const stat = await media.file.stat({ bigint: true });
      if (stat.size !== BigInt(media.size) || stat.mtimeNs !== media.modified) throw new Error('文件已变化');
      const bytes = new Uint8Array(Math.min(128 * 1024, end + 1 - position));
      const { bytesRead } = await media.file.read(bytes, 0, bytes.length, position);
      if (!bytesRead) throw new Error('文件不完整');
      position += bytesRead;
      controller.enqueue(bytes.subarray(0, bytesRead));
      if (position > end) controller.close();
    },
  });
  return new Response(stream, { status: value ? 206 : 200, headers });
}

module.exports = { mediaRange, openVerifiedMedia, serveMedia };
