// The Vercel OIDC token arrives on every function invocation in the x-vercel-oidc-token
// header and expires after a few hours, so it cannot be read once at cold start. The
// Cloud SQL connector refreshes its credentials in the background, outside any request,
// so we keep the freshest valid token seen and hand that out. Locally (`vercel env pull`)
// the token is in VERCEL_OIDC_TOKEN instead.
//
// The token is not verified here (Google STS verifies it). We only read `exp` to skip
// expired or malformed values and to refuse implausibly long-lived ones, so a bogus header
// can never pin itself as "the freshest" token: the newest acceptable arrival always wins.

const EXPIRY_MARGIN_MS = 60_000;
// Vercel function tokens live at most two hours; anything far beyond that is not one.
const MAX_LIFETIME_MS = 4 * 3600_000;

interface StoredToken {
  readonly token: string;
  readonly expiresAtMs: number;
}

let latest: StoredToken | undefined;

export function jwtExpiryMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

export function rememberVercelOidcToken(
  header: string | string[] | undefined,
  nowMs: number = Date.now()
): void {
  const value = Array.isArray(header) ? header[0] : header;
  const token = value?.trim();
  if (!token) {
    return;
  }
  const expiresAtMs = jwtExpiryMs(token);
  if (expiresAtMs === null || expiresAtMs <= nowMs || expiresAtMs > nowMs + MAX_LIFETIME_MS) {
    return;
  }
  latest = { token, expiresAtMs };
}

export function currentVercelOidcToken(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now()
): string {
  if (latest && latest.expiresAtMs - EXPIRY_MARGIN_MS > nowMs) {
    return latest.token;
  }
  const fromEnv = env.VERCEL_OIDC_TOKEN?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  throw new Error(
    latest
      ? "Vercel OIDC token expired and no newer request has arrived yet"
      : "No Vercel OIDC token: expected the x-vercel-oidc-token request header or VERCEL_OIDC_TOKEN"
  );
}

export function resetVercelOidcTokenForTests(): void {
  latest = undefined;
}
