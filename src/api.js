// REST calls to api.obsidian.md. yr() and callers @164400 in app.js (1.16.2).
import { SUPPORTED_ENCRYPTION_VERSION } from './crypto.js';

export const OBSIDIAN_API = 'https://api.obsidian.md';

export class ApiError extends Error {
  constructor(response) {
    super(response.error);
    this.name = 'ApiError';
    this.error = response.error;
    this.response = response;
  }
  /** Server wants a 2FA code, or the one sent was wrong. Login UI @3506262 */
  get needsMfa() { return typeof this.error === 'string' && this.error.includes('2FA code'); }
}

export class ObsidianApi {
  /**
   * @param {object} [opts]
   * @param {string} [opts.baseUrl] API base; defaults to Obsidian's. Set it to a self-hosted server.
   * @param {string} [opts.origin] Origin header. The app runs in a webview and so
   *   sends one; whether the server requires it is unverified.
   */
  constructor({ origin, userAgent, baseUrl = OBSIDIAN_API } = {}) {
    const u = new URL(baseUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Server URL must be http or https');
    this.baseUrl = u.origin;
    this.headers = { 'Content-Type': 'application/json' };
    if (origin) this.headers.Origin = origin;
    if (userAgent) this.headers['User-Agent'] = userAgent;
  }

  async request(path, body) {
    const res = await fetch(this.baseUrl + path, {
      method: 'POST', headers: this.headers, body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error('HTTP Error ' + res.status);
    const data = await res.json();
    if (data && typeof data === 'object' && 'error' in data) throw new ApiError(data);
    return data;
  }

  /** Returns { token, email, name, license }. `mfa` is the 6-digit code or ''. */
  signin(email, password, mfa = '') {
    return this.request('/user/signin', { email, password, mfa });
  }
  signout(token) { return this.request('/user/signout', { token }); }
  userInfo(token) { return this.request('/user/info', { token }); }

  /** Returns { limit, vaults, shared }. */
  listVaults(token) {
    return this.request('/vault/list', {
      token, supported_encryption_version: SUPPORTED_ENCRYPTION_VERSION,
    });
  }

  /**
   * Create a remote vault. Pass keyhash and salt for a vault with your own password,
   * or leave both null for a managed key (the server then returns the password).
   */
  createVault(token, name, { keyhash = null, salt = null, region = '', encryptionVersion = SUPPORTED_ENCRYPTION_VERSION } = {}) {
    return this.request('/vault/create', { token, name, keyhash, salt, region, encryption_version: encryptionVersion });
  }

  /** Server-side check that `keyhash` is right for the vault. Throws if not. */
  accessVault(token, vault, keyhash) {
    return this.request('/vault/access', {
      token, vault_uid: vault.id, keyhash, host: vault.host,
      encryption_version: vault.encryption_version,
    });
  }
}
