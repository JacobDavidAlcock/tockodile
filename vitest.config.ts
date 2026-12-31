import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  // GitHub issues App keys in PKCS#1, so test with the same format.
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});

export default defineConfig({
  test: { include: ["test/**/*.test.ts"] },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          GITHUB_APP_ID: "123",
          GITHUB_APP_SLUG: "tockodile",
          GITHUB_PRIVATE_KEY: privateKey,
          GITHUB_WEBHOOK_SECRET: "webhook-secret",
          GITHUB_CLIENT_ID: "client",
          GITHUB_CLIENT_SECRET: "client-secret",
          RESEND_API_KEY: "resend-key",
          MARKETPLACE_WEBHOOK_SECRET: "marketplace-secret",
          OPS_WEBHOOK_URL: "https://discord.com/api/webhooks/ops",
          NOT_COUNTED: "4242,4343",
          SESSION_SECRET: "0123456789abcdef0123456789abcdef",
        },
      },
    }),
  ],
});
