/** The refresh token itself is the problem; any other failure is ours and stays a 5xx. */
export class InvalidRefreshTokenError extends Error {}
