import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    server: {
      deps: {
        // Preserve native module loading for the temporary config fixtures.
        external: [/[/\\]crapload config /],
      },
    },
  },
});
