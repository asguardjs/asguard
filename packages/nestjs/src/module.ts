import type { DynamicModule, Provider } from "@nestjs/common";
import {
  createAsguardWiring,
  type AsguardOptions,
  type AsguardWiringResult,
} from "@triptip-org/asguard";
import { adminContextProvider } from "./admin-context";
import { TopicGuardService } from "./service";
import { ASGUARD_ADMIN, ASGUARD_OPTIONS, ASGUARD_WIRING } from "./tokens";

/**
 * What `forRoot`/`forRootAsync` take: the umbrella's options verbatim (minus `logger`, which
 * gains a console default here) plus the module's two own fields.
 */
export interface AsguardModuleOptions extends Omit<AsguardOptions, "logger"> {
  /** Logger for verdicts and fail-open notices. Defaults to console. */
  logger?: AsguardOptions["logger"];
  /**
   * The registry: `check`'s agent must be one of these when set (loud rejection otherwise),
   * and `status` lists exactly them. Absent → any agent passes and `status` lists nothing.
   */
  agents?: string[];
  /** Refusal copy for the consumer's own synthesis. Defaults to the shipped neutral pair. */
  copy?: { redirect: string; block: string };
}

/**
 * The module's two fields that are NOT umbrella options — they describe the service (the
 * registry it validates against, the copy it exposes), so they are dropped before the umbrella
 * call: `createAsguardWiring` receives exactly what the umbrella knows about.
 */
function umbrellaOptions(options: AsguardModuleOptions): AsguardOptions {
  const { agents: _agents, copy: _copy, ...rest } = options;
  return { ...rest, logger: rest.logger ?? console };
}

/**
 * `ASGUARD_OPTIONS` → `ASGUARD_WIRING`, the one hop this module adds over the umbrella. The
 * factory is async and Nest awaits async providers while instantiating the module, so the
 * cascade is armed (incremental seed included) by the time `compile()`/`init()` returns — and
 * a seed rejection is a real boot error, never a fire-and-forget unhandled rejection.
 */
function wiringProvider(): Provider {
  return {
    provide: ASGUARD_WIRING,
    inject: [ASGUARD_OPTIONS],
    useFactory: (options: AsguardModuleOptions): Promise<AsguardWiringResult> =>
      createAsguardWiring(umbrellaOptions(options)),
  };
}

/**
 * Everything the consumer's own injector can reach: the service AND the three tokens. The
 * tokens have to be exported because the opt-in controllers (`GuardAdminController`, the plan-9
 * admin controllers) inject them and live in the CONSUMER's module — Nest resolves a foreign
 * module's controllers against its `exports` array only, so a token that stays private here is
 * a boot crash ("Nest can't resolve dependencies of the …Controller (…, ?)") for exactly
 * the registration the README documents.
 */
const EXPORTS = [TopicGuardService, ASGUARD_OPTIONS, ASGUARD_WIRING, ASGUARD_ADMIN];

/**
 * The NestJS front door over the umbrella. `forRoot` passes a literal options object;
 * `forRootAsync` lets the consumer build it from injected providers (the ConfigService
 * discipline — never `process.env` inside a module). Both build the SAME provider chain:
 * options → wiring → the `ASGUARD_ADMIN` projection → `TopicGuardService`, and both register
 * zero routes.
 */
export class AsguardModule {
  static forRoot(options: AsguardModuleOptions): DynamicModule {
    return {
      module: AsguardModule,
      // No `controllers` key, ever — this module ships no endpoint. The operator surfaces are
      // an opt-in controller the consumer registers behind THEIR auth: add `GuardAdminController`
      // (exported from this package) to your own module's `controllers` array.
      providers: [
        { provide: ASGUARD_OPTIONS, useValue: options },
        wiringProvider(),
        adminContextProvider(),
        TopicGuardService,
      ],
      exports: EXPORTS,
    };
  }

  static forRootAsync(asyncOpts: {
    imports?: any[];
    inject?: any[];
    useFactory: (...args: any[]) => AsguardModuleOptions | Promise<AsguardModuleOptions>;
  }): DynamicModule {
    return {
      module: AsguardModule,
      imports: asyncOpts.imports,
      providers: [
        // the consumer's factory produces the options: its own `inject`s are resolved by Nest
        // first and the returned promise is awaited, so by the time the wiring factory below
        // runs, the options are plain data — the same shape `forRoot` passes statically.
        {
          provide: ASGUARD_OPTIONS,
          inject: asyncOpts.inject ?? [],
          useFactory: asyncOpts.useFactory,
        },
        wiringProvider(),
        adminContextProvider(),
        TopicGuardService,
      ],
      exports: EXPORTS,
    };
  }
}
