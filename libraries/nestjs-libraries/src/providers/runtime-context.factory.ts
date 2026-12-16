import { Inject, Injectable } from '@nestjs/common';
import {
  ProviderRuntimeContext,
  EncryptionPort,
  SafeFetchPort,
  SsrfSafeLookup,
  LoggerPort,
  RedisPort,
  TelemetryPort,
} from '@postmill-ai/provider-kernel';

export interface ProviderPorts {
  encryption: EncryptionPort;
  fetch: SafeFetchPort;
  ssrfSafeLookup: SsrfSafeLookup;
  logger: LoggerPort;
  telemetry: TelemetryPort;
  redis?: RedisPort;
}

@Injectable()
export class RuntimeContextFactory {
  constructor(
    @Inject('ProviderPorts')
    private readonly _ports: ProviderPorts,
  ) {}

  build(options: {
    credentials?: Record<string, string>;
    orgId?: string;
    extras?: Record<string, unknown>;
  }): ProviderRuntimeContext {
    return {
      credentials: options.credentials ?? {},
      encryption: this._ports.encryption,
      fetch: this._ports.fetch,
      ssrfSafeLookup: this._ports.ssrfSafeLookup,
      logger: this._ports.logger,
      telemetry: this._ports.telemetry,
      redis: this._ports.redis,
      orgId: options.orgId,
      extras: options.extras,
    };
  }
}
