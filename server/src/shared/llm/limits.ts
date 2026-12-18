/** Per request, not per call: with the default 3 attempts a stuck provider costs about 2.5 minutes. */
export const LLM_REQUEST_TIMEOUT_MS = 45000
export const LLM_DEFAULT_ATTEMPTS = 3
export const LLM_DEFAULT_MAX_TOKENS = 2048
