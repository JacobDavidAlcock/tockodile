/** Secrets that Tockodile works without. `wrangler types` only knows about the ones that wrangler.jsonc requires. */
interface OptionalSecrets {
  /** A Discord webhook for our own monitoring channel. Without it, nothing is posted. */
  OPS_WEBHOOK_URL?: string;
  /** Without it, no emails are sent. */
  RESEND_API_KEY?: string;
  /** Without it, every GitHub Marketplace message is refused. */
  MARKETPLACE_WEBHOOK_SECRET?: string;
}
interface Env extends OptionalSecrets {}
declare namespace Cloudflare {
  interface Env extends OptionalSecrets {}
}
