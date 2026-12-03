import { BadRequestException, Controller, Get, Param, Query } from "@nestjs/common";
import { BatchesService } from "./batches.service";
import { BatchesQueryDto } from "./batches.dto";
import { BatchProtocol } from "@taikoproofs/shared";

// Up to 19 digits fits a Postgres BIGINT; longer ids would surface as a 500 from Prisma.
const BATCH_ID_PATTERN = /^[0-9]{1,19}$/;
const MAX_BIGINT = 9223372036854775807n;

@Controller("batches")
export class BatchesController {
  constructor(private readonly batches: BatchesService) {}

  @Get()
  async list(@Query() query: BatchesQueryDto) {
    return this.batches.listBatches(query);
  }

  @Get(":protocol/:batchId")
  async getBatchByProtocol(
    @Param("protocol") protocol: string,
    @Param("batchId") batchId: string
  ) {
    if (!BATCH_ID_PATTERN.test(batchId) || BigInt(batchId) > MAX_BIGINT) {
      throw new BadRequestException("batchId must be a number");
    }

    const normalized = protocol.toUpperCase();
    if (normalized !== "PACAYA" && normalized !== "SHASTA") {
      throw new BadRequestException("protocol must be pacaya or shasta");
    }

    return this.batches.getBatch(normalized as BatchProtocol, batchId);
  }

  @Get(":batchId")
  async getBatch(@Param("batchId") batchId: string) {
    if (!BATCH_ID_PATTERN.test(batchId) || BigInt(batchId) > MAX_BIGINT) {
      throw new BadRequestException("batchId must be a number");
    }

    return this.batches.getLegacyBatch(batchId);
  }
}
