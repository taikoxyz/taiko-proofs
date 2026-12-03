import { ExecutionContext, UnauthorizedException } from "@nestjs/common";
import { CronAuthGuard } from "../src/indexer/cron-auth.guard";
import { AppConfigService } from "../src/config/app-config.service";

function contextWithAuth(authorization?: string): ExecutionContext {
  const request = { headers: authorization === undefined ? {} : { authorization } };
  return {
    switchToHttp: () => ({ getRequest: () => request })
  } as unknown as ExecutionContext;
}

function guardWithSecret(secret: string | undefined) {
  return new CronAuthGuard({ cronSecret: secret } as AppConfigService);
}

describe("CronAuthGuard", () => {
  it("allows a request carrying the configured bearer secret", () => {
    expect(guardWithSecret("s3cret").canActivate(contextWithAuth("Bearer s3cret"))).toBe(true);
  });

  it("rejects a request without an Authorization header", () => {
    expect(() => guardWithSecret("s3cret").canActivate(contextWithAuth())).toThrow(
      UnauthorizedException
    );
  });

  it("rejects a wrong secret", () => {
    expect(() => guardWithSecret("s3cret").canActivate(contextWithAuth("Bearer nope"))).toThrow(
      UnauthorizedException
    );
  });

  it("rejects a non-bearer scheme", () => {
    expect(() => guardWithSecret("s3cret").canActivate(contextWithAuth("Basic s3cret"))).toThrow(
      UnauthorizedException
    );
  });

  it("fails closed when CRON_SECRET is not configured", () => {
    expect(() => guardWithSecret(undefined).canActivate(contextWithAuth("Bearer "))).toThrow(
      UnauthorizedException
    );
  });
});
