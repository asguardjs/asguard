import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  // The sibling packages run plain; this one's tests need the decorator flags (`@Inject` is a
  // parameter decorator). Vite 8 transforms through oxc, which reads a tsconfig by PATH — and
  // `test/` is only in tsconfig.test.json, so file discovery would land on nothing. Naming
  // tsconfig.json (src's, which carries the flags) here is the explicit pin.
  tsconfig: "./tsconfig.json",
  test: {
    include: ["test/**/*.test.ts"],
  },
  resolve: {
    alias: [
      // The umbrella ships CJS, and a CJS module reaches its `require`s outside vitest's mock
      // registry — so aliasing the specifier to the umbrella's ESM source is what makes the
      // vendor/pg mocks in test/module.test.ts land. (Inlining the dist is not enough: a CJS
      // module still resolves its own imports natively, and the tests would call real Gemini.)
      // Test-only: the build still resolves the specifier to dist.
      {
        find: /^@triptip-org\/asguard$/,
        replacement: path.resolve(here, "../asguard/src/index.ts"),
      },
    ],
  },
});
