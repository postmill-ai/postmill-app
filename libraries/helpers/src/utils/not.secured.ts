export interface NotSecuredEnv {
  NODE_ENV?: string;
  NOT_SECURED?: string;
  CONFIG_CHECK_STRICT?: string;
}

/**
 * NOT_SECURED is a development-only toggle. A stray production value must never
 * relax transport, cookie, credential, or configuration-boot hardening.
 */
export const isNotSecuredDev = ({
  NODE_ENV,
  NOT_SECURED,
}: NotSecuredEnv): boolean =>
  !!NOT_SECURED && NODE_ENV === 'development';

/**
 * Fatal configuration issues stop a production boot. CONFIG_CHECK_STRICT extends
 * that to every environment; NOT_SECURED never bypasses a production exit.
 */
export const shouldFailFastOnFatalConfiguration = ({
  CONFIG_CHECK_STRICT,
  NODE_ENV,
  NOT_SECURED,
}: NotSecuredEnv): boolean =>
  !!CONFIG_CHECK_STRICT ||
  (NODE_ENV === 'production' && !isNotSecuredDev({ NODE_ENV, NOT_SECURED }));
