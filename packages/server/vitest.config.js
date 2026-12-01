import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: './wrangler.toml' },
    // ENCODE_API_KEY is empty so a key in a local .dev.vars cannot turn the ENCODE clone on here;
    // the clone tests pass their own.
    miniflare: { bindings: { SESSION_HMAC_SECRET: 'test-session-hmac-secret', ENCODE_API_KEY: '' } },
  })],
  test: {
    name: 'server',
    include: ['test/**/*.test.js'],
  },
});
