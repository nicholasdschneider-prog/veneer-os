import type { Request } from 'express';
import type { IdentityResolver } from '../../identity/cloudflareAccess.js';

/**
 * Which requests the gateway is running as the owner. Keyed by the request
 * object itself, so nothing a client sends can put a request in here.
 */
const asOwner = new WeakMap<object, string>();

/** Request headers the app's routes may see from James. Identity, cookie and agent-token headers never pass. */
const PASS_HEADERS = new Set(['content-type', 'content-length', 'accept', 'accept-encoding', 'if-none-match', 'range', 'user-agent', 'host', 'connection', 'transfer-encoding']);

export function actAsOwner(req: Request, email: string): void {
  for (const name of Object.keys(req.headers)) if (!PASS_HEADERS.has(name)) delete req.headers[name];
  asOwner.set(req, email);
}

/** The app's identity resolver with the gateway's own requests answered first. */
export function withGatewayIdentity(resolve: IdentityResolver): IdentityResolver {
  return async (req) => {
    const email = asOwner.get(req);
    return email ? { email } : resolve(req);
  };
}
