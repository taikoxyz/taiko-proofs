import {
  currentVercelOidcToken,
  jwtExpiryMs,
  rememberVercelOidcToken,
  resetVercelOidcTokenForTests
} from "../src/database/vercel-oidc-token";

const NOW = 1_800_000_000_000;

function jwt(expSeconds: number, tag = "x"): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "RS256" })}.${encode({ exp: expSeconds, tag })}.sig`;
}

const inHours = (hours: number) => Math.floor(NOW / 1000) + hours * 3600;

describe("vercel OIDC token store", () => {
  afterEach(() => resetVercelOidcTokenForTests());

  it("reads exp from a JWT and rejects malformed tokens", () => {
    expect(jwtExpiryMs(jwt(123))).toBe(123_000);
    expect(jwtExpiryMs("not-a-jwt")).toBeNull();
    expect(jwtExpiryMs("a.%%%.c")).toBeNull();
  });

  it("takes the newest valid arrival", () => {
    rememberVercelOidcToken(jwt(inHours(2), "first"), NOW);
    const second = jwt(inHours(1), "second");
    rememberVercelOidcToken(second, NOW);
    expect(currentVercelOidcToken({}, NOW)).toBe(second);
  });

  it("refuses an implausibly long-lived token so it cannot pin itself", () => {
    const real = jwt(inHours(2), "real");
    rememberVercelOidcToken(real, NOW);
    rememberVercelOidcToken(jwt(inHours(24 * 365), "bogus"), NOW);
    expect(currentVercelOidcToken({}, NOW)).toBe(real);
  });

  it("ignores missing, blank, malformed and already-expired headers", () => {
    const good = jwt(inHours(2));
    rememberVercelOidcToken(good, NOW);
    rememberVercelOidcToken(undefined, NOW);
    rememberVercelOidcToken("  ", NOW);
    rememberVercelOidcToken("garbage", NOW);
    rememberVercelOidcToken(jwt(inHours(-1)), NOW);
    expect(currentVercelOidcToken({}, NOW)).toBe(good);
  });

  it("takes the first value of a repeated header", () => {
    const first = jwt(inHours(2), "a");
    rememberVercelOidcToken([first, jwt(inHours(2), "b")], NOW);
    expect(currentVercelOidcToken({}, NOW)).toBe(first);
  });

  it("falls back to VERCEL_OIDC_TOKEN when no header was seen", () => {
    expect(currentVercelOidcToken({ VERCEL_OIDC_TOKEN: "from-env" }, NOW)).toBe("from-env");
  });

  it("does not hand out a stored token that is about to expire", () => {
    rememberVercelOidcToken(jwt(inHours(1)), NOW);
    const later = NOW + 3600_000 - 30_000;
    expect(() => currentVercelOidcToken({}, later)).toThrow(/expired/);
    expect(currentVercelOidcToken({ VERCEL_OIDC_TOKEN: "from-env" }, later)).toBe("from-env");
  });

  it("throws when there is no token at all", () => {
    expect(() => currentVercelOidcToken({}, NOW)).toThrow(/No Vercel OIDC token/);
  });
});
