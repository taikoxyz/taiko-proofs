import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException
} from "@nestjs/common";
import { createHash, timingSafeEqual } from "crypto";
import type { Request } from "express";
import { AppConfigService } from "../config/app-config.service";

const BEARER_PREFIX = "Bearer ";

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Protects the indexer trigger. Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`
 * when CRON_SECRET is set on the project. Fails closed: if CRON_SECRET is not configured,
 * every request is rejected (use `pnpm --filter @taikoproofs/api indexer` for local runs).
 */
@Injectable()
export class CronAuthGuard implements CanActivate {
  private readonly logger = new Logger(CronAuthGuard.name);

  constructor(private readonly config: AppConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const secret = this.config.cronSecret;
    if (!secret) {
      this.logger.warn("CRON_SECRET is not set; rejecting indexer trigger.");
      throw new UnauthorizedException();
    }

    const request = context.switchToHttp().getRequest<Request>();
    const header = request.headers.authorization;
    if (typeof header !== "string" || !header.startsWith(BEARER_PREFIX)) {
      throw new UnauthorizedException();
    }

    const provided = header.slice(BEARER_PREFIX.length);
    // Compare fixed-length digests so neither length nor content leaks through timing.
    if (!timingSafeEqual(digest(provided), digest(secret))) {
      throw new UnauthorizedException();
    }

    return true;
  }
}
