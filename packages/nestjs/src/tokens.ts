/**
 * The module's two injection tokens. They are plain strings (not class tokens) because what
 * they carry is a value and an armed wiring, not a type: `ASGUARD_OPTIONS` is the module
 * options (`forRoot`'s value or `forRootAsync`'s awaited factory result), and `ASGUARD_WIRING`
 * is `createAsguardWiring`'s result — the awaited async factory provider everything else reads.
 */
export const ASGUARD_OPTIONS = "ASGUARD_OPTIONS";
export const ASGUARD_WIRING = "ASGUARD_WIRING";
