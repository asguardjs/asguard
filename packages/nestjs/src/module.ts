import type { DynamicModule, Provider } from "@nestjs/common";
import {
  createAsguardWiring,
  type AsguardOptions,
  type AsguardWiringResult,
} from "@triptip-org/asguard";
import { adminContextProvider } from "./admin-context";
import { TopicGuardService } from "./service";
import { ASGUARD_ADMIN, ASGUARD_OPTIONS, ASGUARD_WIRING } from "./tokens";

/** What `forRoot`/`forRootAsync` take: the umbrella's options plus the module's two own fields. */
export interface AsguardModuleOptions extends Omit<AsguardOptions, "logger"> {
  /** Logger for verdicts and fail-open notices. Defaults to console. */
  logger?: AsguardOptions["logger"];
  /** The registry: `check`'s agent must be one of these when set, and `status` lists exactly
   * them. Absent → any agent passes. */
  agents?: string[];
  /** Refusal copy for the consumer's own synthesis. Defaults to the shipped neutral pair. */
  copy?: { redirect: string; block: string };
}

/** Drops the two module-only fields, so `createAsguardWiring` receives what the umbrella knows. */
function umbrellaOptions(options: AsguardModuleOptions): AsguardOptions {
  const { agents: _agents, copy: _copy, ...rest } = options;
  return { ...rest, logger: rest.logger ?? console };
}

/** `ASGUARD_OPTIONS` → `ASGUARD_WIRING`. Nest awaits async providers at init, so the cascade is
 * armed (seed included) by the time `compile()`/`init()` returns — and a seed rejection is a
 * real boot error, never a fire-and-forget unhandled rejection. */
function wiringProvider(): Provider {
  return {
    provide: ASGUARD_WIRING,
    inject: [ASGUARD_OPTIONS],
    useFactory: (options: AsguardModuleOptions): Promise<AsguardWiringResult> =>
      createAsguardWiring(umbrellaOptions(options)),
  };
}

/** Everything the consumer's injector can reach. The tokens are exported because the opt-in
 * controllers inject them and live in the consumer's module — Nest resolves foreign controllers
 * against the dynamic module's `exports` only; a private token is a boot crash. */
const EXPORTS = [TopicGuardService, ASGUARD_OPTIONS, ASGUARD_WIRING, ASGUARD_ADMIN];

/** The NestJS front door over the umbrella: options → wiring → the admin projection → service.
 * Zero routes registered. */
export class AsguardModule {
  static forRoot(options: AsguardModuleOptions): DynamicModule {
    return {
      module: AsguardModule,
      // No `controllers` key, ever: the operator surfaces are opt-in, registered behind the
      // consumer's own auth.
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
        // the consumer's factory runs first: by the time the wiring factory below runs, the
        // options are plain data, the same shape `forRoot` passes statically.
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
