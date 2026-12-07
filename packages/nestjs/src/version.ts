/**
 * The package's own version — the same number `packages/nestjs/package.json` carries. One
 * number maintained in two places on purpose: the build is plain `tsc` (no codegen step to
 * read the package.json into the output), so the constant is the doc's inlet and the package
 * manifest is the release's. `openapi.test.ts` holds the pair together — it reads the
 * manifest live and fails the suite when the two disagree — and `buildAsguardOpenAPIDocument`
 * stamps the constant as `info.version`, so a version bump that misses this file cannot
 * ship a document that claims an older release than the code it documents.
 */
export const ASGUARD_NESTJS_VERSION = "0.1.1";
