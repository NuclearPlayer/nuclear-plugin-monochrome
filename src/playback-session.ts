import type { FetchFunction } from '@nuclearplayer/plugin-sdk';

import { MONOCHROME_V2_API_URL } from './config';
import type { MonochromeSession } from './types';

// Playback session: one Cloudflare Turnstile check unlocks streaming for
// ~12 hours; stream URLs carry the session as `?s=`.
const SESSION_STORAGE_KEY = 'monochrome.session.v1';
const SESSION_RENEW_MARGIN_SECONDS = 30 * 60;
const CHALLENGE_TIMEOUT_MS = 45_000;
const FAILURE_SUPPRESSION_MS = 30_000;
const PROTECTED_HOSTS = new Set([
  'apiv2.monochrome.st',
  'apiv2n2.monochrome.st',
  'search-api.monochrome.st',
  'tracks.monochrome.st',
  'senl.monochrome.st',
]);

type WithTimeout = <T>(promise: Promise<T>, label: string) => Promise<T>;

export class PlaybackSession {
  #session: MonochromeSession | null = null;
  #sessionRequest: Promise<MonochromeSession | null> | null = null;
  #lastFailureAt = 0;

  constructor(
    private readonly fetch: FetchFunction,
    private readonly withTimeout: WithTimeout,
  ) {}

  async #fetchJson(
    path: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; body: unknown }> {
    const response = await this.withTimeout(
      this.fetch(`${MONOCHROME_V2_API_URL}${path}`, init),
      `Monochrome ${path}`,
    );
    if (!response.ok) {
      return { status: response.status, body: null };
    }
    try {
      return { status: response.status, body: await response.json() };
    } catch {
      throw new Error(`Monochrome ${path} returned invalid JSON`);
    }
  }

  #loadSession(): MonochromeSession | null {
    if (this.#session) {
      return this.#session;
    }
    try {
      const raw =
        typeof localStorage !== 'undefined'
          ? localStorage.getItem(SESSION_STORAGE_KEY)
          : null;
      const parsed = raw ? JSON.parse(raw) : null;
      if (
        parsed &&
        typeof parsed.session === 'string' &&
        Number.isFinite(parsed.expires)
      ) {
        this.#session = { session: parsed.session, expires: parsed.expires };
      }
    } catch {
      // ignore corrupted/unavailable storage
    }
    return this.#session;
  }

  #saveSession(stored: MonochromeSession) {
    this.#session = stored;
    try {
      localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(stored));
    } catch {
      // keep the session in memory only
    }
  }

  #isFresh(session: MonochromeSession | null): boolean {
    return (
      session !== null &&
      session.expires - SESSION_RENEW_MARGIN_SECONDS >
        Math.floor(Date.now() / 1000)
    );
  }

  async #challengeToken(): Promise<string> {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      throw new Error('Monochrome playback check is unavailable');
    }
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      let retries = 0;

      const overlay = document.createElement('div');
      overlay.style.cssText =
        'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.55);z-index:2147483647;';
      const card = document.createElement('div');
      card.style.cssText =
        'box-sizing:border-box;width:min(420px,92vw);padding:20px;border-radius:18px;background:#1d1b1e;border:1px solid #3a3a42;color:#f2f2f2;font-family:system-ui,-webkit-system-ui,sans-serif;';
      card.innerHTML =
        '<div style="font-size:17px;font-weight:650;">One-time playback check</div>' +
        '<div id="mono-check-status" style="margin-top:8px;min-height:2.9em;font-size:13px;color:#b7b7bf;">Verifying you are human…</div>' +
        '<iframe id="mono-check-frame" title="Monochrome playback check" allow="private-state-token-issuance; private-state-token-redemption" style="display:block;width:100%;height:82px;margin-top:10px;border:0;background:transparent;"></iframe>' +
        '<button id="mono-check-cancel" type="button" style="width:100%;min-height:44px;padding:11px 14px;border-radius:12px;border:1px solid #3a3a42;background:#26242a;color:#f2f2f2;cursor:pointer;">Cancel</button>';
      overlay.appendChild(card);
      const frame = card.querySelector<HTMLIFrameElement>('#mono-check-frame');
      const statusEl = card.querySelector<HTMLElement>('#mono-check-status');
      const cancelEl =
        card.querySelector<HTMLButtonElement>('#mono-check-cancel');
      if (!frame || !statusEl || !cancelEl) {
        reject(new Error('Monochrome playback check is unavailable'));
        return;
      }
      frame.src = 'https://monochrome.st/challenge';

      const cleanup = () => {
        window.removeEventListener('message', onMessage);
        clearTimeout(timer);
        overlay.remove();
      };
      const settle = (action: () => void) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        action();
      };
      const timer = setTimeout(() => {
        settle(() => reject(new Error('Monochrome playback check timed out')));
      }, CHALLENGE_TIMEOUT_MS);

      const onMessage = (event: MessageEvent) => {
        if (event.origin !== 'https://monochrome.st') {
          return;
        }
        const data = event.data as {
          type?: string;
          state?: string;
          token?: unknown;
        } | null;
        if (!data || data.type !== 'monochrome-challenge') {
          return;
        }
        if (
          data.state === 'done' &&
          typeof data.token === 'string' &&
          data.token
        ) {
          settle(() => resolve(data.token as string));
        } else if (data.state === 'error') {
          if (retries < 2) {
            retries += 1;
            statusEl.textContent = 'The check did not load. Retrying…';
            frame.src = 'https://monochrome.st/challenge';
          } else {
            settle(() =>
              reject(new Error('Monochrome playback check could not load')),
            );
          }
        } else if (data.state === 'interactive') {
          statusEl.textContent = 'Complete the check below to continue.';
        }
      };

      cancelEl.addEventListener('click', () => {
        settle(() =>
          reject(new Error('Monochrome playback check was cancelled')),
        );
      });
      if (!document.body) {
        settle(() =>
          reject(new Error('Monochrome playback check is unavailable')),
        );
        return;
      }
      window.addEventListener('message', onMessage);
      document.body.appendChild(overlay);
    });
  }

  async #createSession(): Promise<MonochromeSession | null> {
    const token = await this.#challengeToken();
    const { status, body } = await this.#fetchJson('/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    if (status < 200 || status >= 300) {
      throw new Error(
        status === 403
          ? 'Monochrome rejected the playback check; try again'
          : `Monochrome session request failed (${status})`,
      );
    }
    const payload = body as { session?: unknown; expires?: unknown } | null;
    const session = typeof payload?.session === 'string' ? payload.session : '';
    const nowSeconds = Math.floor(Date.now() / 1000);
    // An empty session means the backend is not enforcing yet; recheck later.
    const expires = session
      ? Number(payload?.expires) || 0
      : nowSeconds + SESSION_RENEW_MARGIN_SECONDS + 600;
    const stored = { session, expires };
    this.#saveSession(stored);
    return stored;
  }

  async ensureSession(): Promise<MonochromeSession | null> {
    const current = this.#loadSession();
    if (this.#isFresh(current)) {
      return current;
    }
    if (this.#sessionRequest) {
      return this.#sessionRequest;
    }
    if (Date.now() - this.#lastFailureAt < FAILURE_SUPPRESSION_MS) {
      return this.#loadSession();
    }
    this.#sessionRequest = this.#createSession()
      .catch(() => {
        this.#lastFailureAt = Date.now();
        return this.#loadSession();
      })
      .finally(() => {
        this.#sessionRequest = null;
      });
    return this.#sessionRequest;
  }

  withSession(rawUrl: string): string {
    const session = this.#loadSession()?.session;
    if (!session) {
      return rawUrl;
    }
    try {
      const url = new URL(rawUrl);
      if (!PROTECTED_HOSTS.has(url.hostname)) {
        return rawUrl;
      }
      url.searchParams.set('s', session);
      return url.toString();
    } catch {
      return rawUrl;
    }
  }
}
