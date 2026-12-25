import { el } from './dom';

// Lives only as long as the pairing form. Remember the destination, never
// a second copy of the secret. Compare the exact strings before trimming,
// including on submit (some form-fill integrations omit input events).
export class PairingInput {
  private readonly endpoint = el<HTMLInputElement>('endpoint');
  private user = el<HTMLInputElement>('user');
  private secret = el<HTMLInputElement>('secret');
  private readonly remember = document.querySelector<HTMLInputElement>('#remember');
  private origin = this.endpoint.value;
  private account = '';
  private entered = false;

  constructor(private readonly login: boolean) {}

  private clearSecret() {
    this.secret.value = '';
    this.entered = false;
    this.secret.removeAttribute('aria-invalid');
    this.secret.removeAttribute('aria-describedby');
  }

  retire() {
    this.clearSecret();
    this.user.value = this.account = '';
    if (this.remember) this.remember.checked = false;
  }

  private renew(field: HTMLInputElement) {
    // Drop outstanding writes from automation that cached the old node.
    // Only clone inputs after their values were erased.
    const next = field.cloneNode(false) as HTMLInputElement;
    field.replaceWith(next);
    return next;
  }

  check(input?: HTMLInputElement, rejected = false) {
    const changed = this.endpoint.value !== this.origin || (rejected && input === this.endpoint);
    const account = this.login && (this.user.value !== this.account || (rejected && input === this.user));
    const unbound = !!this.secret.value && !this.entered && input !== this.secret;
    if (changed || account || unbound) {
      const reset = !!this.secret.value || !!this.remember?.checked || (changed && this.login && !!this.user.value);
      this.clearSecret();
      this.secret = this.renew(this.secret);
      if (this.remember) this.remember.checked = false;
      if (changed && this.login) {
        this.user.value = '';
        this.user.removeAttribute('aria-invalid');
        this.user.removeAttribute('aria-describedby');
        this.user = this.renew(this.user);
      }
      this.origin = this.endpoint.value;
      this.account = this.login ? this.user.value : '';
      if (reset) return changed ? '服务地址已变，请重新填写配对信息。'
        : account ? '用户名已变，请重新输入密码。' : '请重新输入密钥或密码。';
    }
    if (input === this.secret) this.entered = !!this.secret.value;
    return undefined;
  }

  submitted() { this.clearSecret(); }
}
