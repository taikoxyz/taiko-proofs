import { encodeAbiParameters, encodeEventTopics, type Log } from "viem";
import { IndexerService } from "../src/indexer/indexer.service";
import { shastaInboxAbi } from "../src/chain/shastaInboxAbi";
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
    config?: Record<string, unknown>;
  }) {
    const configStub = {
      ...{
      chainId: 1,
      confirmations: 6,
      reorgBuffer: 100,
      shastaStartBlock: undefined,
      indexerLogRangeLimit: undefined,
      indexerChunkSize: 2000,
      indexerLockTtlSeconds: 600,
      indexerMaxRuntimeSeconds: undefined,
      statsLookbackDays: 90
      },
      ...overrides.config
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

  it("falls back to the fork start block when the cursor was reset to 0", async () => {
    const service = buildService({
      prisma: {
        shastaIndexingState: {
          findUnique: jest.fn().mockResolvedValue({ lastProcessedBlock: 0n })
        },
        $queryRaw: jest.fn().mockResolvedValue([])
      },
      client: { getBlockNumber: jest.fn().mockResolvedValue(1006n) },
      config: { shastaStartBlock: 500 }
    });

    const result = await service.runIndexing();

    expect(result.fromBlock).toBe("500");
  });

  it("does not roll back a range when fetching its logs fails", async () => {
    const $transaction = jest.fn();
    const service = buildService({
      prisma: { $transaction },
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
    expect($transaction).not.toHaveBeenCalled();
  });

  type RangeProcessor = {
    processRange: (fromBlock: bigint, toBlock: bigint) => Promise<number>;
    fetchLogsWithTiming: jest.Mock;
  };

  const PROPOSER = "0x00000000000000000000000000000000000000aa";
  const PROVER = "0x00000000000000000000000000000000000000bb";
  const ZERO_HASH = `0x${"00".repeat(32)}` as `0x${string}`;

  function proposedLog(id: bigint, blockNumber: bigint): Log {
    return {
      blockNumber,
      transactionHash: `0x${"11".repeat(32)}`,
      topics: encodeEventTopics({
        abi: shastaInboxAbi,
        eventName: "Proposed",
        args: { id: Number(id), proposer: PROPOSER }
      }),
      data: encodeAbiParameters(
        [
          { type: "bytes32" },
          { type: "uint48" },
          { type: "uint8" },
          {
            type: "tuple[]",
            components: [
              { name: "isForcedInclusion", type: "bool" },
              {
                name: "blobSlice",
                type: "tuple",
                components: [
                  { name: "blobHashes", type: "bytes32[]" },
                  { name: "offset", type: "uint24" },
                  { name: "timestamp", type: "uint48" }
                ]
              }
            ]
          }
        ],
        [ZERO_HASH, 0, 0, []]
      )
    } as unknown as Log;
  }

  function provedLog(blockNumber: bigint): Log {
    return {
      blockNumber,
      transactionHash: `0x${"22".repeat(32)}`,
      topics: encodeEventTopics({
        abi: shastaInboxAbi,
        eventName: "Proved",
        args: { actualProver: PROVER }
      }),
      data: encodeAbiParameters(
        [{ type: "uint48" }, { type: "uint48" }, { type: "uint48" }],
        [5, 5, 5]
      )
    } as unknown as Log;
  }

  function stubLogs(service: IndexerService, proposed: Log[], proved: Log[]) {
    (service as unknown as RangeProcessor).fetchLogsWithTiming = jest
      .fn()
      .mockImplementation((label: string) => Promise.resolve(label === "Proposed" ? proposed : proved));
  }

  function txClient() {
    return {
      shastaProposal: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn().mockResolvedValue({})
      }
    };
  }

  it("does not touch the database when a per-log RPC call fails after the logs were fetched", async () => {
    const $transaction = jest.fn();
    const service = buildService({
      prisma: { $transaction },
      client: {
        getBlock: jest.fn().mockResolvedValue({ timestamp: 1775135700n }),
        getTransaction: jest.fn().mockRejectedValue(new Error("getTransaction failed"))
      }
    });
    stubLogs(service, [proposedLog(7n, 950n)], [provedLog(960n)]);

    await expect(
      (service as unknown as RangeProcessor).processRange(900n, 1000n)
    ).rejects.toThrow("getTransaction failed");
    expect($transaction).not.toHaveBeenCalled();
  });

  it("rolls back and rewrites the range inside one transaction", async () => {
    const tx = txClient();
    const $transaction = jest
      .fn()
      .mockImplementation((fn: (client: typeof tx) => Promise<unknown>) => fn(tx));
    const service = buildService({
      prisma: { $transaction },
      client: { getBlock: jest.fn().mockResolvedValue({ timestamp: 1775135700n }) }
    });
    stubLogs(service, [proposedLog(7n, 950n)], []);

    await expect((service as unknown as RangeProcessor).processRange(900n, 1000n)).resolves.toBe(1);
    expect($transaction).toHaveBeenCalledTimes(1);
    expect($transaction.mock.calls[0][1]).toEqual(
      expect.objectContaining({ timeout: expect.any(Number) })
    );
    expect(tx.shastaProposal.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.shastaProposal.deleteMany).toHaveBeenCalledTimes(1);
    expect(tx.shastaProposal.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { proposalId: 7n },
        create: expect.objectContaining({ proposedBlock: 950n, proposer: PROPOSER })
      })
    );
    // Rollback runs before the rewrite.
    expect(tx.shastaProposal.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
      tx.shastaProposal.upsert.mock.invocationCallOrder[0]
    );
  });

  it("propagates a write failure from inside the transaction so it is rolled back", async () => {
    const tx = txClient();
    tx.shastaProposal.upsert.mockRejectedValue(new Error("write failed"));
    const $transaction = jest
      .fn()
      .mockImplementation((fn: (client: typeof tx) => Promise<unknown>) => fn(tx));
    const service = buildService({
      prisma: { $transaction },
      client: { getBlock: jest.fn().mockResolvedValue({ timestamp: 1775135700n }) }
    });
    stubLogs(service, [proposedLog(7n, 950n)], []);

    await expect(
      (service as unknown as RangeProcessor).processRange(900n, 1000n)
    ).rejects.toThrow("write failed");
  });
});
