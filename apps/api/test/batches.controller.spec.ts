import { BadRequestException } from "@nestjs/common";
import { BatchesController } from "../src/batches/batches.controller";
import { BatchesService } from "../src/batches/batches.service";

describe("BatchesController batchId validation", () => {
  const getBatch = jest.fn().mockResolvedValue({});
  const getLegacyBatch = jest.fn().mockResolvedValue({});
  const controller = new BatchesController({
    getBatch,
    getLegacyBatch
  } as unknown as BatchesService);

  it("accepts the largest BIGINT id", async () => {
    await controller.getBatch("9223372036854775807");
    expect(getLegacyBatch).toHaveBeenCalledWith("9223372036854775807");
  });

  it.each(["9223372036854775808", "12345678901234567890", "1".repeat(200), "-1", "1e3", ""])(
    "rejects %p with a 400 instead of reaching the database",
    async (batchId) => {
      await expect(controller.getBatch(batchId)).rejects.toBeInstanceOf(BadRequestException);
      await expect(controller.getBatchByProtocol("shasta", batchId)).rejects.toBeInstanceOf(
        BadRequestException
      );
    }
  );
});
