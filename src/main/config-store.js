'use strict';

const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { DEFAULTS, mergeDefaults } = require('./config-store.helpers');
const { atomicWriteJson, parseJsonFile, readResilientJson } = require('./resilient-json-store');
const { decryptSafeValue, encryptSafeValue } = require('./secure-config.helpers');
const { staleSession } = require('./session-scope');

const SENSITIVE_KEYS = new Set(['authToken', 'authRefreshToken', 'deviceKey', 'githubToken', 'personalUpdateToken']);
const INTERNAL_KEYS = new Set(['__proto__', 'constructor', 'prototype', '_secure', '_queueScopes']);
const QUEUE_NAMES = ['lifecycle', 'diagnostics'];
const validScope = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
const storageError = () => Object.assign(new Error('无法安全保存凭据，请检查系统凭据存储'), { code: 'CREDENTIAL_STORAGE_FAILED' });

class ConfigStore {
  constructor() {
    this._configPath = null;
    this._data = null;
    this._recoveryStatus = null;
    this._generation = 0;
    this._changingSession = false;
  }

  _getPath() {
    if (!this._configPath) this._configPath = path.join(app.getPath('userData'), 'neko-config.json');
    return this._configPath;
  }

  get readBlocked() {
    this._load();
    return this._recoveryStatus?.source === 'unreadable';
  }

  _requireReadable() {
    if (this.readBlocked) {
      throw Object.assign(new Error(this._recoveryStatus.message), { code: 'CONFIG_WRITE_FAILED' });
    }
  }

  get sessionGeneration() {
    return this._changingSession || this.readBlocked ? null : this._generation;
  }

  beginSessionChange() {
    this._requireReadable();
    if (this._changingSession) throw staleSession();
    this._changingSession = true;
    this._generation += 1;
    return () => { this._changingSession = false; };
  }

  // Queue markers are random, local-only, and committed atomically with any
  // credential/consent change. No account or key digest is stored in a packet.
  getQueueScope(name) {
    if (!QUEUE_NAMES.includes(name) || this._changingSession || this.readBlocked) return null;
    if (!validScope(this._data._queueScopes?.[name])) this.setMany({});
    return this._data._queueScopes[name];
  }

  _load() {
    if (this._data !== null) return;
    // Recover authorizations in memory first. Never install a revoked backup, even briefly.
    const result = readResilientJson(this._getPath(), { restore: false });
    if (result.source === 'unreadable') {
      // Activity identity initialization can run before the main startup gate.
      // Never retry using defaults or persist them over an unknown profile.
      this._data = mergeDefaults({
        serverUrlProd: '', serverUrlLocal: '', autoCheckUpdate: false, autoDownload: false,
        enableActivityAutoStart: false, enableAutoRestart: false,
      });
      this._recoveryStatus = { source: result.source, message: result.warning, isolated: [] };
      return;
    }
    this._data = mergeDefaults(result.value || {});
    if (result.warning) {
      // Parser messages can quote secrets from adjacent JSON fields.
      this._recoveryStatus = {
        source: result.source,
        message: result.source === 'backup'
          ? '主配置缺失或损坏，已从备份恢复，登录及发送授权需重新确认'
          : '配置已损坏，没有可用备份，已停止自动恢复',
        isolated: result.isolated,
      };
    }
    if (result.source === 'corrupt') return;
    if (result.source === 'backup') {
      // A stale backup must not revive a logout or a revoked permission.
      const secured = { ...this._data._secure?.values };
      for (const name of ['authToken', 'authRefreshToken', 'deviceKey']) delete secured[name];
      Object.assign(this._data, {
        _secure: { version: 1, values: secured },
        _queueScopes: {}, authToken: '', authRefreshToken: '', deviceKey: '', deviceId: null,
        authSessionState: 'needs_login', authUser: null, enableAutoServiceStart: false,
        enableScreenshot: false, enableActivityFeature: false, enableActivityPublishing: false,
        enableActivitySnapshots: false, diagnosticsImprovementEnabled: false, diagnosticsConsentPolicyVersion: 0,
      });
    }
    try {
      this._migrateSensitiveValues(result.source === 'backup');
    } catch {
      this._recoveryStatus = {
        source: 'secure-value', message: '无法迁移敏感配置，旧文件已保留，请检查凭据存储和写入权限', isolated: [],
      };
    }
  }

  _available() {
    try { return safeStorage?.isEncryptionAvailable?.() === true; }
    catch { return false; }
  }

  _secret(label) {
    const encoded = this._data._secure?.values?.[label];
    if (!encoded) return '';
    if (!this._available()) {
      this._recoveryStatus = { source: 'secure-value', message: '系统凭据存储暂不可用，已保留加密配置', isolated: [] };
      return '';
    }
    try {
      return decryptSafeValue(safeStorage, encoded);
    } catch {
      this._recoveryStatus = { source: 'secure-value', message: '敏感配置无法解密，已保留密文', isolated: [] };
      return '';
    }
  }

  isSecretLocked(label) {
    this._load();
    return Boolean(this._data._secure?.values?.[label]) && !this._secret(label);
  }

  _storeSecret(next, label, raw, allowRevocation = false) {
    const value = String(raw || '');
    if (!(allowRevocation && !value) && this.isSecretLocked(label)) throw storageError();
    if (!value) {
      delete next._secure.values[label];
      return;
    }
    if (!this._available()) throw storageError();
    try {
      next._secure.values[label] = encryptSafeValue(safeStorage, value);
    } catch {
      throw storageError();
    }
  }

  _candidate() {
    return {
      ...this._data,
      _secure: { version: 1, values: { ...this._data._secure?.values } },
      _queueScopes: { ...this._data._queueScopes },
      streamConfig: { ...this._data.streamConfig },
    };
  }

  _hasLegacySecrets(data) {
    return [...SENSITIVE_KEYS].some(key => data[key]) || data.streamConfig?.streamKey
      || data.streamConfig?.obsWsPassword || String(data.streamConfig?.obsWsPasswordEncrypted).startsWith('plain:')
      || data.localTestAccounts?.length || data.updateSources?.some?.(source => source?.token);
  }

  _migrateSensitiveValues(recovered) {
    const next = this._candidate();
    if (!this._hasLegacySecrets(next) && !recovered) return;
    const replaced = [];
    const migrate = (label, value) => {
      if (!value) return;
      if (!next._secure.values[label]) this._storeSecret(next, label, value);
      else if (!this._secret(label)) throw storageError();
      replaced.push(label);
    };
    for (const key of SENSITIVE_KEYS) {
      migrate(key, next[key]);
      next[key] = '';
    }
    migrate('streamKey', next.streamConfig.streamKey);
    next.streamConfig.streamKey = '';
    this._protectObs(next);
    if (next.localTestAccounts?.length) {
      migrate('localTestAccounts', JSON.stringify(next.localTestAccounts));
      next.localTestAccounts = [];
    }
    if (next.updateSources?.some?.(source => source?.token)) {
      migrate('updateSources', JSON.stringify(next.updateSources));
      next.updateSources = [];
    }
    // The previous migration wrote a second plaintext copy before stripping it.
    // Verify encryption first and replace only with a fully sanitized file.
    atomicWriteJson(this._getPath(), next, { backup: false });
    const written = parseJsonFile(this._getPath());
    for (const key of replaced) {
      if (written._secure?.values?.[key] !== next._secure.values[key]) throw storageError();
    }
    this._data = next;
    if (!recovered) fs.copyFileSync(this._getPath(), this._getPath() + '.bak');
  }

  _protectObs(next) {
    const cfg = next.streamConfig;
    const previous = String(cfg.obsWsPasswordEncrypted || '');
    const plaintext = cfg.obsWsPassword || (previous.startsWith('plain:')
      ? Buffer.from(previous.slice(6), 'base64').toString('utf8') : '');
    if (plaintext) {
      if (!this._available()) throw storageError();
      cfg.obsWsPasswordEncrypted = encryptSafeValue(safeStorage, plaintext);
    }
    delete cfg.obsWsPassword;
  }

  get(key) {
    this._load();
    if (INTERNAL_KEYS.has(key)) return undefined;
    if (SENSITIVE_KEYS.has(key)) return this._secret(key);
    if (key === 'streamConfig') {
      const stream = { ...this._data.streamConfig, streamKey: this._secret('streamKey') };
      delete stream.obsWsPassword;
      if (String(stream.obsWsPasswordEncrypted || '').startsWith('plain:')) stream.obsWsPasswordEncrypted = '';
      return stream;
    }
    if (key === 'localTestAccounts' || key === 'updateSources') {
      const serialized = this._secret(key);
      if (serialized) {
        try { return JSON.parse(serialized); } catch { return []; }
      }
      if (key === 'localTestAccounts') return [];
      return (this._data.updateSources || []).map(({ token, ...source }) => source);
    }
    return this._data[key] !== undefined ? this._data[key] : DEFAULTS[key];
  }

  set(key, value) {
    this.setMany({ [key]: value });
  }

  setMany(values, { revokeOnFailure = false } = {}) {
    this._requireReadable();
    const next = this._candidate();
    for (const [key, value] of Object.entries(values)) {
      if (INTERNAL_KEYS.has(key)) throw new Error('保留的配置字段');
      if (SENSITIVE_KEYS.has(key)) {
        const revoking = revokeOnFailure && ['deviceKey', 'authToken', 'authRefreshToken'].includes(key);
        this._storeSecret(next, key, value, revoking);
        next[key] = '';
      } else if (key === 'streamConfig') {
        next.streamConfig = { ...DEFAULTS.streamConfig, ...(value || {}), streamKey: '' };
        this._storeSecret(next, 'streamKey', value?.streamKey);
        this._protectObs(next);
      } else if (key === 'localTestAccounts' || key === 'updateSources') {
        if (!Array.isArray(value)) throw new Error('配置列表格式错误');
        const protect = key === 'localTestAccounts' || value.some(source => source?.token);
        this._storeSecret(next, key, protect && value.length ? JSON.stringify(value) : '');
        next[key] = protect ? [] : structuredClone(value);
      } else if (key === 'developerUiuxTuning' || key === 'developerScreenshotTuning') {
        next[key] = { ...DEFAULTS[key], ...(value || {}) };
      } else if (key === 'activityDeviceBindings') {
        next[key] = { version: 1, entries: { ...(value?.entries || {}) } };
      } else {
        next[key] = structuredClone(value);
      }
    }
    // Preserve the original file untouched if a legacy secret cannot be
    // migrated. Even an unrelated settings write would otherwise duplicate it.
    if (this._hasLegacySecrets(next)) throw storageError();
    const changed = name => next[name] !== this._data[name];
    const previousToken = Object.hasOwn(values, 'authToken') ? this.get('authToken') : undefined;
    const refreshChanged = Object.hasOwn(values, 'authRefreshToken')
      && values.authRefreshToken !== this.get('authRefreshToken');
    const identityChanged = changed('serverMode') || changed(next.serverMode === 'local' ? 'serverUrlLocal' : 'serverUrlProd')
      || changed('deviceId') || next.authUser?.id !== this._data.authUser?.id
      || (Object.hasOwn(values, 'deviceKey') && values.deviceKey !== this.get('deviceKey'))
      || (Object.hasOwn(values, 'authToken') && Boolean(values.authToken) !== Boolean(previousToken));
    if (identityChanged || !validScope(next._queueScopes.lifecycle)) next._queueScopes.lifecycle = randomUUID();
    if (identityChanged || !validScope(next._queueScopes.diagnostics) || changed('diagnosticsImprovementEnabled')
      || changed('diagnosticsConsentPolicyVersion')) next._queueScopes.diagnostics = randomUUID();
    try {
      atomicWriteJson(this._getPath(), next);
    } catch {
      // Logout is the one write that must still take effect in this process.
      // Never make unsaved additions or a different account visible.
      if (revokeOnFailure && !next.authUser && !next._secure.values.deviceKey
        && !next._secure.values.authToken && !next._secure.values.authRefreshToken) {
        this._data = next;
        this._generation += 1;
        throw Object.assign(new Error('本次运行已停发，注销未保存，请检查磁盘空间或写入权限后再次注销'), { code: 'CONFIG_WRITE_FAILED' });
      }
      throw Object.assign(new Error('无法保存配置，请检查磁盘空间和写入权限'), { code: 'CONFIG_WRITE_FAILED' });
    }
    this._data = next;
    if (identityChanged || refreshChanged || (previousToken !== undefined && previousToken !== values.authToken)) this._generation += 1;
  }

  getAll() {
    this._load();
    // The legacy device form still requires its editable field. Account tokens,
    // integration secrets and vault internals have no consumer in this view.
    const logical = mergeDefaults(this._data);
    for (const key of [...INTERNAL_KEYS, ...SENSITIVE_KEYS, 'localTestAccounts']) delete logical[key];
    logical.deviceKey = this.get('deviceKey');
    logical.updateSources = this.get('updateSources').map(({ token, ...source }) => source);
    delete logical.streamConfig.streamKey;
    delete logical.streamConfig.obsWsPassword;
    delete logical.streamConfig.obsWsPasswordEncrypted;
    return logical;
  }

  getRecoveryStatus() {
    this._load();
    return this._recoveryStatus ? { ...this._recoveryStatus } : null;
  }

  getServerUrl() {
    return this.get('serverMode') === 'local' ? this.get('serverUrlLocal') : this.get('serverUrlProd');
  }
}

const configStore = new ConfigStore();
module.exports = configStore;
module.exports.__private__ = { DEFAULTS, mergeDefaults };
