const enabledValues = new Set(['1', 'true', 'yes', 'on']);
const disabledValues = new Set(['0', 'false', 'no', 'off']);

export function useSecureCookies(): boolean {
  const configured = (process.env.SESSION_COOKIE_SECURE ?? process.env.COOKIE_SECURE ?? '')
    .trim()
    .toLowerCase();

  if (enabledValues.has(configured)) return true;
  if (disabledValues.has(configured)) return false;

  return process.env.NODE_ENV === 'production';
}
