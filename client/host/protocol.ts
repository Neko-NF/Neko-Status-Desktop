import { randomUUID } from 'node:crypto';
import type { ImageResult, PairCommand } from '../shared/model';
import { Fault, endpoint, record, requireValid } from '../shared/validate';
import { checkedImage, type Collection } from './privacy';

export interface Identity { device: string; fingerprint: string; session: string }
export interface Auth { endpoint: string; key: string }
export interface Power { ac: boolean | null; battery: number | null; away: boolean }
export type ExitSource = 'tray' | 'window_close';

const MAX_REPLY = 96 * 1024;
const token = (x: unknown): x is string => typeof x === 'string' && /^[!-~]{1,8192}$/u.test(x);
const okay = (r: Record<string, unknown>) => r.success === true &&
  (!Object.hasOwn(r, 'ok') || r.ok === true) && (!Object.hasOwn(r, 'accepted') || r.accepted === true);

// The report endpoint can claim a takeover only after processing the payload.
// Stop this binding, but never tell the user that the upload was rejected.
export class ReportTakeover extends Fault {
  constructor() { super('denied'); }
}

function platformName(): string {
  switch (process.platform) {
    case 'win32': return 'Windows';
    case 'linux': return 'Linux';
    case 'darwin': return 'macOS';
    default: return process.platform;
  }
}
function retryAfter(value: string | null): number | undefined {
  if (!value) return;
  const seconds = /^\d+$/u.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 86_400) : undefined;
}
async function boundedJson(response: Response) {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const invalid = () => new Fault('unconfirmed');
  if (!reader || !/^application\/json(?:;|$)/iu.test(response.headers.get('content-type') ?? '') ||
      Number(response.headers.get('content-length')) > MAX_REPLY) {
    await reader?.cancel().catch(() => {});
    throw invalid();
  }
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((bytes += value.length) > MAX_REPLY) throw invalid();
      chunks.push(value);
    }
    const obj: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (!record(obj)) throw invalid();
    return obj;
  } catch {
    await reader.cancel().catch(() => {});
    throw invalid();
  } finally { reader.releaseLock(); }
}

// Only fixed routes on the origin explicitly chosen for this pairing. Raw response
// text and platform exceptions never cross the application boundary.
export class Protocol {
  constructor(private readonly identity: Identity, private readonly timeout = 8000,
    private readonly isolated = false) {}

  private async request(origin: string, path: string, auth: string | null, body: Record<string, unknown> | FormData | null,
    signal: AbortSignal, timeout = this.timeout) {
    const url = endpoint(origin, this.isolated) + path;
    const clock = AbortSignal.timeout(timeout);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (auth !== null) {
      requireValid(token(auth));
      headers.Authorization = 'Bearer ' + auth;
    }
    const multipart = body instanceof FormData;
    if (body && !multipart) headers['Content-Type'] = 'application/json';
    try {
      signal.throwIfAborted();
      const response = await fetch(url, { method: body ? 'POST' : 'GET', headers, redirect: 'manual',
        body: multipart ? body : body ? JSON.stringify(body) : undefined, credentials: 'omit', cache: 'no-store',
        signal: AbortSignal.any([signal, clock]) });
      const status = response.status;
      if (response.url !== url || response.redirected || (status >= 300 && status < 400)) {
        await response.body?.cancel().catch(() => {});
        throw new Fault('unconfirmed');
      }
      if (status === 401 || status === 403) {
        await response.body?.cancel().catch(() => {});
        throw new Fault('denied');
      }
      if (status >= 500 || status === 429) {
        await response.body?.cancel().catch(() => {});
        throw new Fault(status === 429 ? 'limited' : 'offline', retryAfter(response.headers.get('retry-after')));
      }
      const obj = await boundedJson(response);
      signal.throwIfAborted();
      if (status === 404 && obj.code === 'DEVICE_CREDENTIAL_INVALID') {
        throw new Fault('denied');
      }
      if (!response.ok) throw new Fault('unconfirmed');
      return obj;
    } catch (error) {
      if (signal.aborted) throw new Fault('cancelled');
      if (clock.aborted) throw new Fault('timeout');
      if (error instanceof Fault) throw error;
      throw new Fault('offline');
    }
  }

  async authorize({ endpoint, key }: Auth, signal: AbortSignal) {
    const path = '/api/device/validate?fingerprint=' + encodeURIComponent(this.identity.fingerprint);
    const obj = await this.request(endpoint, path, key, null, signal);
    if (obj.valid === false || obj.warning || obj.takeoverRequired ||
        (obj.fingerprintMatch === false && obj.boundFingerprint)) throw new Fault('denied');
    if (!okay(obj) || obj.valid !== true ||
        !(obj.fingerprintMatch === true || (obj.fingerprintMatch === false && obj.boundFingerprint === null))) {
      throw new Fault('unconfirmed');
    }
  }

  async pair(cmd: PairCommand, signal: AbortSignal): Promise<string> {
    if (cmd.method === 'key') {
      await this.authorize({ endpoint: cmd.endpoint, key: cmd.secret }, signal);
      return cmd.secret;
    }
    const login = await this.request(cmd.endpoint, '/api/auth/login', null, {
      username: cmd.user, password: cmd.secret, clientInstanceId: this.identity.session, clientVersion: NEKO_VERSION,
    }, signal);
    const jwt = login.accessToken ?? login.token;
    try {
      if (!okay(login) || !token(jwt) || !record(login.user) || login.user.id == null) throw new Fault('denied');
      const device = await this.request(cmd.endpoint, '/api/auth/device-key', jwt, {
        deviceName: this.identity.device, platform: platformName(), deviceFingerprint: this.identity.fingerprint,
      }, signal);
      if (!okay(device) || !token(device.deviceKey) || device.deviceKey.length > 2048 || device.warning) throw new Fault('denied');
      return device.deviceKey;
    } finally {
      // No account session is saved. Best-effort remote revocation is tied to
      // the operation, so cancellation also prevents further network use.
      if (token(login.refreshToken) && !signal.aborted) {
        await this.request(cmd.endpoint, '/api/auth/logout', null, { refreshToken: login.refreshToken }, signal, 1200)
          .catch(() => {});
      }
    }
  }

  async send({ key, endpoint }: Auth, capture: Collection, power: Power, signal: AbortSignal): Promise<ImageResult> {
    const app = capture.title === 'shared' ? capture.app : null;
    const data = {
      // server-import 1d1303e clears history on fingerprint mismatch. Validate
      // separately before capture and omit the optional rebind request even if
      // another client changes the binding between GET and POST.
      deviceKey: key, deviceFingerprint: '',
      clientVersion: NEKO_VERSION, appVersion: NEKO_VERSION, runtimeSessionId: this.identity.session,
      appName: app?.title ?? '隐身模式', packageName: app?.name ?? '', status: power.away ? 'away' : 'online',
      // V2's wire defaults for desktops without battery telemetry. Local samples retain null.
      batteryLevel: power.battery ?? 0, isCharging: power.ac ?? false, screenStatus: 'on',
    };
    const form = new FormData();
    form.append('data', JSON.stringify(data));
    if (capture.screen === 'mosaic') form.append('screenshot', checkedImage(capture.png), 'screenshot.png');
    const reply = await this.request(endpoint, '/api/v2/status/report', key, form, signal);
    if (record(reply.takeover) && reply.takeover.occurred) throw new ReportTakeover();
    if (!okay(reply)) throw new Fault('unconfirmed');
    if (capture.screen !== 'mosaic') return 'none';
    if (!record(reply.screenshot)) return 'unknown';
    if (reply.screenshot.error || reply.screenshot.uploaded === false) return 'failed';
    return reply.screenshot.uploaded === true ? 'stored' : 'unknown';
  }

  async exit({ key, endpoint }: Auth, source: ExitSource) {
    const eventId = randomUUID();
    const receipt = await this.request(endpoint, '/api/v2/status/lifecycle', key, {
      eventId, eventType: 'client_exit', reason: 'user_requested', source,
      runtimeSessionId: this.identity.session, occurredAt: new Date().toISOString(), clientVersion: NEKO_VERSION,
    }, new AbortController().signal, 1200);
    if (!okay(receipt) || receipt.eventId !== eventId) throw new Fault('unconfirmed');
  }
}
