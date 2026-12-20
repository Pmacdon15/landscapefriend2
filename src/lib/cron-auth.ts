import { createHash, timingSafeEqual } from "node:crypto";

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`. Outside production
 * the check is skipped so the endpoints can be hit locally.
 *
 * A missing secret must never authorize: without the explicit check,
 * `Bearer undefined` would match an unset CRON_SECRET.
 *
 * Both values are hashed to the same length and compared in constant time,
 * so response timing doesn't reveal how much of the secret matched.
 */
export function isAuthorizedCronRequest(request: Request): boolean {
  if (process.env.NODE_ENV !== "production") return true;

  const secret = process.env.CRON_SECRET;
  if (!secret) return false;

  const provided = request.headers.get("authorization") ?? "";
  return timingSafeEqual(digest(provided), digest(`Bearer ${secret}`));
}
