import type { VercelRequest, VercelResponse } from "@vercel/node";
import { optionalEnv, requireEnv } from "./_env.js";

const ALLOWED_ORIGINS = [
  "http://localhost:5173", // Vite dev server
  "http://localhost:4173", // Vite preview
  process.env.PRODUCTION_URL // e.g. "https://pt-scheduler.vercel.app"
].filter(Boolean) as string[];

/**
 * Handle CORS headers for API endpoints.
 * Call at the top of every handler: `if (cors(req, res)) return;`
 *
 * @returns true if this was a preflight request (handler should return early)
 */
export function cors(req: VercelRequest, res: VercelResponse): boolean {
  const origin = req.headers.origin ?? "";

  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }

  res.setHeader("Access-Control-Allow-Methods", "POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Credentials", "true");

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return true;
  }

  return false;
}

/**
 * Validate that the request method is POST.
 * @returns true if method is invalid (handler should return early)
 */
export function requirePost(req: VercelRequest, res: VercelResponse): boolean {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed", code: "METHOD_NOT_ALLOWED" });
    return true;
  }
  return false;
}

// Tokens already checked by this server instance, with when to check again.
const verifiedTokens = new Map<string, number>();
const RECHECK_MS = 10 * 60_000;

/**
 * Require a Google access token that was issued to this app, so strangers
 * can't spend the OpenAI and Google Maps budget. If ALLOWED_GOOGLE_EMAILS is
 * set (comma-separated), only those accounts get through.
 * @returns true if the request was rejected (handler should return early)
 */
export async function requireSignedIn(req: VercelRequest, res: VercelResponse): Promise<boolean> {
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
  const reject = (status: number, error: string, code: string): true => {
    res.status(status).json({ error, code });
    return true;
  };

  if (!token) return reject(401, "Sign in to Google first", "NOT_SIGNED_IN");
  if ((verifiedTokens.get(token) ?? 0) > Date.now()) return false;

  try {
    const clientId = requireEnv("VITE_GOOGLE_CLIENT_ID").trim();
    const signal = AbortSignal.timeout(8_000);
    const infoRes = await fetch("https://oauth2.googleapis.com/tokeninfo", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ access_token: token }).toString(),
      signal
    });
    if (infoRes.status >= 500) throw new Error(`tokeninfo ${infoRes.status}`);
    const info = (await infoRes.json()) as { aud?: string; expires_in?: string | number };
    const expiresInMs = Number(info.expires_in) * 1000;
    if (!infoRes.ok || info.aud !== clientId || !(expiresInMs > 0)) {
      return reject(401, "Google sign-in expired. Sign in again.", "NOT_SIGNED_IN");
    }

    const allowed = optionalEnv("ALLOWED_GOOGLE_EMAILS", "")
      .toLowerCase()
      .split(",")
      .map((email) => email.trim())
      .filter(Boolean);
    if (allowed.length > 0) {
      // The app only asks for Calendar and Sheets access; the primary
      // calendar's ID is the account's email address.
      const calRes = await fetch("https://www.googleapis.com/calendar/v3/calendars/primary", {
        headers: { Authorization: `Bearer ${token}` },
        signal
      });
      if (!calRes.ok) throw new Error(`primary calendar ${calRes.status}`);
      const { id } = (await calRes.json()) as { id?: string };
      if (!id || !allowed.includes(id.toLowerCase())) {
        return reject(403, "This Google account can't use this app", "NOT_ALLOWED");
      }
    }

    for (const [key, until] of verifiedTokens) {
      if (until <= Date.now()) verifiedTokens.delete(key);
    }
    verifiedTokens.set(token, Date.now() + Math.min(expiresInMs, RECHECK_MS));
    return false;
  } catch (err) {
    console.error("Sign-in check failed:", err instanceof Error ? err.message : "unknown error");
    return reject(503, "Couldn't check your Google sign-in. Try again.", "AUTH_CHECK_FAILED");
  }
}
