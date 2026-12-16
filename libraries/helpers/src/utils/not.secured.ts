export interface NotSecuredEnv {
  NODE_ENV?: string;
  NOT_SECURED?: string;
  CONFIG_CHECK_STRICT?: string;
}

/**
 * Parse an environment flag. Only explicit true-ish spellings enable it; values
 * such as 'false' or '0' disable it instead of relying on JavaScript truthiness.
 */
const isEnvFlagEnabled = (value?: string): boolean => {
  const normalized = value?.trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
};

/**
 * NOT_SECURED is a development-only toggle. A stray production value must never
 * relax transport, cookie, credential, or configuration-boot hardening.
 */
export const isNotSecuredDev = ({
  NODE_ENV,
  NOT_SECURED,
}: NotSecuredEnv): boolean =>
  NODE_ENV === 'development' && isEnvFlagEnabled(NOT_SECURED);

/**
 * Fatal configuration issues stop a production boot. CONFIG_CHECK_STRICT extends
 * that to every environment. NOT_SECURED plays no part: it never bypasses the exit.
 */
export const shouldFailFastOnFatalConfiguration = ({
  CONFIG_CHECK_STRICT,
  NODE_ENV,
}: NotSecuredEnv): boolean =>
  isEnvFlagEnabled(CONFIG_CHECK_STRICT) || NODE_ENV === 'production';
