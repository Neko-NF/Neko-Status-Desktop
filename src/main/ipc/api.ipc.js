const { IPC_CHANNELS, createIpcSuccess, createIpcError } = require('../../shared/ipc-contracts');
const { captureSession, staleSession, applyDeviceIdentity } = require('../session-scope');
const packageJson = require('../../../package.json');

const CLIENT_VERSION = packageJson.version || '0.0.0';

function registerApiIpc(services) {
  const { ipcMain, os, configStore, statusService, apiService } = services;
  ipcMain.handle(IPC_CHANNELS.PAIRING_HANDSHAKE, async (_, { token, model }) => {
    try {
      const current = captureSession(configStore);
      if (!current()) throw staleSession();
      const result = await apiService.performHandshake({ token, model: model || os.hostname() });
      if (!current()) throw staleSession();
      if (result.success && result.key) {
        applyDeviceIdentity(services, result.key, result.deviceId);
        return createIpcSuccess({ key: result.key, deviceId: result.deviceId });
      }
      return createIpcError('HANDSHAKE_FAILED', result.error || '握手失败');
    } catch (err) {
      return createIpcError('HANDSHAKE_EXCEPTION', err.message);
    }
  });

  ipcMain.handle(IPC_CHANNELS.API_TEST_CONNECTION, async (_, serverUrl) => {
    try {
      const result = await apiService.testConnection(serverUrl);
      if (result.success || result.ok) {
        const latencyMs = result.latencyMs ?? result.latency;
        return createIpcSuccess({
          ok: true,
          success: true,
          latencyMs,
          latency: latencyMs,
          version: result.version,
        });
      }
      return createIpcError('TEST_CONNECTION_FAILED', result.error || '连接测试失败');
    } catch (err) {
      return createIpcError('TEST_CONNECTION_EXCEPTION', err.message);
    }
  });

  ipcMain.handle(IPC_CHANNELS.API_VALIDATE_KEY, async () => {
    const deviceKey = configStore.get('deviceKey');
    if (!deviceKey) return createIpcError('NO_DEVICE_KEY', '未配置设备密钥');
    try {
      const fingerprint = Buffer.from(
        `${os.hostname()}-${os.platform()}-${os.arch()}`
      ).toString('base64');
      const result = await apiService.validateDeviceKey(deviceKey, fingerprint);
      if (result.valid) return createIpcSuccess(result);
      return createIpcError(result.errorCode || 'VALIDATION_FAILED', result.error || '密钥校验失败');
    } catch (err) {
      return createIpcError('VALIDATION_EXCEPTION', err.message);
    }
  });

  ipcMain.handle(IPC_CHANNELS.API_PREVALIDATE_KEY, async (_, key, serverUrl) => {
    if (!key) return createIpcError('NO_KEY_PROVIDED', '密钥为空');
    try {
      const url = serverUrl || configStore.getServerUrl();
      const result = await apiService.validateDeviceKeyAt(key, url);
      if (result.valid) return createIpcSuccess(result);
      return createIpcError(result.errorCode || 'PREVALIDATION_FAILED', result.error || '密钥校验失败');
    } catch (err) {
      return createIpcError('PREVALIDATION_EXCEPTION', err.message);
    }
  });

  ipcMain.handle(IPC_CHANNELS.DEVICE_SYNC_META, async () => {
    const deviceKey = configStore.get('deviceKey');
    if (!deviceKey) return createIpcError('NO_DEVICE_KEY', '设备密钥未配置');
    if (configStore.sessionGeneration === null || !statusService.isRunning) {
      return createIpcSuccess({ skipped: true });
    }
    const serverUrl = configStore.getServerUrl();
    try {
      const res = await fetch(`${serverUrl}/api/device/meta`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceKey,
          reportEnabled: statusService.isRunning,
          captureEnabled: configStore.get('enableScreenshot') === true,
          clientVersion: CLIENT_VERSION,
          appVersion: CLIENT_VERSION,
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        console.warn(`[Meta] 元数据同步失败: HTTP ${res.status}`);
        return createIpcError('SYNC_HTTP_ERROR', `HTTP ${res.status}`);
      }
      console.log(`[Meta] 元数据已同步: reportEnabled=${statusService.isRunning}, captureEnabled=${configStore.get('enableScreenshot') === true}`);
      return createIpcSuccess({});
    } catch (err) {
      return createIpcError('SYNC_EXCEPTION', err.message);
    }
  });
}

module.exports = {
  registerApiIpc,
};
