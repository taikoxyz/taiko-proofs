import { IndexerService } from "../src/indexer/indexer.service";
import { PrismaService } from "../src/prisma/prisma.service";
import { ChainService } from "../src/chain/chain.service";
import { AppConfigService } from "../src/config/app-config.service";
import { ShastaProofClassifierService } from "../src/indexer/shasta-proof-classifier.service";
import { StatsService } from "../src/stats/stats.service";

const prismaStub = {} as PrismaService;
const classifierStub = {} as ShastaProofClassifierService;
const statsStub = {} as StatsService;

describe("IndexerService", () => {
  it("uses the configured Shasta start block when present", async () => {
    const getBlock = jest.fn();
    const chainStub = {
      getClient: jest.fn().mockReturnValue({ getBlock })
    };
    const configStub = {
      shastaStartBlock: 123456,
      indexerLogRangeLimit: undefined
    };

    const service = new IndexerService(
      prismaStub,
      chainStub as unknown as ChainService,
      configStub as AppConfigService,
      classifierStub,
      statsStub
    );
    await expect(
      (
        service as unknown as { resolveStartBlock: (safeBlock: bigint) => Promise<bigint> }
      ).resolveStartBlock(999999n)
    ).resolves.toBe(123456n);
    expect(getBlock).not.toHaveBeenCalled();
  });

  it("derives the first Shasta block from the fork timestamp on a fresh database", async () => {
    const blockTimestamps = new Map<bigint, bigint>([
      [0n, 1775135600n],
      [2n, 1775135650n],
      [3n, 1775135700n],
      [4n, 1775135725n],
      [5n, 1775135750n]
    ]);
    const getBlock = jest.fn().mockImplementation(({ blockNumber }: { blockNumber: bigint }) => {
      const timestamp = blockTimestamps.get(blockNumber);
      if (timestamp === undefined) {
        throw new Error(`unexpected block lookup: ${blockNumber.toString()}`);
      }

      return Promise.resolve({ timestamp });
    });
    const chainStub = {
      getClient: jest.fn().mockReturnValue({ getBlock })
    };
    const configStub = {
      shastaStartBlock: undefined,
      indexerLogRangeLimit: undefined
    };

    const service = new IndexerService(
      prismaStub,
      chainStub as unknown as ChainService,
      configStub as AppConfigService,
      classifierStub,
      statsStub
    );
    await expect(
      (
        service as unknown as { resolveStartBlock: (safeBlock: bigint) => Promise<bigint> }
      ).resolveStartBlock(5n)
    ).resolves.toBe(3n);
  });
});

describe("IndexerService run ordering", () => {
  function buildService(overrides: {
    prisma: Record<string, unknown>;
    client: Record<string, unknown>;
  }) {
    const configStub = {
      chainId: 1,
      confirmations: 6,
      reorgBuffer: 100,
      shastaStartBlock: undefined,
      indexerLogRangeLimit: undefined,
      indexerChunkSize: 2000,
      indexerLockTtlSeconds: 600,
      indexerMaxRuntimeSeconds: undefined,
      statsLookbackDays: 90
    };
    const chainStub = { getClient: jest.fn().mockReturnValue(overrides.client) };
    return new IndexerService(
      overrides.prisma as unknown as PrismaService,
      chainStub as unknown as ChainService,
      configStub as unknown as AppConfigService,
      classifierStub,
      { refreshDailyStats: jest.fn() } as unknown as StatsService
    );
  }

  it("skips the fork-block search when an indexing cursor already exists", async () => {
    const getBlock = jest.fn();
    const service = buildService({
      prisma: {
        shastaIndexingState: {
          findUnique: jest.fn().mockResolvedValue({ lastProcessedBlock: 1000n })
        },
        // Lock held by another run: runIndexing returns "skipped" right after.
        $queryRaw: jest.fn().mockResolvedValue([])
      },
      client: { getBlockNumber: jest.fn().mockResolvedValue(1006n), getBlock }
    });

    const result = await service.runIndexing();

    expect(result.status).toBe("skipped");
    expect(result.fromBlock).toBe("1000");
    expect(getBlock).not.toHaveBeenCalled();
  });

  it("does not roll back a range when fetching its logs fails", async () => {
    const updateMany = jest.fn();
    const deleteMany = jest.fn();
    const findMany = jest.fn().mockResolvedValue([]);
    const service = buildService({
      prisma: { shastaProposal: { findMany, updateMany, deleteMany } },
      client: {}
    });
    (service as unknown as { fetchLogsWithTiming: jest.Mock }).fetchLogsWithTiming = jest
      .fn()
      .mockRejectedValue(new Error("rpc down"));

    await expect(
      (
        service as unknown as {
          processRange: (fromBlock: bigint, toBlock: bigint) => Promise<number>;
        }
      ).processRange(900n, 1000n)
    ).rejects.toThrow("rpc down");
    expect(updateMany).not.toHaveBeenCalled();
    expect(deleteMany).not.toHaveBeenCalled();
  });
});
