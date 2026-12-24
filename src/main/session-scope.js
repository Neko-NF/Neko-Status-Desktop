'use strict';

// IPC can yield to a different login or destination during any await. A stamp
// never leaves the main process. Its generation also catches A -> B -> A.
function captureSession(configStore) {
  const generation = configStore.sessionGeneration;
  // ConfigStore increments this counter for credential rotations too. Avoid
  // performing multiple DPAPI decryptions per queued item on the main thread.
  if (generation !== undefined) return () => generation !== null && generation === configStore.sessionGeneration;
  const server = configStore.getServerUrl?.();
  const token = configStore.get('authToken');
  const key = configStore.get('deviceKey');
  const user = configStore.get('authUser')?.id;
  return () => generation !== null && generation === configStore.sessionGeneration
    && server === configStore.getServerUrl?.()
    && token === configStore.get('authToken')
    && key === configStore.get('deviceKey')
    && user === configStore.get('authUser')?.id;
}

function staleSession() {
  return Object.assign(new Error('登录状态或服务器已变更，请重试'), { code: 'SESSION_CHANGED' });
}

// The caller must release in finally, including failed saves and revocations.
// All cancellation is synchronous, before the first agent/network await.
function beginSessionChange({ configStore, statusService, diagnosticsService, lifecycleService }) {
  const release = configStore.beginSessionChange?.() || (() => {});
  try {
    statusService?.stop?.();
    diagnosticsService?.invalidateSession?.();
    lifecycleService?.invalidateSession?.();
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

function applyDeviceIdentity(services, deviceKey, deviceId) {
  const { configStore } = services;
  if (configStore.get('deviceKey') === deviceKey && configStore.get('deviceId') === deviceId) return;
  const release = beginSessionChange(services);
  try {
    configStore.setMany({ deviceKey, deviceId: deviceId ?? null, enableAutoServiceStart: false, enableScreenshot: false });
  }
  finally { release(); }
}

// Only affirmative receipts can remove a durable item. A returned identifier,
// when supplied by a newer server, must match the request.
function acknowledged(receipt, idField, expected) {
  if (!receipt || receipt.success === false || receipt.ok === false || receipt.accepted === false) return false;
  if (receipt[idField] != null && receipt[idField] !== expected) return false;
  return receipt.success === true || receipt.ok === true || receipt.accepted === true;
}

module.exports = { captureSession, staleSession, beginSessionChange, applyDeviceIdentity, acknowledged };
