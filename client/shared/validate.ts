import { CHANNELS, INTERVALS, LIMITS, THEMES, type Command, type Issue, type Preferences, type Scope } from './model';

export class Fault extends Error {
  constructor(public readonly issue: Issue, public readonly retrySeconds?: number) { super(issue); }
}

export function issueOf(error: unknown): Issue {
  return error instanceof Fault ? error.issue : 'internal';
}

export function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Fault('invalid');
}
export function record(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}
function exact(input: unknown, keys: string[]): asserts input is Record<string, unknown> {
  requireValid(record(input) && Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key)));
}
function text(value: unknown, max: number, min = 1): asserts value is string {
  requireValid(typeof value === 'string' && value.length >= min && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value));
}

// Keep the authority visible in full, do not accept fragments, URL credentials or hidden paths.
export function endpoint(input: unknown, isolated = false): string {
  text(input, 255);
  requireValid(/^https?:\/\/(?:\[[0-9a-f:]+\]|[A-Za-z0-9.\-]+)(?::[0-9]{1,5})?\/?$/u.test(input));
  let url: URL;
  try { url = new URL(input); } catch { throw new Fault('invalid'); }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  // Synthetic profiles must never rely on DNS or a hosts file.
  if (isolated) requireValid(url.hostname === '127.0.0.1' || url.hostname === '[::1]');
  requireValid((url.protocol === 'https:' || loopback) && url.port !== '0');
  requireValid(input.toLowerCase().replace(/\/$/, '') === url.origin ||
    input.toLowerCase().replace(/\/$/, '') === url.origin + (url.protocol === 'https:' ? ':443' : ':80'));
  return url.origin;
}

// Process names are security boundaries. Invisible characters must never
// silently change which program a visible exclusion actually protects.
const hidden = /[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cs}\u2028\u2029]/u;
export function validRule(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && value === value.trim() && !hidden.test(value) &&
    /^[^\\/<>:"|?*]+\.exe$/iu.test(value);
}

// Compare conservatively for exclusion only. Keep the original rule and the
// existing profile format, even when two old entries now protect the same app.
export function exclusionKey(name: string): string {
  return name.normalize('NFC').toLowerCase().toUpperCase().normalize('NFC');
}

export function validRules(rules: unknown): rules is string[] {
  return Array.isArray(rules) && rules.length <= 64 && rules.every(validRule)
    && new Set(rules.map(name => name.toLowerCase())).size === rules.length;
}

export function validateScope(scope: unknown): asserts scope is Scope {
  exact(scope, ['screen', 'title', 'excluded']);
  requireValid(typeof scope.screen === 'boolean' && typeof scope.title === 'boolean');
  requireValid(validRules(scope.excluded));
}
export function validatePreferences(prefs: unknown): asserts prefs is Preferences {
  exact(prefs, ['theme', 'reduced', 'interval', 'channel']);
  requireValid(THEMES.some(x => x === prefs.theme) && typeof prefs.reduced === 'boolean' &&
    CHANNELS.some(x => x === prefs.channel) && INTERVALS.some(x => x === prefs.interval));
}

export function parse(input: unknown): Command {
  requireValid(record(input));
  const check = (...keys: string[]) => exact(input, ['kind', ...keys]);
  if (Object.hasOwn(input, 'context')) {
    requireValid(typeof input.context === 'number' && Number.isSafeInteger(input.context) && input.context >= 0);
  }
  switch (input.kind) {
    case 'read': case 'recheck': case 'pause': case 'retry': case 'cancel': case 'hide': case 'exit':
    case 'checkUpdate': case 'download': case 'install': case 'rollback':
      check(); break;
    case 'pair':
      check('endpoint', 'method', 'user', 'secret', 'remember', 'context');
      endpoint(input.endpoint);
      requireValid(typeof input.remember === 'boolean' && (input.method === 'key' || input.method === 'login'));
      text(input.user, 128, input.method === 'key' ? 0 : 1);
      text(input.secret, 2048);
      if (input.method === 'key') requireValid(input.user === '' && /^[!-~]+$/u.test(input.secret));
      break;
    case 'start':
      if (Object.hasOwn(input, 'reviewedRules')) {
        check('scope', 'minutes', 'context', 'reviewedRules');
        requireValid(input.reviewedRules === true);
      } else check('scope', 'minutes', 'context');
      validateScope(input.scope);
      requireValid(LIMITS.some(x => x === input.minutes)); break;
    case 'preview':
      check('scope', 'example');
      validateScope(input.scope);
      requireValid(input.example === 'regular' || input.example === 'notes' || input.example === 'untitled' ||
        input.example === 'private' || input.example === 'unavailable'); break;
    case 'rules':
      check('excluded', 'context');
      validateScope({ title: false, screen: false, excluded: input.excluded }); break;
    case 'withdraw':
      check('item', 'context');
      requireValid(input.item === 'screen' || input.item === 'title' || input.item === 'all'); break;
    case 'acceptPair': case 'cancelPair': case 'forget': case 'reviewMigration':
      check('context'); break;
    case 'settings':
      check('prefs', 'context');
      validatePreferences(input.prefs); break;
    case 'startup':
      check('enabled');
      requireValid(typeof input.enabled === 'boolean'); break;
    case 'migrate':
      check('apply','context','reviewId');
      requireValid(typeof input.apply === 'boolean' && typeof input.reviewId === 'string' &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(input.reviewId)); break;
    default: throw new Fault('invalid');
  }
  return input as Command;
}
