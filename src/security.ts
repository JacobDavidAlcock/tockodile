/** Sent with every reply. public/_headers has the same list, for pages that are served before the Worker runs. */
export const SECURITY: Record<string, string> = {
  "strict-transport-security": "max-age=31536000",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
  "cross-origin-opener-policy": "same-origin",
};

/** Adds the security headers that a reply doesn't already have. */
export function secure(response: Response): Response {
  const headers = new Headers(response.headers);
  const add = (name: string, value: string) => headers.has(name) || headers.set(name, value);
  for (const [name, value] of Object.entries(SECURITY)) add(name, value);
  // Pages bring their own policy. Anything else has no reason to load or run a thing.
  add("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
  if (response.status === 429) add("retry-after", "60");
  if (response.status >= 400) add("cache-control", "no-store");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
