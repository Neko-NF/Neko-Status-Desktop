const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { TextDecoder } = require('node:util');

function parseJsonBytes(bytes) {
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SyntaxError('config root must be a JSON object');
  }
  return value;
}

function parseJsonFile(filePath) {
  return parseJsonBytes(fs.readFileSync(filePath));
}

// existsSync also returns false for some permission errors. Only ENOENT
// establishes absence, and only malformed content permits quarantine.
function readCandidate(filePath) {
  let bytes;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (error) {
    return { state: error?.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  try {
    return { state: 'valid', value: parseJsonBytes(bytes) };
  } catch (error) {
    if (error instanceof SyntaxError || error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') {
      return { state: 'corrupt' };
    }
    return { state: 'unreadable' };
  }
}

function unreadable() {
  return {
    value: null, source: 'unreadable', isolated: [],
    warning: '设置暂时无法读取，原文件已保留。请检查权限或稍后重开。',
  };
}

function atomicWriteJson(filePath, value, { backup = true } = {}) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const temporaryPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const serialized = `${JSON.stringify(value, null, 2)}\n`;

  try {
    fs.writeFileSync(temporaryPath, serialized, { encoding: 'utf8', flag: 'wx' });
    const verified = parseJsonFile(temporaryPath);
    if (JSON.stringify(verified) !== JSON.stringify(value)) {
      throw new Error('temporary config verification failed');
    }
    if (backup) {
      const previous = readCandidate(filePath);
      if (previous.state === 'unreadable') throw new Error('cannot read previous configuration');
      // A corrupt primary must never replace a known-good backup.
      if (previous.state === 'valid') fs.copyFileSync(filePath, `${filePath}.bak`);
    }
    fs.renameSync(temporaryPath, filePath);
    return true;
  } finally {
    if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
  }
}

function readResilientJson(filePath, { restore = true } = {}) {
  const backupPath = `${filePath}.bak`;
  const primary = readCandidate(filePath);
  if (primary.state === 'valid') {
    return { value: primary.value, source: 'primary', warning: null, isolated: [] };
  }
  if (primary.state === 'unreadable') return unreadable();

  const backup = readCandidate(backupPath);
  if (backup.state === 'unreadable') return unreadable();
  if (backup.state === 'valid') {
    if (restore) {
      try { atomicWriteJson(filePath, backup.value, { backup: false }); }
      catch { return unreadable(); }
    }
    return { value: backup.value, source: 'backup', warning: '主配置缺失或损坏，已从备份恢复', isolated: [] };
  }
  if (primary.state === 'missing' && backup.state === 'missing') {
    return { value: null, source: 'missing', warning: null, isolated: [] };
  }

  const suffix = `${Date.now()}-${process.pid}`;
  const isolated = [];
  for (const [file, candidate] of [[filePath, primary], [backupPath, backup]]) {
    if (candidate.state !== 'corrupt') continue;
    const target = `${file}.corrupt-${suffix}`;
    try {
      fs.renameSync(file, target);
      isolated.push(target);
    } catch {
      return unreadable();
    }
  }
  return { value: null, source: 'corrupt', warning: '配置已损坏，没有可用备份', isolated };
}

module.exports = {
  atomicWriteJson,
  parseJsonFile,
  readResilientJson,
};
