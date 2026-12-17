'use strict';

/**
 * 部署包可执行文件拒收与只读库存共用的后缀判断。
 * 部署入口 index.js 必须逐字内联同一段实现：functions push 只上传入口，
 * 新的 shared 文件不会跟着到线上。内嵌 ZIP 只依赖这段里的 zlib（Node 内置）。
 */

const EXECUTABLE_SUFFIXES = ['.exe', '.msi', '.dmg', '.apk', '.bat', '.ps1'];
const EXECUTABLE_SUFFIX_SET = new Set(EXECUTABLE_SUFFIXES);
const EXECUTABLE_FILE_CODE = 'EXECUTABLE_FILE_REJECTED';
const NESTED_ZIP_CODE = 'NESTED_ZIP_REJECTED';
const NESTED_ZIP_LIMITS = Object.freeze({
  maxDepth: 3,
  maxEntries: 8000,
  maxArchiveBytes: 64 * 1024 * 1024,
  maxTotalBytes: 96 * 1024 * 1024
});
const zlib = require('zlib');

function normalizeExecutableBase(fileName) {
  let base = String(fileName || '').replace(/\\/g, '/').split('/').pop() || '';
  base = base.trim().replace(/\uFF0E/g, '.');
  if (base.includes('%')) {
    try {
      const decoded = decodeURIComponent(base).replace(/\uFF0E/g, '.');
      if (decoded && !decoded.includes('/') && !decoded.includes('\\')) base = decoded;
    } catch (e) {
      // 不完整的百分号编码保持原样，避免把合法文件名判丢。
    }
  }
  return base.split('\0')[0].replace(/[. ]+$/g, '');
}

function executableSuffix(fileName) {
  const base = normalizeExecutableBase(fileName);
  const dot = base.lastIndexOf('.');
  if (dot < 0) return '';
  const ext = base.slice(dot).toLowerCase();
  return EXECUTABLE_SUFFIX_SET.has(ext) ? ext : '';
}

function isNestedZipName(fileName) {
  const base = normalizeExecutableBase(fileName);
  return base.length > 4 && base.toLowerCase().endsWith('.zip');
}

function isAppleDoublePath(fileName) {
  const parts = String(fileName || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.includes('__MACOSX')) return true;
  const base = parts[parts.length - 1] || '';
  return base.startsWith('._');
}

function archiveDisplayPath(prefix, name) {
  const clean = String(name || '')
    .replace(/\\/g, '/')
    .split('\0')[0]
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>]/g, '')
    .replace(/^\/+/, '');
  const joined = prefix ? `${prefix}/${clean}` : clean;
  if (!joined) return '';
  return joined.length > 180 ? joined.slice(-180) : joined;
}

function clampNestedLimit(value, fallback, hardMax) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) return fallback;
  return Math.min(n, hardMax);
}

function resolveNestedZipLimits(opts) {
  const source = opts && typeof opts === 'object' ? opts : {};
  return {
    maxDepth: clampNestedLimit(source.maxDepth, NESTED_ZIP_LIMITS.maxDepth, NESTED_ZIP_LIMITS.maxDepth),
    maxEntries: clampNestedLimit(source.maxEntries, NESTED_ZIP_LIMITS.maxEntries, NESTED_ZIP_LIMITS.maxEntries),
    maxArchiveBytes: clampNestedLimit(source.maxArchiveBytes, NESTED_ZIP_LIMITS.maxArchiveBytes, NESTED_ZIP_LIMITS.maxArchiveBytes),
    maxTotalBytes: clampNestedLimit(source.maxTotalBytes, NESTED_ZIP_LIMITS.maxTotalBytes, NESTED_ZIP_LIMITS.maxTotalBytes)
  };
}

function nestedZipMessage(reason, fileName, limits) {
  const shown = (archiveDisplayPath('', fileName) || '内嵌压缩包').slice(-80);
  const depth = limits && limits.maxDepth ? limits.maxDepth : NESTED_ZIP_LIMITS.maxDepth;
  const entries = limits && limits.maxEntries ? limits.maxEntries : NESTED_ZIP_LIMITS.maxEntries;
  if (reason === 'encrypted') {
    return `发布失败：压缩包内的 ${shown} 已加密，无法确认里面没有可执行文件。请去掉密码后再发布。`;
  }
  if (reason === 'depth') {
    return `发布失败：压缩包内的 ${shown} 嵌套超过 ${depth} 层，已拒绝发布。`;
  }
  if (reason === 'entries') {
    return `发布失败：内嵌压缩包的条目超过 ${entries} 个，已拒绝发布。`;
  }
  if (reason === 'bytes') {
    return `发布失败：压缩包内的 ${shown} 解压后超过大小限制，已拒绝发布。`;
  }
  if (reason === 'unsupported') {
    return `发布失败：压缩包内的 ${shown} 使用了无法检查的压缩方式，已拒绝发布。`;
  }
  return `发布失败：压缩包内的 ${shown} 已损坏或不是有效的 ZIP，无法检查可执行文件。`;
}

function nestedZipRejection(reason, fileName, limits) {
  const safeReason = ['encrypted', 'corrupt', 'depth', 'entries', 'bytes', 'unsupported'].includes(reason)
    ? reason
    : 'corrupt';
  return {
    code: NESTED_ZIP_CODE,
    reason: safeReason,
    fileName: archiveDisplayPath('', fileName),
    inArchive: true,
    message: nestedZipMessage(safeReason, fileName, limits)
  };
}

function ignoredAppleDouble(name, result) {
  return !!(result && result.code === NESTED_ZIP_CODE && result.reason === 'corrupt' && isAppleDoublePath(name));
}

function findExecutableFile(fileName) {
  const suffix = executableSuffix(fileName);
  if (!suffix) return null;
  return {
    fileName: String(fileName || '').slice(0, 180),
    suffix,
    inArchive: false
  };
}

function readU64(buffer, offset) {
  const lo = buffer.readUInt32LE(offset);
  const hi = buffer.readUInt32LE(offset + 4);
  if (hi > 0x1fffff) return Number.POSITIVE_INFINITY;
  return hi * 0x100000000 + lo;
}

function zip64Extra(extra, needUncomp, needComp, needOffset) {
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const id = extra.readUInt16LE(pos);
    const len = extra.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + len > extra.length) return null;
    if (id === 0x0001) {
      let cursor = pos;
      const out = {};
      if (needUncomp) {
        if (cursor + 8 > pos + len) return null;
        out.uncomp = readU64(extra, cursor);
        cursor += 8;
      }
      if (needComp) {
        if (cursor + 8 > pos + len) return null;
        out.comp = readU64(extra, cursor);
        cursor += 8;
      }
      if (needOffset) {
        if (cursor + 8 > pos + len) return null;
        out.offset = readU64(extra, cursor);
      }
      return out;
    }
    pos += len;
  }
  return null;
}

function findEocd(buffer) {
  if (buffer.length < 22) return -1;
  const start = buffer.length - 22;
  const stop = Math.max(0, buffer.length - (22 + 0xffff));
  for (let i = start; i >= stop; i -= 1) {
    if (buffer.readUInt32LE(i) !== 0x06054b50) continue;
    const commentLen = buffer.readUInt16LE(i + 20);
    if (i + 22 + commentLen === buffer.length) return i;
  }
  for (let i = start; i >= stop; i -= 1) {
    if (buffer.readUInt32LE(i) !== 0x06054b50) continue;
    const commentLen = buffer.readUInt16LE(i + 20);
    if (i + 22 + commentLen <= buffer.length) return i;
  }
  return -1;
}

function readZip64Central(buffer, eocd) {
  if (eocd < 20 || buffer.readUInt32LE(eocd - 20) !== 0x07064b50) return null;
  const offset = readU64(buffer, eocd - 12);
  if (!Number.isFinite(offset) || offset < 0 || offset + 56 > buffer.length) return null;
  if (buffer.readUInt32LE(offset) !== 0x06064b50) return null;
  return {
    cdSize: readU64(buffer, offset + 40),
    cdOffset: readU64(buffer, offset + 48)
  };
}

function listZipRecords(buffer, maxRecords) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    const error = new Error('corrupt');
    error.nestedReason = 'corrupt';
    throw error;
  }
  const eocd = findEocd(buffer);
  if (eocd < 0) {
    const error = new Error('corrupt');
    error.nestedReason = 'corrupt';
    throw error;
  }
  let cdSize = buffer.readUInt32LE(eocd + 12);
  let cdOffset = buffer.readUInt32LE(eocd + 16);
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const zip64 = readZip64Central(buffer, eocd);
    if (!zip64 || !Number.isFinite(zip64.cdSize) || !Number.isFinite(zip64.cdOffset)) {
      const error = new Error('corrupt');
      error.nestedReason = 'corrupt';
      throw error;
    }
    cdSize = zip64.cdSize;
    cdOffset = zip64.cdOffset;
  }
  if (cdOffset < 0 || cdSize < 0 || cdOffset > buffer.length || cdSize > buffer.length - cdOffset) {
    const error = new Error('corrupt');
    error.nestedReason = 'corrupt';
    throw error;
  }
  const records = [];
  let pos = cdOffset;
  const end = cdOffset + cdSize;
  while (pos + 46 <= end && records.length < maxRecords) {
    if (buffer.readUInt32LE(pos) !== 0x02014b50) {
      const error = new Error('corrupt');
      error.nestedReason = 'corrupt';
      throw error;
    }
    const flags = buffer.readUInt16LE(pos + 8);
    const method = buffer.readUInt16LE(pos + 10);
    let compSize = buffer.readUInt32LE(pos + 20);
    let uncompSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    let localOffset = buffer.readUInt32LE(pos + 42);
    const nameStart = pos + 46;
    if (nameStart + nameLen + extraLen + commentLen > end) {
      const error = new Error('corrupt');
      error.nestedReason = 'corrupt';
      throw error;
    }
    if (uncompSize === 0xffffffff || compSize === 0xffffffff || localOffset === 0xffffffff) {
      const extra = buffer.subarray(nameStart + nameLen, nameStart + nameLen + extraLen);
      const zip64 = zip64Extra(
        extra,
        uncompSize === 0xffffffff,
        compSize === 0xffffffff,
        localOffset === 0xffffffff
      );
      if (!zip64) {
        const error = new Error('corrupt');
        error.nestedReason = 'corrupt';
        throw error;
      }
      if (uncompSize === 0xffffffff) uncompSize = zip64.uncomp;
      if (compSize === 0xffffffff) compSize = zip64.comp;
      if (localOffset === 0xffffffff) localOffset = zip64.offset;
    }
    const nameBuf = buffer.subarray(nameStart, nameStart + nameLen);
    const tail = nameBuf.subarray(Math.max(0, nameBuf.length - 512));
    const name = (flags & 0x800) ? tail.toString('utf8') : tail.toString('latin1');
    records.push({
      name,
      method,
      compSize,
      uncompSize,
      localOffset,
      encrypted: (flags & 0x0001) === 0x0001,
      directory: name.endsWith('/') || name.endsWith('\\')
    });
    pos = nameStart + nameLen + extraLen + commentLen;
  }
  const truncated = records.length >= maxRecords
    && pos + 46 <= end
    && buffer.readUInt32LE(pos) === 0x02014b50;
  return { records, truncated };
}

function inflateZipRecord(buffer, record, outputCap) {
  if (!(outputCap > 0)) return { reason: 'bytes' };
  if (record.encrypted) return { reason: 'encrypted' };
  if (record.method !== 0 && record.method !== 8) return { reason: 'unsupported' };
  if (!Number.isFinite(record.compSize) || record.compSize < 0 || record.compSize > buffer.length) {
    return { reason: 'corrupt' };
  }
  if (!Number.isFinite(record.uncompSize) || record.uncompSize < 0) return { reason: 'bytes' };
  if (record.uncompSize > outputCap) return { reason: 'bytes' };
  if (!Number.isFinite(record.localOffset) || record.localOffset < 0 || record.localOffset + 30 > buffer.length) {
    return { reason: 'corrupt' };
  }
  if (buffer.readUInt32LE(record.localOffset) !== 0x04034b50) return { reason: 'corrupt' };
  const nameLen = buffer.readUInt16LE(record.localOffset + 26);
  const extraLen = buffer.readUInt16LE(record.localOffset + 28);
  const dataStart = record.localOffset + 30 + nameLen + extraLen;
  if (dataStart < 0 || dataStart > buffer.length || dataStart + record.compSize > buffer.length) {
    return { reason: 'corrupt' };
  }
  const compressed = buffer.subarray(dataStart, dataStart + record.compSize);
  if (record.method === 0) {
    if (compressed.length > outputCap) return { reason: 'bytes' };
    return { data: Buffer.from(compressed) };
  }
  const maxOut = record.uncompSize > 0 ? Math.min(outputCap, record.uncompSize) : outputCap;
  try {
    const data = zlib.inflateRawSync(compressed, { maxOutputLength: maxOut });
    if (data.length > outputCap) return { reason: 'bytes' };
    return { data };
  } catch (error) {
    if (error && error.code === 'ERR_BUFFER_TOO_LARGE') return { reason: 'bytes' };
    return { reason: 'corrupt' };
  }
}

function entryDeclaredSize(entry) {
  const size = entry && entry.header ? Number(entry.header.size) : NaN;
  if (!Number.isFinite(size) || size < 0) return null;
  return size;
}

function entryMethod(entry) {
  if (!entry || !entry.header || entry.header.method == null || entry.header.method === '') return null;
  const method = Number(entry.header.method);
  return Number.isFinite(method) ? method : null;
}

function entryEncrypted(entry) {
  if (!entry || !entry.header) return false;
  if (entry.header.encrypted) return true;
  const flags = Number(entry.header.flags);
  return Number.isFinite(flags) && (flags & 0x0001) === 0x0001;
}

function readOuterZipEntry(entry, outputCap) {
  if (!(outputCap > 0)) return { reason: 'bytes' };
  const declared = entryDeclaredSize(entry);
  if (declared != null && declared > outputCap) return { reason: 'bytes' };
  if (entryEncrypted(entry)) return { reason: 'encrypted' };
  const method = entryMethod(entry);
  if (method != null && method !== 0 && method !== 8) return { reason: 'unsupported' };
  let compressed = null;
  try {
    if (typeof entry.getCompressedData === 'function') compressed = entry.getCompressedData();
    else if ((method === 0 || method == null) && typeof entry.getData === 'function') compressed = entry.getData();
    else return { reason: 'corrupt' };
  } catch (error) {
    return { reason: 'corrupt' };
  }
  if (!Buffer.isBuffer(compressed)) {
    try {
      compressed = Buffer.from(compressed || []);
    } catch (error) {
      return { reason: 'corrupt' };
    }
  }
  if (method === 8) {
    const maxOut = declared > 0 ? Math.min(outputCap, declared) : outputCap;
    try {
      const data = zlib.inflateRawSync(compressed, { maxOutputLength: maxOut });
      if (data.length > outputCap) return { reason: 'bytes' };
      return { data };
    } catch (error) {
      if (error && error.code === 'ERR_BUFFER_TOO_LARGE') return { reason: 'bytes' };
      return { reason: 'corrupt' };
    }
  }
  if (compressed.length > outputCap) return { reason: 'bytes' };
  return { data: compressed };
}

function outputCapFor(limits, budget) {
  const remaining = limits.maxTotalBytes - budget.bytesRead;
  if (!Number.isFinite(remaining) || remaining <= 0) return 0;
  return Math.min(limits.maxArchiveBytes, remaining);
}

function scanZipBuffer(buffer, ctx, prefix) {
  const room = ctx.limits.maxEntries - ctx.budget.entriesSeen;
  if (room <= 0) return nestedZipRejection('entries', prefix, ctx.limits);
  let listed;
  try {
    listed = listZipRecords(buffer, room);
  } catch (error) {
    return nestedZipRejection((error && error.nestedReason) || 'corrupt', prefix, ctx.limits);
  }
  for (const record of listed.records) {
    ctx.budget.entriesSeen += 1;
    if (record.directory) continue;
    const suffix = executableSuffix(record.name);
    if (suffix) {
      return {
        fileName: archiveDisplayPath(prefix, record.name),
        suffix,
        inArchive: true
      };
    }
    if (!isNestedZipName(record.name)) continue;
    const childPath = archiveDisplayPath(prefix, record.name);
    if (ctx.depth + 1 > ctx.limits.maxDepth) return nestedZipRejection('depth', childPath, ctx.limits);
    const loaded = inflateZipRecord(buffer, record, outputCapFor(ctx.limits, ctx.budget));
    if (loaded.reason) {
      const rejection = nestedZipRejection(loaded.reason, childPath, ctx.limits);
      if (ignoredAppleDouble(record.name, rejection)) continue;
      return rejection;
    }
    ctx.budget.bytesRead += loaded.data.length;
    const inner = scanZipBuffer(loaded.data, { limits: ctx.limits, budget: ctx.budget, depth: ctx.depth + 1 }, childPath);
    if (ignoredAppleDouble(record.name, inner)) continue;
    if (inner) return inner;
  }
  if (listed.truncated) return nestedZipRejection('entries', prefix, ctx.limits);
  return null;
}

function walkZipEntries(entries, ctx) {
  for (const entry of entries) {
    if (!entry || entry.isDirectory) continue;
    const name = String(entry.entryName || entry.name || '').replace(/\\/g, '/');
    if (!name || name.endsWith('/')) continue;
    const suffix = executableSuffix(name);
    if (suffix) {
      return {
        fileName: name.slice(0, 180),
        suffix,
        inArchive: true
      };
    }
    if (!isNestedZipName(name)) continue;
    const childPath = archiveDisplayPath('', name);
    if (ctx.depth + 1 > ctx.limits.maxDepth) return nestedZipRejection('depth', childPath, ctx.limits);
    const loaded = readOuterZipEntry(entry, outputCapFor(ctx.limits, ctx.budget));
    if (loaded.reason) {
      const rejection = nestedZipRejection(loaded.reason, childPath, ctx.limits);
      if (ignoredAppleDouble(name, rejection)) continue;
      return rejection;
    }
    ctx.budget.bytesRead += loaded.data.length;
    const inner = scanZipBuffer(loaded.data, { limits: ctx.limits, budget: ctx.budget, depth: ctx.depth + 1 }, childPath);
    if (ignoredAppleDouble(name, inner)) continue;
    if (inner) return inner;
  }
  return null;
}

function findExecutableZipEntry(entries, opts) {
  const limits = resolveNestedZipLimits(opts);
  const budget = { bytesRead: 0, entriesSeen: 0 };
  try {
    return walkZipEntries(Array.isArray(entries) ? entries : [], { limits, budget, depth: 0 });
  } catch (error) {
    return nestedZipRejection((error && error.nestedReason) || 'corrupt', '', limits);
  }
}

function executableArchiveReject(hit) {
  if (!hit) return null;
  if (hit.code === NESTED_ZIP_CODE) {
    return {
      success: false,
      code: NESTED_ZIP_CODE,
      reason: hit.reason || 'corrupt',
      message: String(hit.message || ''),
      fileName: String(hit.fileName || '').slice(0, 180)
    };
  }
  return {
    success: false,
    code: EXECUTABLE_FILE_CODE,
    message: executableRejectMessage(hit),
    fileName: String(hit.fileName || '').slice(0, 180)
  };
}

function executableRejectMessage(hit) {
  const suffix = (hit && hit.suffix) || '';
  const raw = String((hit && hit.fileName) || '')
    .replace(/\\/g, '/')
    .split('\0')[0]
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>]/g, '')
    .trim();
  const shown = (raw || '文件').slice(-80);
  const target = hit && hit.inArchive ? `压缩包内的 ${shown}` : shown;
  return `发布失败：${target} 是可执行文件（${suffix}），Demox 不托管。请把安装包放到 GitHub Releases，在站点里只放外部下载链接。`;
}

function siteIdentityFromObjectKey(key) {
  const parts = String(key || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length < 4 || parts[0] !== 'sites') return null;
  if (!parts[1] || !parts[2] || parts[1].includes('..') || parts[2].includes('..')) return null;
  return {
    userId: parts[1],
    websiteId: parts[2],
    prefix: `sites/${parts[1]}/${parts[2]}/`
  };
}

function orderedSuffixCounts(counts) {
  const ordered = {};
  for (const suffix of EXECUTABLE_SUFFIXES) {
    if (counts[suffix]) ordered[suffix] = counts[suffix];
  }
  return ordered;
}

function summarizeExecutableKeys(keys) {
  const sites = new Map();
  const suffixCounts = {};
  let objectCount = 0;
  let ignoredNonSite = 0;
  for (const key of keys || []) {
    const suffix = executableSuffix(key);
    if (!suffix) continue;
    const site = siteIdentityFromObjectKey(key);
    if (!site) {
      ignoredNonSite += 1;
      continue;
    }
    objectCount += 1;
    suffixCounts[suffix] = (suffixCounts[suffix] || 0) + 1;
    const id = `${site.userId}/${site.websiteId}`;
    let row = sites.get(id);
    if (!row) {
      row = {
        websiteId: site.websiteId,
        userId: site.userId,
        prefix: site.prefix,
        objectCount: 0,
        suffixCounts: {},
        sampleKeys: []
      };
      sites.set(id, row);
    }
    row.objectCount += 1;
    row.suffixCounts[suffix] = (row.suffixCounts[suffix] || 0) + 1;
    if (row.sampleKeys.length < 5) row.sampleKeys.push(String(key));
  }
  const siteRows = [...sites.values()]
    .map((row) => ({ ...row, suffixCounts: orderedSuffixCounts(row.suffixCounts) }))
    .sort((a, b) => a.prefix.localeCompare(b.prefix));
  return {
    mutate: false,
    suffixes: EXECUTABLE_SUFFIXES.slice(),
    siteCount: siteRows.length,
    objectCount,
    suffixCounts: orderedSuffixCounts(suffixCounts),
    sites: siteRows,
    ignoredNonSite
  };
}

module.exports = {
  EXECUTABLE_SUFFIXES,
  EXECUTABLE_FILE_CODE,
  NESTED_ZIP_CODE,
  NESTED_ZIP_LIMITS,
  executableSuffix,
  findExecutableFile,
  findExecutableZipEntry,
  executableArchiveReject,
  executableRejectMessage,
  siteIdentityFromObjectKey,
  summarizeExecutableKeys
};
