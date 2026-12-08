import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { jwtVerify } from "jose";

const DEV_FALLBACK_SECRET = "dev-only-insecure-jwt-secret";
const JWT_EXPIRES_IN = "7d";

let warnedAboutDevSecret = false;

/**
 * Resolve the JWT signing secret. In production a missing or placeholder
 * secret is a hard error: anyone could otherwise forge session tokens.
 * Checked lazily (not at import) so `next build` works without secrets.
 */
function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  const isPlaceholder =
    !secret || secret === "your-secret-key-change-in-production";

  if (!isPlaceholder) return secret!;

  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "[Auth] JWT_SECRET must be set to a strong random value in production."
    );
  }
  if (!warnedAboutDevSecret) {
    warnedAboutDevSecret = true;
    console.warn(
      "[Auth] JWT_SECRET is not set; using an insecure development secret."
    );
  }
  return DEV_FALLBACK_SECRET;
}

// Convert JWT secret to Uint8Array for jose (Edge Runtime compatible)
function getJwtSecretKey(): Uint8Array {
  return new TextEncoder().encode(getJwtSecret());
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(
  password: string,
  hash: string
): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function generateToken(userId: number, email: string): string {
  return jwt.sign({ userId, email }, getJwtSecret(), {
    expiresIn: JWT_EXPIRES_IN,
  });
}

export function verifyToken(
  token: string
): { userId: number; email: string } | null {
  const secret = getJwtSecret();
  try {
    const decoded = jwt.verify(token, secret) as {
      userId: number;
      email: string;
    };
    return decoded;
  } catch (error) {
    // Log error for debugging (remove in production)
    if (process.env.NODE_ENV !== "production") {
      console.error(
        "[Auth] Token verification failed:",
        error instanceof Error ? error.message : "Unknown error"
      );
    }
    return null;
  }
}

/**
 * Verify token in Edge Runtime (for middleware)
 * Uses jose library which is compatible with Edge Runtime
 */
export async function verifyTokenEdge(
  token: string
): Promise<{ userId: number; email: string } | null> {
  const secretKey = getJwtSecretKey();
  try {
    const { payload } = await jwtVerify(token, secretKey);

    return {
      userId: payload.userId as number,
      email: payload.email as string,
    };
  } catch (error) {
    // Log error for debugging (remove in production)
    if (process.env.NODE_ENV !== "production") {
      console.error(
        "[Auth] Token verification failed (Edge):",
        error instanceof Error ? error.message : "Unknown error"
      );
    }
    return null;
  }
}

export function getTokenFromRequest(request: Request): string | null {
  const authHeader = request.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.substring(7);
  }
  return null;
}
