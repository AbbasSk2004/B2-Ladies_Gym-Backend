import { Global, Module } from '@nestjs/common';
import { APP_CONFIG, loadConfiguration, type AppConfig } from './app-config';

/**
 * Makes the validated configuration available everywhere as a typed value.
 *
 * `loadConfiguration()` throws on a missing or malformed variable, so a
 * misconfigured deployment fails at boot rather than mid-request.
 */
@Global()
@Module({
  providers: [
    {
      provide: APP_CONFIG,
      useFactory: (): AppConfig => loadConfiguration(),
    },
  ],
  exports: [APP_CONFIG],
})
export class AppConfigModule {}
