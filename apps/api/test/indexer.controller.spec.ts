import { GUARDS_METADATA } from "@nestjs/common/constants";
import { IndexerController } from "../src/indexer/indexer.controller";
import { CronAuthGuard } from "../src/indexer/cron-auth.guard";

describe("IndexerController", () => {
  // /admin/index triggers RPC-heavy indexing; without this guard anyone can call it.
  it("protects every /admin route with CronAuthGuard", () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, IndexerController) as unknown[];
    expect(guards).toContain(CronAuthGuard);
  });
});
