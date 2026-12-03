import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@earendil-works/pi-coding-agent": "/Users/nicobailon/Documents/development/pi-mono/packages/coding-agent/src/index.ts",
      "@earendil-works/pi-tui": "/Users/nicobailon/Documents/development/pi-mono/packages/tui/src/index.ts",
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    clearMocks: true,
    restoreMocks: true,
  },
});
