const { IPC_CHANNELS, createIpcSuccess, createIpcError } = require('../../shared/ipc-contracts');
const { validateConfigKeyPayload, validateConfigValuesPayload } = require('../../shared/schemas');
const { normalizeUiAppearanceProfile } = require('../config-store.helpers');
const { beginSessionChange } = require('../session-scope');

const ACTIVITY_RUNTIME_KEYS = new Set(['enableNotification', 'doNotDisturb']);
const PRIVACY_KEYS = new Set([
  'enableScreenshot', 'screenshotMode', 'screenshotInterval', 'syncScreenshotInterval',
  'enableIncognito', 'incognitoScope', 'blurAllScreenshots', 'privacyRules', 'developerScreenshotTuning',
]);
const PRIVATE_KEYS = new Set([
  'constructor', 'prototype', 'authToken', 'authRefreshToken', 'githubToken', 'personalUpdateToken', 'localTestAccounts',
]);
const MANAGED_KEYS = new Set([
  'authUser', 'authSessionState', 'authClientInstanceId', 'authAccessTokenExpiresAt', 'authRefreshTokenExpiresAt',
  'diagnosticsConsentPolicyVersion', 'activityBoundUserId', 'activityDeviceId', 'activityDeviceBindings',
]);
const isPrivate = key => key.startsWith('_') || PRIVATE_KEYS.has(key);

function registerConfigIpc(services) {
  const { ipcMain, configStore, activityAgent, diagnosticsService, statusService } = services;
  ipcMain.handle(IPC_CHANNELS.CONFIG_GET, (_, key) => {
    const validation = validateConfigKeyPayload(key);
    if (!validation.ok || isPrivate(key)) return createIpcError('INVALID_CONFIG_KEY', validation.reason || '保留的配置字段');
    if (key === 'streamConfig' || key === 'updateSources') return createIpcSuccess(configStore.getAll()[key]);
    return createIpcSuccess(configStore.get(key));
  });

  async function save(values, failureCode) {
    const keys = Object.keys(values);
    if (keys.some(key => !validateConfigKeyPayload(key).ok || isPrivate(key) || MANAGED_KEYS.has(key))) {
      return createIpcError('INVALID_CONFIG_KEY', '保留的配置字段');
    }
    if (Object.hasOwn(values, 'uiAppearanceProfile')) {
      if (!['classic', 'quiet'].includes(values.uiAppearanceProfile)) {
        return createIpcError('INVALID_APPEARANCE_PROFILE', 'uiAppearanceProfile must be classic or quiet');
      }
      const enabled = Object.hasOwn(values, 'enableExperimentalFeatures')
        ? values.enableExperimentalFeatures === true : configStore.get('enableExperimentalFeatures') === true;
      if (values.uiAppearanceProfile === 'quiet' && !enabled) {
        return createIpcError('EXPERIMENTAL_FEATURE_REQUIRED', 'quiet appearance requires experimental features');
      }
      values.uiAppearanceProfile = normalizeUiAppearanceProfile(values.uiAppearanceProfile);
    }

    const changed = key => Object.hasOwn(values, key) && configStore.get(key) !== values[key];
    const mode = values.serverMode ?? configStore.get('serverMode');
    const serverChanged = changed('serverMode') || changed(mode === 'local' ? 'serverUrlLocal' : 'serverUrlProd');
    const deviceChanged = changed('deviceKey') || changed('deviceId');
    const privacyChanged = keys.some(key => PRIVACY_KEYS.has(key) && changed(key));
    const disableActivity = values.enableExperimentalFeatures === false || values.enableExperimentalActivityEntry === false;
    let release;

    try {
      if (serverChanged || deviceChanged) {
        release = beginSessionChange(services);
        values.enableAutoServiceStart = false;
        values.enableScreenshot = false;
        if (!Object.hasOwn(values, 'deviceId')) values.deviceId = null;
      } else if (privacyChanged) {
        statusService?.invalidateReport?.();
      }
      if (serverChanged) {
        // The legacy dialog always echoes its old, pre-filled key even when
        // only the URL changed. Never copy that credential to a new server.
        if (!changed('deviceKey')) values.deviceKey = '';
        Object.assign(values, {
          deviceId: null, authToken: '', authRefreshToken: '', authUser: null,
          authAccessTokenExpiresAt: '', authRefreshTokenExpiresAt: '', authSessionState: 'needs_login',
          authClientInstanceId: '', activityBoundUserId: null, activityDeviceId: null, activityDeviceName: '',
          diagnosticsImprovementEnabled: false, readAnnouncementIds: [],
        });
      }
      if (serverChanged || (disableActivity && configStore.get('enableActivityFeature') === true)) {
        await activityAgent?.revoke(serverChanged ? 'server_change' : 'disable');
      }
      if (values.enableExperimentalFeatures === false) {
        Object.assign(values, {
          enableExperimentalFeatures: false,
          enableExperimentalActivityEntry: false,
          enableExperimentalStreamEntry: false,
          enableExperimentalUiLabEntry: false,
          enableExperimentalCurveLoaders: false,
          uiAppearanceProfile: 'classic',
        });
      }
      if (serverChanged || disableActivity) {
        Object.assign(values, {
          enableActivityFeature: false, enableActivityPublishing: false,
          enableActivitySnapshots: false, enableActivityBackground: false,
        });
      }
      if (Array.isArray(values.updateSources)) {
        // Secrets are omitted from getAll. Preserve an existing token only when
        // the same source, repository and host are saved with other UI edits.
        const previous = configStore.get('updateSources') || [];
        values.updateSources = values.updateSources.map(source => {
          const old = previous.find(item => ['id', 'type', 'owner', 'repo', 'baseUrl', 'repoUrl']
            .every(key => item[key] === source[key]));
          return old?.token && !source.token ? { ...source, token: old.token } : source;
        });
      }
      if (Object.hasOwn(values, 'diagnosticsImprovementEnabled') && diagnosticsService) {
        diagnosticsService.onConsentChanged(values.diagnosticsImprovementEnabled === true, values);
      } else {
        configStore.setMany(values);
      }
      if (activityAgent?.isEnabled?.() && keys.some(key => ACTIVITY_RUNTIME_KEYS.has(key))) {
        await activityAgent.syncProfile();
      }
      return createIpcSuccess(true);
    } catch (error) {
      // A privacy change that could not be persisted must not continue sending
      // using the old, more permissive settings.
      if (privacyChanged) statusService?.stop?.();
      return createIpcError(failureCode, error.message);
    } finally {
      release?.();
    }
  }

  ipcMain.handle(IPC_CHANNELS.CONFIG_SET, (_, key, value) => {
    const validation = validateConfigKeyPayload(key);
    if (!validation.ok) return createIpcError('INVALID_CONFIG_KEY', validation.reason);
    return save({ [key]: value }, 'CONFIG_SET_FAILED');
  });
  ipcMain.handle(IPC_CHANNELS.CONFIG_SET_MANY, (_, values) => {
    const validation = validateConfigValuesPayload(values);
    if (!validation.ok) return createIpcError('INVALID_CONFIG_VALUES', validation.reason);
    return save({ ...values }, 'CONFIG_SET_MANY_FAILED');
  });
  ipcMain.handle(IPC_CHANNELS.CONFIG_GET_ALL, () => createIpcSuccess(configStore.getAll()));
}

module.exports = { registerConfigIpc };
