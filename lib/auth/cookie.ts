/**
 * Name of the session cookie. Shared by the auth routes that set it and the
 * middleware that reads it, so the two can never disagree. Edge-safe: no
 * Node-only imports.
 */
export const AUTH_COOKIE_NAME = process.env.AUTH_TOKEN_NAME || "auth-token";
