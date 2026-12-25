const { IPC_CHANNELS, createIpcSuccess, createIpcError } = require('../../shared/ipc-contracts');
const {
  validateAuthCredentialsPayload,
  validateAuthUpdateProfilePayload,
} = require('../../shared/schemas');
const crypto = require('crypto');
const { captureSession, staleSession, beginSessionChange, applyDeviceIdentity } = require('../session-scope');
const { version: clientVersion } = require('../../../package.json');

const LOCAL_SESSION_ERRORS = new Set(['SESSION_CHANGED', 'CONFIG_WRITE_FAILED', 'CREDENTIAL_STORAGE_FAILED']);
const TERMINAL_AUTH_CODES = new Set([
  'AUTH_TOKEN_INVALID',
  'AUTH_REFRESH_INVALID',
  'AUTH_REFRESH_EXPIRED',
  'AUTH_SESSION_REVOKED',
]);

function registerAuthIpc(services) {
  const { ipcMain, os, configStore, statusService, apiService, activityAgent, diagnosticsService } = services;
  const detachedDevice = {
    deviceKey: '', deviceId: null, enableAutoServiceStart: false, enableScreenshot: false,
    diagnosticsImprovementEnabled: false, diagnosticsConsentPolicyVersion: 0, readAnnouncementIds: [],
  };

  function handle(channel, callback) {
    ipcMain.handle(channel, async (...args) => {
      try {
        if (configStore.sessionGeneration === null) throw staleSession();
        return await callback(...args);
      } catch (error) {
        return authFail(error.message, error.code);
      }
    });
  }

  // Check rejected promises too. An old terminal error must never log a
  // different user out, and a late refresh may not replace a new session.
  async function request(operation) {
    const current = captureSession(configStore);
    if (!current()) throw staleSession();
    try { return await operation(); }
    finally { if (!current()) throw staleSession(); }
  }

  // Keep renderer compatibility in data while preserving the shared IPC envelope.
  function authOk(data = {}) { return createIpcSuccess({ success: true, ...data }); }
  function authFail(message, code = 'AUTH_FAILED', details) { return createIpcError(code, message, details); }

  function sameUser(left, right) {
    return left !== undefined && left !== null && right !== undefined && right !== null
      && String(left) === String(right);
  }

  async function syncActivityAfterAuth({ isLocal, current }) {
    if (!activityAgent || isLocal || !activityAgent.isEnabled?.()) return;
    try {
      // A completed logout/app-release intentionally leaves the controller in a
      // stopped state. A successful authentication may resume it, while the
      // controller itself still refuses this override during an active revoke.
      const ready = await activityAgent.ensureRunning({ allowAfterShutdown: true });
      if (!ready.ok || !current()) return;
      const status = await activityAgent.getStatus();
      if (!current()) return;
      if (status.provisioned === true || status.health?.provision?.state === 'ready') {
        await activityAgent.syncProfile();
      } else {
        await activityAgent.provision();
      }
      if (current()) await activityAgent.claimTray?.();
    } catch (error) {
      console.warn('[Auth] Activity 会话同步失败:', error.message);
    }
  }

  async function commitAuthSession(token, user, {
    isLocal = false,
    refreshToken = '',
    accessTokenExpiresAt = '',
    refreshTokenExpiresAt = '',
  } = {}) {
    const previousUser = configStore.get('authUser');
    const previousToken = configStore.get('authToken');
    const boundUserId = previousUser?.id ?? configStore.get('activityBoundUserId');
    const nextUserId = user?.id;
    const switchedUser = boundUserId != null && !sameUser(boundUserId, nextUserId);
    const differentIdentity = !sameUser(previousUser?.id, nextUserId);
    const release = differentIdentity ? beginSessionChange(services) : null;
    try {
      if (activityAgent && previousToken && previousUser?.id != null && differentIdentity) {
        await activityAgent.revoke('account_change');
      }
      if (!differentIdentity && previousToken && previousToken !== token) {
        activityAgent?.invalidateProvisionGeneration?.();
      }
      if (differentIdentity) activityAgent?.resetActivitySessionCache?.();

      const next = {
        authToken: token,
        authRefreshToken: refreshToken,
        authAccessTokenExpiresAt: accessTokenExpiresAt,
        authRefreshTokenExpiresAt: refreshTokenExpiresAt,
        authSessionState: 'authenticated',
        authUser: user,
        activityBoundUserId: nextUserId ?? null,
        activityDeviceId: switchedUser ? null : configStore.get('activityDeviceId'),
        activityDeviceName: switchedUser ? '' : (configStore.get('activityDeviceName') || ''),
      };
      // A valid device key does not prove that it belongs to the new user.
      // The renderer already restores or creates the signed-in user's device.
      if (differentIdentity) Object.assign(next, detachedDevice);
      if (switchedUser) {
        next.enableActivityFeature = false;
        next.enableActivityPublishing = false;
        next.enableActivitySnapshots = false;
        next.enableActivityBackground = false;
      }
      configStore.setMany(next);
    } finally {
      release?.();
    }
    const current = captureSession(configStore);
    if (switchedUser) activityAgent?.refreshSnapshot?.();
    else await syncActivityAfterAuth({ isLocal, current });
    if (!current()) throw staleSession();
  }

  async function invalidateAuthSession(reason = 'credential_invalid') {
    const previousUser = configStore.get('authUser');
    const refreshToken = configStore.get('authRefreshToken');
    const terminal = TERMINAL_AUTH_CODES.has(reason);
    if (terminal) {
      diagnosticsService?.capture?.({
        type: 'unrecoverable_auth', featureId: 'core.auth', errorCode: 'AUTH_SESSION_UNRECOVERABLE',
        severity: 'error', message: reason,
      }, { sessionState: 'needs_login', serverMode: configStore.get('serverMode'), authErrorCode: reason })?.catch(() => {});
    }
    const release = beginSessionChange(services);
    try {
      if (activityAgent) {
        try { await activityAgent.revoke(terminal ? 'credential_invalid' : reason); }
        catch (error) { console.warn('[Auth] Activity 会话撤销失败:', error.message); }
      }
      if (reason === 'logout' && refreshToken && typeof apiService.authLogout === 'function') {
        try { await apiService.authLogout(refreshToken); }
        catch (error) { console.warn('[Auth] 服务端注销暂未确认，将继续本地注销:', error.message); }
      }
      activityAgent?.resetActivitySessionCache?.();
      configStore.setMany({
        ...detachedDevice,
        authToken: '', authRefreshToken: '', authAccessTokenExpiresAt: '', authRefreshTokenExpiresAt: '',
        authSessionState: 'needs_login', authUser: null,
        activityBoundUserId: previousUser?.id ?? configStore.get('activityBoundUserId') ?? null,
        activityDeviceId: null, activityDeviceName: '',
      }, { revokeOnFailure: true });
      activityAgent?.refreshSnapshot?.();
    } finally {
      release();
    }
  }

  async function localLogin(username, password) {
    const accounts = configStore.get('localTestAccounts') || [];
    const found = accounts.find(a => a.username === username && a.password === password);
    if (!found) return authFail('用户名或密码错误');
    const user = { id: `local-${username}`, username, email: '', avatar: '', role: 'user' };
    await commitAuthSession('local-test-token', user, { isLocal: true });
    return authOk({ token: 'local-test-token', user, isLocal: true });
  }

  async function localRegister(username, password) {
    const accounts = configStore.get('localTestAccounts') || [];
    if (accounts.some(a => a.username === username)) {
      return authFail('用户名已存在');
    }
    accounts.push({ username, password, createdAt: new Date().toISOString() });
    configStore.set('localTestAccounts', accounts);
    const user = { id: `local-${username}`, username, email: '', avatar: '', role: 'user' };
    await commitAuthSession('local-test-token', user, { isLocal: true });
    return authOk({ token: 'local-test-token', user, isLocal: true });
  }

  function isLocalAuthSession() {
    const user = configStore.get('authUser');
    return configStore.get('authToken') === 'local-test-token'
      || String(user?.id || '').startsWith('local-');
  }

  function localUpdateProfile(data = {}) {
    const currentUser = configStore.get('authUser');
    if (!currentUser?.username) return authFail('未找到本地测试账号');

    const accounts = configStore.get('localTestAccounts') || [];
    const accountIndex = accounts.findIndex(a => a.username === currentUser.username);
    if (accountIndex < 0) return authFail('未找到本地测试账号');

    if (data.newPassword) {
      if (!data.currentPassword) return authFail('请输入当前密码');
      if (accounts[accountIndex].password !== data.currentPassword) {
        return authFail('当前密码不正确');
      }
      accounts[accountIndex] = { ...accounts[accountIndex], password: data.newPassword };
      configStore.set('localTestAccounts', accounts);
    }

    const nextUsername = data.username || currentUser.username;
    if (nextUsername !== currentUser.username) {
      accounts[accountIndex] = { ...accounts[accountIndex], username: nextUsername };
      configStore.set('localTestAccounts', accounts);
    }

    const user = {
      ...currentUser,
      id: String(currentUser.id || '').startsWith('local-') ? `local-${nextUsername}` : currentUser.id,
      username: nextUsername,
      email: data.email ?? currentUser.email ?? '',
      avatar: data.avatar || currentUser.avatar || '',
    };
    configStore.set('authUser', user);
    return authOk({ user, isLocal: true });
  }

  function getFriendlyNetworkMessage(err, fallback) {
    const isNetworkError = /fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|network|abort/i.test(err.message);
    return isNetworkError
      ? `无法连接到服务器 (${configStore.getServerUrl()})，请检查网络或服务器地址配置`
      : (err.message || fallback);
  }

  function getSessionMetadata() {
    let clientInstanceId = configStore.get('authClientInstanceId');
    if (!clientInstanceId) {
      clientInstanceId = crypto.randomUUID();
      configStore.set('authClientInstanceId', clientInstanceId);
    }
    return { clientInstanceId, clientVersion };
  }

  function matchesSignedInUser(user) {
    const previous = configStore.get('authUser');
    return user?.id == null || previous?.id == null || sameUser(previous.id, user.id);
  }

  async function commitRemoteResult(result, { requireSameUser = false } = {}) {
    if (requireSameUser && !matchesSignedInUser(result.user)) {
      await invalidateAuthSession();
      throw staleSession();
    }
    const token = result.accessToken || result.token;
    if (!token || !result.user) throw new Error('服务端没有返回完整会话');
    await commitAuthSession(token, result.user, {
      refreshToken: result.refreshToken || '',
      accessTokenExpiresAt: result.accessTokenExpiresAt || '',
      refreshTokenExpiresAt: result.refreshTokenExpiresAt || '',
    });
  }

  async function refreshRemoteSession() {
    const refreshToken = configStore.get('authRefreshToken');
    if (!refreshToken || typeof apiService.authRefresh !== 'function') return null;
    const result = await request(() => apiService.authRefresh(refreshToken, getSessionMetadata()));
    await commitRemoteResult(result, { requireSameUser: true });
    return result;
  }

  async function upgradeLegacySession() {
    if (configStore.get('authRefreshToken') || typeof apiService.authSessionUpgrade !== 'function') return;
    const result = await request(() => apiService.authSessionUpgrade(configStore.get('authToken'), getSessionMetadata()));
    await commitRemoteResult(result, { requireSameUser: true });
  }

  function isTerminalAuthError(error) {
    return error?.trustedJson === true && TERMINAL_AUTH_CODES.has(error.code);
  }

  handle(IPC_CHANNELS.AUTH_LOGIN, async (_, payload) => {
    const validation = validateAuthCredentialsPayload(payload);
    if (!validation.ok) return createIpcError('INVALID_AUTH_PAYLOAD', validation.reason);
    const { username, password } = payload;
    const serverMode = configStore.get('serverMode');
    const serverConfigured = configStore.get('serverConfigured');
    if (serverMode === 'local' && !serverConfigured) {
      return localLogin(username, password);
    }
    try {
      const result = await request(() => apiService.authLogin(username, password, getSessionMetadata()));
      if (result.success && (result.token || result.accessToken)) {
        await commitRemoteResult(result);
        return authOk(result);
      }
      return authFail(result.message || '登录失败');
    } catch (err) {
      console.error('[Auth] 登录请求失败:', err.message);
      return authFail(getFriendlyNetworkMessage(err, '登录失败'));
    }
  });

  handle(IPC_CHANNELS.AUTH_REGISTER, async (_, payload) => {
    const validation = validateAuthCredentialsPayload(payload);
    if (!validation.ok) return createIpcError('INVALID_AUTH_PAYLOAD', validation.reason);
    const { username, password } = payload;
    const serverMode = configStore.get('serverMode');
    const serverConfigured = configStore.get('serverConfigured');
    if (serverMode === 'local' && !serverConfigured) {
      return localRegister(username, password);
    }
    try {
      const result = await request(() => apiService.authRegister(username, password, getSessionMetadata()));
      if (result.success && (result.token || result.accessToken)) {
        await commitRemoteResult(result);
        return authOk(result);
      }
      return authFail(result.message || '注册失败');
    } catch (err) {
      console.error('[Auth] 注册请求失败:', err.message);
      return authFail(getFriendlyNetworkMessage(err, '注册失败'));
    }
  });

  // The startup UI and profile view may request /me concurrently. Share the
  // entire verification (including any one-use refresh and its commit) only
  // while the original session and credentials are still current.
  let profileRead = null;
  handle(IPC_CHANNELS.AUTH_ME, () => {
    const token = configStore.get('authToken');
    if (!token) return authFail('未登录');
    if (isLocalAuthSession()) return authOk({ user: configStore.get('authUser'), isLocal: true });
    const refresh = configStore.get('authRefreshToken');
    if (profileRead?.token === token && profileRead.refresh === refresh && profileRead.current()) {
      return profileRead.promise;
    }
    const active = { token, refresh, current: captureSession(configStore) };
    profileRead = active;
    active.promise = readCurrentUser(token).finally(() => {
      if (profileRead === active) profileRead = null;
    });
    return active.promise;
  });

  async function readCurrentUser(token) {
    try {
      const result = await request(() => apiService.authGetMe(token));
      if (result.success && result.user) {
        if (!matchesSignedInUser(result.user)) {
          await invalidateAuthSession();
          throw staleSession();
        }
        configStore.setMany({
          authUser: { id: configStore.get('authUser')?.id, ...result.user }, authSessionState: 'authenticated',
        });
        try { await upgradeLegacySession(); }
        catch (upgradeError) {
          if (LOCAL_SESSION_ERRORS.has(upgradeError.code) || isTerminalAuthError(upgradeError)) throw upgradeError;
          console.warn('[Auth] 旧 JWT 升级暂未完成:', upgradeError.message);
        }
        return authOk({ ...result, sessionState: 'authenticated' });
      }
      return authFail(result.message || '获取用户信息失败');
    } catch (err) {
      if (LOCAL_SESSION_ERRORS.has(err.code)) throw err;
      if (err.trustedJson === true && (err.code === 'AUTH_TOKEN_EXPIRED' || err.code === 'AUTH_TOKEN_INVALID')
        && configStore.get('authRefreshToken')) {
        try {
          const refreshed = await refreshRemoteSession();
          return authOk({ user: refreshed.user, sessionState: 'authenticated', refreshed: true });
        } catch (refreshError) {
          if (LOCAL_SESSION_ERRORS.has(refreshError.code)) throw refreshError;
          if (isTerminalAuthError(refreshError)) {
            await invalidateAuthSession(refreshError.code);
            return authFail(refreshError.message, refreshError.code, { sessionState: 'needs_login' });
          }
          configStore.set('authSessionState', 'offline_cached');
          return authOk({ user: configStore.get('authUser'), sessionState: 'offline_cached', cached: true });
        }
      }
      if (isTerminalAuthError(err)) {
        await invalidateAuthSession(err.code);
        return authFail(err.message, err.code, { sessionState: 'needs_login' });
      }
      configStore.set('authSessionState', 'offline_cached');
      return authOk({ user: configStore.get('authUser'), sessionState: 'offline_cached', cached: true });
    }
  }

  handle(IPC_CHANNELS.AUTH_UPDATE_PROFILE, async (_, data = {}) => {
    const validation = validateAuthUpdateProfilePayload(data);
    if (!validation.ok) return createIpcError('INVALID_AUTH_PROFILE_PAYLOAD', validation.reason);
    const token = configStore.get('authToken');
    if (!token) return authFail('未登录');
    if (isLocalAuthSession()) {
      return localUpdateProfile(data);
    }
    try {
      if (data.newPassword) {
        if (!data.currentPassword) return authFail('请输入当前密码');
        const currentUser = configStore.get('authUser') || {};
        const username = currentUser.username || data.username;
        if (!username) return authFail('无法确认当前账号，请重新登录后再修改密码');
        try {
          const verifyResult = await request(() => apiService.authLogin(username, data.currentPassword));
          if (!verifyResult?.success) return authFail(verifyResult?.message || '当前密码不正确');
        } catch (verifyErr) {
          return authFail(verifyErr.status === 401 ? '当前密码不正确' : (verifyErr.message || '当前密码校验失败'));
        }
      }

      const result = await request(() => apiService.authUpdateProfile(token, { ...data, ...getSessionMetadata() }));
      if (result.success && result.user) {
        if (!matchesSignedInUser(result.user)) {
          await invalidateAuthSession();
          throw staleSession();
        }
        if (result.accessToken || result.token) await commitRemoteResult(result);
        else configStore.set('authUser', { id: configStore.get('authUser')?.id, ...result.user });
        return authOk(result);
      }
      return authFail(result.message || '更新用户信息失败');
    } catch (err) {
      if (isTerminalAuthError(err) && !data.newPassword) {
        await invalidateAuthSession(err.code);
      }
      return authFail(isTerminalAuthError(err) ? '当前登录状态已失效，请重新登录' : err.message, err.code || 'AUTH_FAILED');
    }
  });

  handle(IPC_CHANNELS.AUTH_LOGOUT, async () => {
    await invalidateAuthSession('logout');
    return authOk();
  });

  handle(IPC_CHANNELS.AUTH_GENERATE_DEVICE_KEY, async () => {
    const token = configStore.get('authToken');
    if (!token) return authFail('未登录');
    try {
      const fingerprint = statusService.getDeviceFingerprint
        ? statusService.getDeviceFingerprint()
        : Buffer.from(`${os.hostname()}-${os.platform()}-${os.arch()}`).toString('base64');
      const result = await request(() => apiService.authGenerateDeviceKey(token, {
        deviceName: os.hostname(),
        platform: 'Windows',
        deviceFingerprint: fingerprint,
      }));
      if (result.success && result.deviceKey) {
        applyDeviceIdentity(services, result.deviceKey, result.deviceId);
        return authOk(result);
      }
      return authFail(result.message || '生成设备密钥失败');
    } catch (err) {
      if (isTerminalAuthError(err)) {
        await invalidateAuthSession(err.code);
      }
      return authFail(err.message);
    }
  });

  handle(IPC_CHANNELS.AUTH_GET_STATE, () => createIpcSuccess({
    isLoggedIn: !!configStore.get('authToken'),
    user: configStore.get('authUser'),
    sessionState: configStore.get('authSessionState') || (configStore.get('authToken') ? 'offline_cached' : 'needs_login'),
    promptDismissed: configStore.get('authPromptDismissed'),
    serverConfigured: configStore.get('serverConfigured'),
    serverMode: configStore.get('serverMode'),
  }));

  handle(IPC_CHANNELS.AUTH_DISMISS_PROMPT, () => {
    configStore.set('authPromptDismissed', true);
    return createIpcSuccess(true);
  });
}

module.exports = {
  registerAuthIpc,
};
