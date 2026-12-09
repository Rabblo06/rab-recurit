/**
 * The shell's cookie/storage notice (rab-front shell/CookieNotice.tsx) is a fixed panel at the bottom-left that stays
 * until it is acknowledged once per browser, and it sits over the sidebar's account menu and, on a phone-sized screen,
 * over drawer footers. Every e2e browser context starts as a returning user who has already acknowledged it, so specs
 * about other features do not each have to dismiss it first; the notice itself is covered by its own unit spec.
 * The key and value must match CookieNotice.tsx.
 */
export const COOKIE_NOTICE_KEY = 'crewflow.cookie-notice.v1';

export function cookieNoticeAcknowledged(...origins: string[]) {
  return {
    cookies: [],
    origins: origins.map((origin) => ({ origin, localStorage: [{ name: COOKIE_NOTICE_KEY, value: 'acknowledged' }] })),
  };
}
