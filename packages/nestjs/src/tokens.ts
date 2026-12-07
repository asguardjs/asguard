/**
 * The module's injection tokens. They are plain strings (not class tokens) because what
 * they carry is a value and an armed wiring, not a type: `ASGUARD_OPTIONS` is the module
 * options (`forRoot`'s value or `forRootAsync`'s awaited factory result), `ASGUARD_WIRING`
 * is `createAsguardWiring`'s result — the awaited async factory provider everything else reads —
 * and `ASGUARD_ADMIN` is the same result projected onto the admin surface's needs (see
 * `admin-context.ts`), the token the admin controllers inject.
 */
export const ASGUARD_OPTIONS = "ASGUARD_OPTIONS";
export const ASGUARD_WIRING = "ASGUARD_WIRING";
export const ASGUARD_ADMIN = "ASGUARD_ADMIN";
