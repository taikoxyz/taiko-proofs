import { Controller, Get, Post, UseGuards } from "@nestjs/common";
import { IndexerService } from "./indexer.service";
import { CronAuthGuard } from "./cron-auth.guard";

@Controller("admin")
@UseGuards(CronAuthGuard)
export class IndexerController {
  constructor(private readonly indexer: IndexerService) {}

  @Post("index")
  async index() {
    return this.indexer.runIndexing();
  }

  @Get("index")
  async indexGet() {
    return this.indexer.runIndexing();
  }
}
