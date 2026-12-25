/**
 * status-service.js
 * 核心上报服务：定时获取系统状态并上传至服务端
 */
const {
  getActiveWindow,
  getBatteryInfo,
  getIdleTimeMs,
  captureScreen,
  getMediaInfo,
  formatDuration,
  extractAppName,
  privacyRuleMatchesProcess,
  shouldMaskIncognitoTitle,
  shouldBlurIncognitoScreenshot,
  blurScreenshotBuffer,
} = require('./system-utils');
const apiService = require('./api-service');
const configStore = require('./config-store');
const os = require('os');
const crypto = require('crypto');
const packageJson = require('../../package.json');
const { runtimeSessionId } = require('./runtime-session');
const {
  DEVICE_CREDENTIAL_ERROR_CODES,
  calculateNetworkBackoffMs,
  isNetworkFailure,
} = require('./report-recovery-policy');
const {
  DEVELOPER_SCREENSHOT_TUNING_DEFAULTS,
  normalizeDeveloperScreenshotTuning,
  developerScreenshotTuningToCaptureOptions,
} = require('../shared/screenshot-tuning');

// 设备指纹（SHA256 哈希，融合多维度硬件特征，稳定不变）
const DEVICE_FINGERPRINT = crypto.createHash('sha256')
  .update(`${os.hostname()}-${os.platform()}-${os.arch()}-${os.cpus().length}-${os.totalmem()}`)
  .digest('hex');
const CLIENT_VERSION = packageJson.version || '0.0.0';

// away 状态的空闲阈值（毫秒）
const AWAY_THRESHOLD_MS = 5 * 60 * 1000; // 5分钟

class StatusService {
  constructor() {
    this._timer = null;
    this._delayedStart = null;
    this._controller = null;
    this._generation = 0;
    this._isRunning = false;
    this._userStatus = 'online'; // 'online' | 'away'
    this._lastTickResult = null;
    this._lastScreenshotTime = 0; // 截图间隔独立控制
    this._onLog = null;    // (level: 'INFO'|'WARN'|'ERROR'|'SUCCESS', msg: string) => void
    this._onTick = null;   // (tickData: object) => void
    this._onStatusChange = null; // (isRunning: boolean) => void
    this._onKeyStatus = null; // (code: string, message: string) => void
    // 故障恢复 —— 看门狗
    this._consecutiveFailures = 0;
    this._autoRestartCount = 0;
    this._watchdogTimer = null;
    this._serviceState = 'stopped';
    this._networkFailureCount = 0;
    this._nextDelayMs = 10000;
    this._configuredIntervalMs = 10000;
    this._startedAt = Date.now();
    this._screenshotTuning = normalizeDeveloperScreenshotTuning(DEVELOPER_SCREENSHOT_TUNING_DEFAULTS);
    this._screenshotTuningLoaded = false;
  }

  get isRunning() {
    return this._isRunning;
  }

  get lastResult() {
    return this._lastTickResult;
  }

  get serviceState() { return this._serviceState; }

  /** 设置日志回调 */
  setLogCallback(fn) { this._onLog = fn; }
  /** 设置每次上报后的回调（用于更新UI） */
  setTickCallback(fn) { this._onTick = fn; }
  /** 设置服务启停时的回调 */
  setStatusChangeCallback(fn) { this._onStatusChange = fn; }
  /** 设置密钥状态变更回调 */
  setKeyStatusCallback(fn) { this._onKeyStatus = fn; }

  /** 获取故障恢复统计 */
  getRecoveryStats() {
    return {
      consecutiveFailures: this._consecutiveFailures,
      autoRestartCount: this._autoRestartCount,
      uptimeSec: this._isRunning ? Math.round((Date.now() - this._startedAt) / 1000) : 0,
      serviceState: this._serviceState,
      networkFailureCount: this._networkFailureCount,
    };
  }

  /** 重置故障恢复计数器 */
  resetRecoveryCounters() {
    this._consecutiveFailures = 0;
    this._autoRestartCount = 0;
  }

  _ensureScreenshotTuningLoaded() {
    if (this._screenshotTuningLoaded) return;
    this._screenshotTuningLoaded = true;
    try {
      this._screenshotTuning = normalizeDeveloperScreenshotTuning(configStore.get('developerScreenshotTuning') || {});
    } catch {
      this._screenshotTuning = normalizeDeveloperScreenshotTuning(DEVELOPER_SCREENSHOT_TUNING_DEFAULTS);
    }
  }

  getScreenshotTuning() {
    this._ensureScreenshotTuningLoaded();
    return { ...this._screenshotTuning };
  }

  getScreenshotCaptureOptions() {
    this._ensureScreenshotTuningLoaded();
    return developerScreenshotTuningToCaptureOptions(this._screenshotTuning);
  }

  setScreenshotTuningToken(token, value) {
    this._ensureScreenshotTuningLoaded();
    this._screenshotTuning = normalizeDeveloperScreenshotTuning({
      ...this._screenshotTuning,
      [token]: value,
    });
    configStore.set('developerScreenshotTuning', this._screenshotTuning);
    return this.getScreenshotTuning();
  }

  resetScreenshotTuning() {
    this._ensureScreenshotTuningLoaded();
    this._screenshotTuning = normalizeDeveloperScreenshotTuning(DEVELOPER_SCREENSHOT_TUNING_DEFAULTS);
    configStore.set('developerScreenshotTuning', this._screenshotTuning);
    return this.getScreenshotTuning();
  }

  _log(level, msg) {
    const time = new Date().toISOString();
    console.log(`[StatusService][${level}] ${msg}`);
    if (this._onLog) this._onLog(level, msg, time);
  }

  _setServiceState(state) {
    if (this._serviceState === state) return;
    this._serviceState = state;
    if (this._onStatusChange) this._onStatusChange(this._isRunning, state);
  }

  _scheduleNext(delayMs) {
    if (!this._isRunning) return;
    if (this._timer) clearTimeout(this._timer);
    const generation = this._generation;
    this._timer = setTimeout(async () => {
      if (generation !== this._generation) return;
      this._timer = null;
      const controller = new AbortController();
      this._controller = controller;
      try {
        await this._tick(controller.signal);
      } finally {
        if (this._controller === controller) this._controller = null;
        if (generation === this._generation) this._scheduleNext(this._nextDelayMs);
      }
    }, Math.max(0, delayMs));
  }

  _clearDelayedStart() {
    if (this._delayedStart?.timer != null) clearTimeout(this._delayedStart.timer);
    this._delayedStart = null;
  }

  cancelAutoStart() {
    if (this._delayedStart?.automatic) this._clearDelayedStart();
  }

  prepareAutoStart() {
    return this._prepareDelayedStart(true);
  }

  startAfter(delayMs) {
    this._prepareDelayedStart(false)?.(delayMs);
  }

  _prepareDelayedStart(automatic) {
    if (this._isRunning || (automatic && this._delayedStart)) return;
    const generation = this._generation;
    const session = automatic ? configStore.sessionGeneration : null;
    const authorized = () => !automatic || (Number.isSafeInteger(session)
      && session === configStore.sessionGeneration
      && configStore.get('enableAutoServiceStart') === true && !!configStore.get('deviceKey'));
    if (!authorized()) return;
    this._clearDelayedStart();
    const pending = { automatic, timer: null };
    this._delayedStart = pending;
    return delayMs => {
      // Stop, manual start or a revoked launch may precede the timer itself.
      if (this._delayedStart !== pending || pending.timer !== null) return;
      pending.timer = setTimeout(() => {
        if (this._delayedStart !== pending) return;
        this._delayedStart = null;
        if (generation === this._generation && authorized()) this.start();
      }, delayMs);
    };
  }

  invalidateReport() {
    this._controller?.abort();
    this._lastTickResult = null;
  }

  /** 启动上报服务 */
  start() {
    this._clearDelayedStart();
    if (this._isRunning || configStore.sessionGeneration === null) return;
    this._isRunning = true;
    this._startedAt = Date.now();
    this._consecutiveFailures = 0;
    this._networkFailureCount = 0;

    const intervalSeconds = Math.max(5, configStore.get('reportInterval') || 10);
    this._configuredIntervalMs = intervalSeconds * 1000;
    this._nextDelayMs = 0;
    this._log('INFO', `上报服务启动，间隔: ${intervalSeconds}s`);

    this._setServiceState('waiting_network');

    // 启动看门狗
    this._startWatchdog();

    // 无重叠递归调度：只有本次完成后才安排下一次。
    this._scheduleNext(0);
  }

  /** 停止上报服务 */
  stop(finalState = 'stopped') {
    ++this._generation;
    this.invalidateReport();
    this._clearDelayedStart();
    this._isRunning = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this._stopWatchdog();
    this._setServiceState(finalState);
    this._log('INFO', '上报服务已停止');
  }

  /** 重启服务（应用新间隔设置时使用） */
  restart() {
    this.stop();
    this.startAfter(500);
  }

  // ─── 看门狗 & 故障恢复 ───────────────────────────────────────────
  _startWatchdog() {
    this._stopWatchdog();
    const timeoutSec = configStore.get('watchdogTimeoutSec') || 60;
    this._watchdogTimer = setInterval(() => {
      if (!this._isRunning) return;
      // 看门狗仅在启用自动重启时触发恢复
      if (this._consecutiveFailures >= 3) {
        this._tryAutoRestart('看门狗检测到连续失败');
      }
    }, timeoutSec * 1000);
  }

  _stopWatchdog() {
    if (this._watchdogTimer) {
      clearInterval(this._watchdogTimer);
      this._watchdogTimer = null;
    }
  }

  _tryAutoRestart(reason) {
    if (!configStore.get('enableAutoRestart')) return;
    const maxRestarts = configStore.get('maxRestarts') || 3;
    if (this._autoRestartCount >= maxRestarts) {
      this._log('ERROR', `已达最大自动重启次数 (${maxRestarts})，停止自动恢复，请手动处理`);
      this.stop();
      return;
    }
    const intervalSec = configStore.get('restartIntervalSec') || 30;
    this._autoRestartCount++;
    this._log('WARN', `${reason}，${intervalSec}s 后自动重启 (第 ${this._autoRestartCount}/${maxRestarts} 次)`);
    this.stop();
    this.startAfter(intervalSec * 1000);
  }

  /** 核心上报逻辑 */
  async _tick(signal) {
    // Capture consent by value. Even a rules array modified in place invalidates this sample.
    const scope = () => JSON.stringify([
      configStore.sessionGeneration, configStore.getServerUrl(), configStore.get('authUser')?.id,
      ...['enableScreenshot', 'enableIncognito', 'incognitoScope', 'privacyRules',
        'blurAllScreenshots', 'syncScreenshotInterval', 'screenshotInterval'].map(key => configStore.get(key)),
    ]);
    const originalScope = scope();
    this._nextDelayMs = this._configuredIntervalMs;
    const deviceKey = configStore.get('deviceKey');
    const current = () => !signal.aborted && this._isRunning && configStore.sessionGeneration !== null
      && originalScope === scope()
      && deviceKey === configStore.get('deviceKey');
    if (!deviceKey) {
      this._setServiceState('credential_invalid');
      this._log('WARN', '设备密钥未配置，跳过上报（请在配置中填写密钥）');
      if (this._onTick) {
        this._onTick({ success: false, reason: 'no_key' });
      }
      return;
    }

    try {
      // A mismatch on the report route is a destructive takeover. Check it
      // before any collection and never issue the optional rebind on POST.
      const binding = await apiService.validateDeviceKey(deviceKey, DEVICE_FINGERPRINT, signal);
      if (!current()) return;
      if (binding?.valid === false || binding?.warning || binding?.takeoverRequired
        || (binding?.fingerprintMatch === false && binding?.boundFingerprint)) {
        throw Object.assign(new Error('设备绑定已变更，请重新配对'), {
          code: 'KEY_REVOKED', trustedJson: true, preflight: true,
        });
      }
      if (binding?.success !== true || binding?.valid !== true ||
        !(binding.fingerprintMatch === true || (binding.fingerprintMatch === false && binding.boundFingerprint === null))) {
        throw Object.assign(new Error('未能确认设备绑定'), { transient: true });
      }

      // 1. 检测用户空闲状态
      let idleMs = 0;
      try {
        idleMs = await getIdleTimeMs();
      } catch { /* 空闲检测失败不影响上报 */ }

      if (!current()) return;
      const wasAway = this._userStatus === 'away';
      if (idleMs >= AWAY_THRESHOLD_MS) {
        if (!wasAway) {
          this._userStatus = 'away';
          this._log('INFO', `用户已空闲 ${Math.round(idleMs / 60000)} 分钟，状态 → away`);
        }
      } else {
        if (wasAway) {
          this._userStatus = 'online';
          this._log('INFO', '用户恢复活动，状态 → online');
        }
      }

      // 2. 获取前台窗口信息
      const winInfo = await getActiveWindow().catch(() => ({ title: '', processName: '' }));

      if (!current()) return;
      // 3. 获取电池信息
      const battery = await getBatteryInfo().catch(() => ({ level: 100, isCharging: true, hasBattery: false }));

      if (!current()) return;
      // 4. 获取媒体信息（SMTC）
      let musicPayload = null;
      try {
        const hideMedia = shouldMaskIncognitoTitle(configStore.get('enableIncognito'), configStore.get('incognitoScope'));
        const mediaRaw = hideMedia ? null : await getMediaInfo();
        if (mediaRaw && mediaRaw.isPlaying) {
          musicPayload = {
            title: mediaRaw.title || '',
            artist: mediaRaw.artist || '',
            appName: extractAppName(mediaRaw.appName),
            isPlaying: true,
            progress: formatDuration(mediaRaw.positionMs),
            duration: formatDuration(mediaRaw.durationMs),
          };
        }
      } catch { /* 媒体检测失败不影响上报 */ }

      // 5. 隐身模式检查
      if (!current()) return;
      const isIncognito = configStore.get('enableIncognito');
      const incognitoScope = configStore.get('incognitoScope');
      const maskTitle = shouldMaskIncognitoTitle(isIncognito, incognitoScope);
      const screenshotPrivacyEnabled = shouldBlurIncognitoScreenshot(isIncognito, incognitoScope);
      const blurAll = configStore.get('blurAllScreenshots');
      const rules = configStore.get('privacyRules');
      const validRules = Array.isArray(rules) && rules.every(rule => typeof rule === 'string'
        && rule.trim() && !/[\\\/:*?"<>|\u0000-\u001f]/u.test(rule));
      const privacyRules = validRules ? rules : [];

      // 5b. 截图（若已启用，支持独立间隔）
      let screenshotBuffer = null;
      let screenshotMimeType = 'image/png';
      let screenshotExtension = 'png';
      let screenshotCompression = null;
      let screenshotBlurred = false;
      let screenshotBlurReason = '';
      let screenshotSkippedReason = '';
      const screenshotOptions = this.getScreenshotCaptureOptions();
      if (configStore.get('enableScreenshot') === true) {
        const syncInterval = configStore.get('syncScreenshotInterval');
        const ssInterval = syncInterval ? configStore.get('reportInterval') : configStore.get('screenshotInterval');
        const now = Date.now();
        const elapsed = (now - this._lastScreenshotTime) / 1000;
        if (elapsed >= (ssInterval || 60)) {
          const screenshotResult = screenshotPrivacyEnabled && !validRules ? null : await captureScreen({ ...screenshotOptions, includeMetadata: true }).catch(() => null);
          if (!current()) return;
          screenshotBuffer = screenshotResult?.buffer || null;
          if (screenshotPrivacyEnabled && !validRules) screenshotSkippedReason = 'privacy_filter_failed';
          if (screenshotBuffer && screenshotPrivacyEnabled && privacyRules.length && !blurAll) {
            const latest = await getActiveWindow().catch(() => null);
            if (!current()) return;
            if (!latest?.processName || latest.processName !== winInfo.processName || latest.title !== winInfo.title) {
              screenshotBuffer = null;
              screenshotSkippedReason = 'privacy_filter_failed';
            }
          }
          screenshotMimeType = screenshotResult?.mimeType || 'image/png';
          screenshotExtension = screenshotResult?.extension || 'png';
          screenshotCompression = screenshotResult ? {
            originalBytes: screenshotResult.originalBytes,
            compressedBytes: screenshotResult.compressedBytes,
            ratio: screenshotResult.compressionRatio,
            format: screenshotResult.format,
            quality: screenshotResult.quality,
            scale: screenshotResult.scale,
            width: screenshotResult.width,
            height: screenshotResult.height,
            uploadFormat: screenshotOptions.format,
            jpegQuality: screenshotOptions.jpegQuality,
            targetBytes: screenshotOptions.targetBytes,
            maxBytes: screenshotOptions.maxBytes,
            uploadLimitBytes: screenshotOptions.uploadLimitBytes,
            minQuality: screenshotOptions.minQuality,
            minScale: screenshotOptions.minScale,
            captureWidth: screenshotOptions.captureWidth,
            captureHeight: screenshotOptions.captureHeight,
          } : null;
          if (!screenshotBuffer) this._lastScreenshotTime = now;
          if (screenshotCompression?.originalBytes > screenshotCompression?.compressedBytes) {
            const before = (screenshotCompression.originalBytes / 1024 / 1024).toFixed(1);
            const after = (screenshotCompression.compressedBytes / 1024 / 1024).toFixed(1);
            const encoder = screenshotCompression.quality
              ? `${screenshotCompression.format} q${screenshotCompression.quality}`
              : screenshotCompression.format;
            this._log('INFO', `Screenshot optimized: ${before}MB -> ${after}MB (${encoder})`);
          }
          if (screenshotBuffer) this._lastScreenshotTime = now;

          // 全局模糊：仅在隐身模式开启时生效
          const ruleMatched = privacyRules.some(rule => privacyRuleMatchesProcess(winInfo.processName, rule));
          const unknown = !winInfo.processName && privacyRules.length > 0;
          const shouldBlurScreenshot = screenshotPrivacyEnabled && (blurAll || ruleMatched || unknown);

          if (screenshotBuffer && shouldBlurScreenshot) {
            const original = screenshotBuffer;
            screenshotBuffer = null;
            screenshotSkippedReason = 'privacy_filter_failed';
            try {
              const blurred = blurScreenshotBuffer(original, { ...screenshotOptions, includeMetadata: true });
              if (Buffer.isBuffer(blurred?.buffer) && blurred.buffer.length && !blurred.buffer.equals(original)) {
                screenshotSkippedReason = '';
                screenshotBuffer = blurred.buffer;
                screenshotMimeType = blurred.mimeType || screenshotMimeType;
                screenshotExtension = blurred.extension || screenshotExtension;
                screenshotCompression = {
                  originalBytes: blurred.originalBytes,
                  compressedBytes: blurred.compressedBytes,
                  ratio: blurred.compressionRatio,
                  format: blurred.format,
                  quality: blurred.quality,
                  scale: blurred.scale,
                  width: blurred.width,
                  height: blurred.height,
                  uploadFormat: screenshotOptions.format,
                  jpegQuality: screenshotOptions.jpegQuality,
                  targetBytes: screenshotOptions.targetBytes,
                  maxBytes: screenshotOptions.maxBytes,
                  uploadLimitBytes: screenshotOptions.uploadLimitBytes,
                  minQuality: screenshotOptions.minQuality,
                  minScale: screenshotOptions.minScale,
                  captureWidth: screenshotOptions.captureWidth,
                  captureHeight: screenshotOptions.captureHeight,
                };
                screenshotBlurred = true;
                screenshotBlurReason = blurAll ? 'global' : 'rule';
                this._log('INFO', blurAll
                  ? 'Privacy blur applied globally'
                  : 'Privacy filter applied');
              }
            } catch { /* Keep the image out of the request on any failure. */ }
            if (!screenshotBuffer) this._log('WARN', '隐私保护未完成，本次未发送画面');
          }
        }
      }

      // 6. 提取应用图标（通过 Electron app.getFileIcon）
      let iconBuffer = null;
      try {
        if (!maskTitle && winInfo.processName) {
          const { app: electronApp } = require('electron');
          // 通过 PowerShell 获取进程路径
          const { execFile: execFileSync } = require('child_process');
          const procPath = await new Promise((resolve) => {
            execFileSync('powershell', [
              '-NoProfile', '-NonInteractive', '-Command',
              `(Get-Process -Name '${winInfo.processName.replace(/\.exe$/i, '').replaceAll("'", "''")}' -ErrorAction SilentlyContinue | Select-Object -First 1).Path`
            ], { timeout: 3000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
              resolve(err ? '' : (stdout || '').trim());
            });
          });
          if (!current()) return;
          if (procPath) {
            const icon = await electronApp.getFileIcon(procPath, { size: 'normal' });
            if (icon && !icon.isEmpty()) {
              iconBuffer = icon.toPNG();
            }
          }
        }
      } catch { /* 图标提取失败不影响上报 */ }

      // 7. 体积校验（图标 ≤1MB，截图 ≤5MB）
      if (iconBuffer && iconBuffer.length > 1 * 1024 * 1024) {
        this._log('WARN', `应用图标 ${(iconBuffer.length / 1024 / 1024).toFixed(1)}MB 超过 1MB 限制，已跳过`);
        iconBuffer = null;
      }
      if (screenshotBuffer && screenshotBuffer.length > screenshotOptions.uploadLimitBytes) {
        const limitMb = (screenshotOptions.uploadLimitBytes / 1024 / 1024).toFixed(1);
        screenshotSkippedReason = 'upload_limit';
        this._log('WARN', `截图 ${(screenshotBuffer.length / 1024 / 1024).toFixed(1)}MB 超过 ${limitMb}MB 限制，已跳过`);
        screenshotBuffer = null;
      }

      // 9. 调用上报 API（按隐身保护范围隐藏窗口标题和进程名）
      const reportAppName = maskTitle ? '隐身模式' : (winInfo.title || '');
      const reportPkgName = maskTitle ? '' : (winInfo.processName || '');
      if (!current()) return;
      const result = await apiService.reportStatusV2({
        signal,
        deviceKey,
        deviceFingerprint: '',
        clientVersion: CLIENT_VERSION,
        runtimeSessionId,
        appName: reportAppName,
        packageName: reportPkgName,
        batteryLevel: battery.level,
        isCharging: battery.isCharging,
        status: this._userStatus,
        screenshotBuffer,
        screenshotMimeType,
        screenshotFilename: `screenshot.${screenshotExtension}`,
        music: maskTitle ? null : musicPayload,
        iconBuffer: maskTitle ? null : iconBuffer,
        captureEnabled: configStore.get('enableScreenshot') === true,
      });

      if (!current()) return;
      if (result?.success !== true) {
        throw Object.assign(new Error('服务器未确认本次上报'), { transient: true });
      }
      const imageResult = !screenshotBuffer ? 'none'
        : result.screenshot?.error || result.screenshot?.uploaded === false ? 'failed'
          : result.screenshot?.uploaded === true ? 'stored' : 'unknown';
      if (imageResult === 'failed') this._log('WARN', '状态已确认，截图保存失败');
      if (imageResult === 'unknown') this._log('WARN', '状态已确认，截图保存结果未知');
      this._lastTickResult = {
        success: true,
        timestamp: new Date(),
        appName: reportAppName,
        packageName: reportPkgName,
        batteryLevel: battery.level,
        isCharging: battery.isCharging,
        hasBattery: battery.hasBattery,
        deviceType: battery.deviceType,
        powerSource: battery.powerSource,
        userStatus: this._userStatus,
        music: maskTitle ? null : musicPayload,
        imageResult,
        hasScreenshot: imageResult === 'stored',
        screenshotSize: screenshotBuffer ? screenshotBuffer.length : 0,
        screenshotMimeType,
        screenshotExtension,
        screenshotCompression,
        screenshotTuning: this.getScreenshotTuning(),
        screenshotSkippedReason,
        screenshotBlurred,
        screenshotBlurReason,
        clientVersion: CLIENT_VERSION,
        serverClientVersion: result?.clientVersion || result?.appVersion || result?.data?.clientVersion || null,
      };

      const batteryStr = battery.hasBattery
        ? `电量 ${battery.level}%${battery.isCharging ? ' ⚡' : ''}`
        : '桌面模式';
      this._log('INFO', `上报成功 | ${batteryStr}`);
      if (this._onTick) {
        // The optional local preview is sent to the currently active UI once, never retained.
        const preview = screenshotBuffer && !maskTitle && !screenshotPrivacyEnabled
          ? { screenshotBase64: screenshotBuffer.toString('base64') } : {};
        this._onTick({ ...this._lastTickResult, ...preview });
        if (!current()) return;
      }

      // 上报成功 → 重置连续失败计数
      this._consecutiveFailures = 0;
      this._networkFailureCount = 0;
      this._setServiceState('running');

      // 处理密钥状态
      if (result) {
        if (result.takeover && result.takeover.occurred) {
          this._log('WARN', '设备接管发生');
          if (this._onKeyStatus) this._onKeyStatus('TAKEOVER_SUCCESS', '设备已成功接管');
        }
      }

    } catch (err) {
      if (!current()) return;
      if (err.status === 429) {
        const retryAfter = err.retryAfter || 60;
        this._log('WARN', `被服务器限流（429），${retryAfter}s 后恢复`);
        this._setServiceState('rate_limited');
        this._nextDelayMs = retryAfter * 1000;
        if (this._onTick) this._onTick({ success: false, error: err.message, serviceState: this._serviceState, retryAfter, timestamp: new Date() });
        return;
      }

      const invalid = (err.trustedJson === true && err.code === 'KEY_REVOKED' && (err.preflight || err.status === 403))
        || await this._confirmCredentialInvalid(err, deviceKey, signal);
      if (!current()) return;
      if (invalid) {
        this._log('ERROR', `设备凭据已由验证接口确认失效（${err.code}），上报服务已停止`);
        if (this._onKeyStatus) this._onKeyStatus(err.code, err.message);
        this.stop('credential_invalid');
        // Retain the original encrypted key for explicit recovery on the right device.
        configStore.set('enableAutoServiceStart', false);
        if (this._onTick) this._onTick({ success: false, error: err.message, serviceState: this._serviceState, timestamp: new Date() });
        return;
      }

      if (isNetworkFailure(err)) {
        this._networkFailureCount += 1;
        this._nextDelayMs = calculateNetworkBackoffMs(this._networkFailureCount);
        this._setServiceState('waiting_network');
        this._log('WARN', `网络暂不可用，约 ${Math.ceil(this._nextDelayMs / 1000)}s 后重试：${err.message}`);
        if (this._onTick) this._onTick({ success: false, error: err.message, network: true, serviceState: this._serviceState, timestamp: new Date() });
        return;
      }

      this._consecutiveFailures++;
      this._log('ERROR', `内部上报异常 (连续第 ${this._consecutiveFailures} 次): ${err.message}`);
      if (this._onTick) this._onTick({ success: false, error: err.message, internal: true, serviceState: this._serviceState, timestamp: new Date() });
      if (this._consecutiveFailures >= 3) {
        this._tryAutoRestart(`连续内部异常 ${this._consecutiveFailures} 次`);
      }
    }
  }

  async _confirmCredentialInvalid(error, deviceKey, signal) {
    if (!error?.trustedJson || !DEVICE_CREDENTIAL_ERROR_CODES.has(error.code)) return false;
    try {
      const verification = await apiService.validateDeviceKey(deviceKey, DEVICE_FINGERPRINT, signal);
      const confirmed = verification?.valid === false
        && ['KEY_NOT_FOUND', 'KEY_INVALID_FORMAT'].includes(verification.errorCode);
      if (!confirmed) error.transient = true;
      return confirmed;
    } catch (verificationError) {
      const confirmed = verificationError?.trustedJson === true
        && ['KEY_REVOKED', 'KEY_NOT_FOUND'].includes(verificationError.code);
      // A failed or contradictory verification must remain recoverable and
      // must not consume the watchdog's internal restart budget.
      if (!confirmed) error.transient = true;
      return confirmed;
    }
  }
}

const statusService = new StatusService();
statusService.getDeviceFingerprint = () => DEVICE_FINGERPRINT;
module.exports = statusService;
