// Browsers drop tabs and newlines from a URL, so a control character could change where it goes.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Hosts of the payment provider's hosted checkout pages. The provider is not chosen yet (Q-7), so
 * the list is empty and only a path of this site is accepted, which is what the mock provider uses.
 * TODO(M1-44): add the chosen provider's checkout host when task 31 lands.
 */
export const CHECKOUT_HOSTS: readonly string[] = [];

/**
 * The address the browser may be sent to for a hosted checkout (CMS-FIN-02, SEC-05). The API
 * builds it, but a wrong or tampered answer must not send a student to a look-alike page: only an
 * `https:` page on a listed provider host, with no user name or password in it, or a path of this
 * site. Anything else gives `undefined` and the screen refuses to go.
 */
export function checkoutTarget(
  url: string,
  hosts: readonly string[] = CHECKOUT_HOSTS,
): string | undefined {
  if (url === '' || CONTROL.test(url) || url.trim() !== url) return undefined;
  if (/^\/(?![/\\])/.test(url)) return url;
  try {
    const parsed = new URL(url);
    const clean = parsed.protocol === 'https:' && !parsed.username && !parsed.password;
    return clean && hosts.includes(parsed.hostname) ? url : undefined;
  } catch {
    return undefined;
  }
}

/** A checkout session id from the return address: short, and letters, digits, `_` and `-` only. */
export const isCheckoutSessionId = (id: string): boolean => /^[A-Za-z0-9_-]{1,64}$/.test(id);
