import { Injectable, Logger } from "@nestjs/common";
import { randomUUID } from "crypto";
import type { Prisma } from "@prisma/client";
import {
  decodeEventLog,
  type AbiEvent,
  Log,
  HttpRequestError,
  TimeoutError
} from "viem";
import { PrismaService } from "../prisma/prisma.service";
import { ChainService } from "../chain/chain.service";
import { AppConfigService } from "../config/app-config.service";
import { StatsService } from "../stats/stats.service";
import { shastaInboxAbi } from "../chain/shastaInboxAbi";
import { ShastaProofClassifierService } from "./shasta-proof-classifier.service";
import type { ProofSystem, TeeVerifier } from "@taikoproofs/shared";

const proposedEvent = shastaInboxAbi.find(
  (item) => item.type === "event" && item.name === "Proposed"
) as AbiEvent;
const provedEvent = shastaInboxAbi.find(
  (item) => item.type === "event" && item.name === "Proved"
) as AbiEvent;
const SHASTA_FORK_TIMESTAMP = 1775135700n; // 2026-04-02 13:15:00 UTC

type IndexingResult = {
  fromBlock: string;
  toBlock: string;
  targetBlock: string;
  processed: number;
  status: "skipped" | "partial" | "success";
};

type ProposedLogArgs = {
  id: number | bigint;
  proposer: string;
  parentProposalHash: `0x${string}`;
};

// Interactive transaction bounds for rewriting one indexer chunk.
const INDEXER_TX_MAX_WAIT_MS = 10_000;
const INDEXER_TX_TIMEOUT_MS = 120_000;

type PreparedProposal = {
  proposalId: bigint;
  proposedAt: Date;
  proposedBlock: bigint;
  proposedTxHash: string | null;
  proposer: string;
  parentProposalHash: string;
};

type PreparedProof = {
  proposalId: bigint;
  transitionProposedAt: Date;
  transitionProposer: string;
  actualProver: string;
  provenAt: Date;
  provenBlock: bigint;
  proofTxHash: string;
  verifierAddress: string;
  proofSystems: ProofSystem[];
  teeVerifiers: TeeVerifier[];
  transitionParentHash: string | null;
  transitionBlockHash: string;
  transitionStateRoot: string | null;
};

type ProvedLogArgs = {
  firstProposalId: number | bigint;
  firstNewProposalId: number | bigint;
  lastProposalId: number | bigint;
  actualProver: string;
};

@Injectable()
export class IndexerService {
  private readonly logger = new Logger(IndexerService.name);
  private logRangeLimit?: bigint;

  constructor(
    private readonly prisma: PrismaService,
    private readonly chain: ChainService,
    private readonly config: AppConfigService,
    private readonly classifier: ShastaProofClassifierService,
    private readonly stats: StatsService
  ) {
    if (this.config.indexerLogRangeLimit) {
      this.logRangeLimit = BigInt(this.config.indexerLogRangeLimit);
    }
  }

  async runIndexing(): Promise<IndexingResult> {
    const client = this.chain.getClient();
    const latestBlock = await client.getBlockNumber();
    const safeBlock =
      latestBlock > BigInt(this.config.confirmations)
        ? latestBlock - BigInt(this.config.confirmations)
        : latestBlock;

    // Only derive the fork start block on a fresh database: the binary search costs ~25 RPC calls
    // and would otherwise run on every trigger, before the lock is taken.
    // A cursor at or below the reorg buffer (e.g. an operator reset to 0 to re-index) falls back
    // to the fork block, as before, instead of scanning from genesis.
    const existingCursor = await this.getLastProcessedBlock();
    const startBlock =
      existingCursor !== null && existingCursor > BigInt(this.config.reorgBuffer)
        ? existingCursor
        : await this.resolveStartBlock(safeBlock);
    const lock = await this.acquireIndexingLock(startBlock);
    if (!lock) {
      this.logger.warn("Indexing already running; skipping this run.");
      return {
        fromBlock: startBlock.toString(),
        toBlock: startBlock.toString(),
        targetBlock: safeBlock.toString(),
        processed: 0,
        status: "skipped"
      };
    }

    const { lockId, lastProcessedBlock } = lock;
    const fromBlock =
      lastProcessedBlock > BigInt(this.config.reorgBuffer)
        ? lastProcessedBlock - BigInt(this.config.reorgBuffer)
        : startBlock;
    const chunkSize = BigInt(this.config.indexerChunkSize);

    if (safeBlock <= fromBlock) {
      this.logger.log("No new blocks to index");
      await this.releaseIndexingLock(lockId, "success");
      return {
        fromBlock: fromBlock.toString(),
        toBlock: safeBlock.toString(),
        targetBlock: safeBlock.toString(),
        processed: 0,
        status: "success"
      };
    }

    let processed = 0;
    const totalRanges = (safeBlock - fromBlock) / chunkSize + 1n;
    let rangeIndex = 1n;
    const runStartedAt = Date.now();
    const maxRuntimeSeconds = this.config.indexerMaxRuntimeSeconds;
    const deadlineMs =
      typeof maxRuntimeSeconds === "number" && maxRuntimeSeconds > 0
        ? runStartedAt + maxRuntimeSeconds * 1000
        : null;
    let lastCheckpointBlock = lastProcessedBlock;

    try {
      this.logger.log(
        `Indexing ${totalRanges.toString()} range(s) from ${fromBlock} to ${safeBlock} (chunk ${chunkSize}).`
      );

      for (let cursor = fromBlock; cursor <= safeBlock; cursor += chunkSize) {
        if (deadlineMs && Date.now() >= deadlineMs) {
          this.logger.warn(
            `Indexer max runtime (${maxRuntimeSeconds}s) reached; stopping early at ${lastCheckpointBlock}.`
          );
          break;
        }

        const toBlock = cursor + chunkSize - 1n > safeBlock ? safeBlock : cursor + chunkSize - 1n;
        const rangeStartedAt = Date.now();
        this.logger.log(
          `Processing range ${rangeIndex.toString()}/${totalRanges.toString()}: ${cursor} -> ${toBlock}.`
        );
        const processedInRange = await this.processRange(cursor, toBlock);
        processed += processedInRange;

        this.logger.log(
          `Processed range ${cursor} -> ${toBlock}: ${processedInRange} event(s) in ${this.formatDuration(
            rangeStartedAt
          )}.`
        );

        await this.checkpointIndexingProgress(lockId, toBlock);
        lastCheckpointBlock = toBlock;
        rangeIndex += 1n;
      }

      const statsStartedAt = Date.now();
      await this.stats.refreshDailyStats(this.config.statsLookbackDays);
      this.logger.log(
        `Stats refresh (${this.config.statsLookbackDays} days) in ${this.formatDuration(
          statsStartedAt
        )}.`
      );

      const caughtUp = lastCheckpointBlock >= safeBlock;
      const status = caughtUp ? "success" : "partial";
      this.logger.log(
        `Indexing run ${status}: processed ${processed} event(s) in ${this.formatDuration(
          runStartedAt
        )}.`
      );

      await this.releaseIndexingLock(lockId, status);
      return {
        fromBlock: fromBlock.toString(),
        toBlock: lastCheckpointBlock.toString(),
        targetBlock: safeBlock.toString(),
        processed,
        status
      };
    } catch (error) {
      await this.releaseIndexingLock(lockId, "failed", error);
      throw error;
    }
  }

  private async processRange(fromBlock: bigint, toBlock: bigint): Promise<number> {
    // Phase 1 (RPC only): fetch logs and resolve every timestamp, transaction and proof
    // classification the range needs. Any RPC failure here leaves the database untouched.
    const proposedLogs = await this.fetchLogsWithTiming("Proposed", proposedEvent, fromBlock, toBlock);
    const provedLogs = await this.fetchLogsWithTiming("Proved", provedEvent, fromBlock, toBlock);

    const prepareStartedAt = Date.now();
    const getBlockTimestamp = this.createBlockTimestampReader();
    const proposals: PreparedProposal[] = [];
    for (const log of proposedLogs) {
      const prepared = await this.prepareProposed(log, getBlockTimestamp);
      if (prepared) {
        proposals.push(prepared);
      }
    }
    const proofs: PreparedProof[] = [];
    for (const log of provedLogs) {
      proofs.push(...(await this.prepareProved(log, getBlockTimestamp)));
    }
    this.logger.log(
      `Range ${fromBlock} -> ${toBlock} prepared ${proposals.length} proposal(s) and ${proofs.length} proof(s) in ${this.formatDuration(
        prepareStartedAt
      )}.`
    );

    // Phase 2 (DB only): roll back and rewrite the range atomically, so a failure part-way
    // never leaves it deleted or reverted to "proposed".
    const writeStartedAt = Date.now();
    const rollbackStats = await this.prisma.$transaction(
      async (tx) => {
        const stats = await this.rollbackRange(tx, fromBlock, toBlock);
        for (const proposal of proposals) {
          await this.writeProposal(tx, proposal);
        }
        for (const proof of proofs) {
          await this.writeProof(tx, proof);
        }
        return stats;
      },
      { maxWait: INDEXER_TX_MAX_WAIT_MS, timeout: INDEXER_TX_TIMEOUT_MS }
    );
    this.logger.log(
      `Range ${fromBlock} -> ${toBlock} rewrite: ${rollbackStats.deleted} proposals deleted, ${rollbackStats.reverted} proofs reverted, ${proposals.length + proofs.length} row(s) written in ${this.formatDuration(
        writeStartedAt
      )}.`
    );

    return proposedLogs.length + provedLogs.length;
  }

  private createBlockTimestampReader(): (blockNumber: bigint) => Promise<Date> {
    const client = this.chain.getClient();
    const cache = new Map<string, Date>();
    return async (blockNumber: bigint) => {
      const key = blockNumber.toString();
      const cached = cache.get(key);
      if (cached) {
        return cached;
      }
      const block = await client.getBlock({ blockNumber });
      const timestamp = new Date(Number(block.timestamp) * 1000);
      cache.set(key, timestamp);
      return timestamp;
    };
  }

  private async resolveStartBlock(safeBlock: bigint): Promise<bigint> {
    if (typeof this.config.shastaStartBlock === "number") {
      return BigInt(this.config.shastaStartBlock);
    }

    const resolved = await this.findFirstBlockAtOrAfterTimestamp(
      SHASTA_FORK_TIMESTAMP,
      safeBlock
    );
    this.logger.log(
      `Resolved initial Shasta start block ${resolved.toString()} from fork timestamp ${SHASTA_FORK_TIMESTAMP.toString()}.`
    );
    return resolved;
  }

  private async findFirstBlockAtOrAfterTimestamp(
    targetTimestamp: bigint,
    maxBlock: bigint
  ): Promise<bigint> {
    const client = this.chain.getClient();
    const timestampCache = new Map<string, bigint>();

    const getBlockTimestamp = async (blockNumber: bigint) => {
      const key = blockNumber.toString();
      const cached = timestampCache.get(key);
      if (cached !== undefined) {
        return cached;
      }

      const block = await client.getBlock({ blockNumber });
      const timestamp = BigInt(block.timestamp);
      timestampCache.set(key, timestamp);
      return timestamp;
    };

    if ((await getBlockTimestamp(maxBlock)) < targetTimestamp) {
      return maxBlock;
    }

    let low = 0n;
    let high = maxBlock;

    while (low < high) {
      const mid = low + (high - low) / 2n;
      const timestamp = await getBlockTimestamp(mid);

      if (timestamp >= targetTimestamp) {
        high = mid;
      } else {
        low = mid + 1n;
      }
    }

    return low;
  }

  private async rollbackRange(
    tx: Prisma.TransactionClient,
    fromBlock: bigint,
    toBlock: bigint
  ): Promise<{ deleted: number; reverted: number }> {
    const reverted = await tx.shastaProposal.updateMany({
      where: {
        provenBlock: {
          gte: fromBlock,
          lte: toBlock
        }
      },
      data: {
        actualProver: null,
        provenAt: null,
        provenBlock: null,
        proofTxHash: null,
        verifierAddress: null,
        proofSystems: { set: [] },
        teeVerifiers: { set: [] },
        verifiedAt: null,
        verifiedBlock: null,
        verifiedTxHash: null,
        status: "proposed",
        transitionParentHash: null,
        transitionBlockHash: null,
        transitionStateRoot: null,
        isContested: false
      }
    });

    const deleted = await tx.shastaProposal.deleteMany({
      where: {
        proposedBlock: {
          gte: fromBlock,
          lte: toBlock
        }
      }
    });

    return { deleted: deleted.count, reverted: reverted.count };
  }

  private async prepareProposed(
    log: Log,
    getBlockTimestamp: (blockNumber: bigint) => Promise<Date>
  ): Promise<PreparedProposal | null> {
    if (!log.blockNumber) {
      return null;
    }

    const decoded = decodeEventLog({
      abi: shastaInboxAbi,
      data: log.data,
      topics: log.topics
    });
    const { id, proposer, parentProposalHash } = decoded.args as unknown as ProposedLogArgs;
    const proposalId = BigInt(id);

    if (proposalId === 0n) {
      return null;
    }

    return {
      proposalId,
      proposedAt: await getBlockTimestamp(log.blockNumber),
      proposedBlock: BigInt(log.blockNumber),
      proposedTxHash: log.transactionHash ?? null,
      proposer: proposer.toLowerCase(),
      parentProposalHash
    };
  }

  private async writeProposal(tx: Prisma.TransactionClient, proposal: PreparedProposal) {
    const { proposalId, proposedAt, proposedBlock, proposedTxHash, proposer, parentProposalHash } =
      proposal;
    await tx.shastaProposal.upsert({
      where: { proposalId },
      create: {
        proposalId,
        proposedAt,
        proposedBlock,
        proposedTxHash,
        proposer,
        parentProposalHash,
        status: "proposed"
      },
      update: {
        proposedAt,
        proposedBlock,
        ...(proposedTxHash ? { proposedTxHash } : {}),
        proposer,
        parentProposalHash
      }
    });
  }

  private async prepareProved(
    log: Log,
    getBlockTimestamp: (blockNumber: bigint) => Promise<Date>
  ): Promise<PreparedProof[]> {
    if (!log.blockNumber || !log.transactionHash) {
      return [];
    }

    const decoded = decodeEventLog({
      abi: shastaInboxAbi,
      data: log.data,
      topics: log.topics
    });
    const {
      firstProposalId: rawFirstProposalId,
      firstNewProposalId: rawFirstNewProposalId,
      lastProposalId: rawLastProposalId,
      actualProver
    } = decoded.args as unknown as ProvedLogArgs;
    const firstProposalId = BigInt(rawFirstProposalId);
    const firstNewProposalId = BigInt(rawFirstNewProposalId);
    const lastProposalId = BigInt(rawLastProposalId);

    if (lastProposalId < firstNewProposalId) {
      return [];
    }

    const tx = await this.chain.getClient().getTransaction({
      hash: log.transactionHash
    });
    const submission = this.classifier.extractProofSubmission(tx.input as `0x${string}`);
    if (!submission) {
      return [];
    }

    const verifierAddress = await this.classifier.getProofVerifierAddress();
    const normalizedActualProver = actualProver.toLowerCase();
    const normalizedCommittedProver = submission.commitment.actualProver.toLowerCase();
    if (normalizedCommittedProver !== normalizedActualProver) {
      this.logger.warn(
        `Shasta proof tx ${log.transactionHash} actual prover mismatch between event and input`
      );
    }

    const { proofSystems, teeVerifiers } = this.classifier.classifyProof(
      submission.proofData
    );
    const provenAt = await getBlockTimestamp(log.blockNumber);
    const provenBlock = BigInt(log.blockNumber);
    const offset = Number(firstNewProposalId - firstProposalId);
    const prepared: PreparedProof[] = [];

    for (let proposalId = firstNewProposalId; proposalId <= lastProposalId; proposalId += 1n) {
      const transitionIndex = offset + Number(proposalId - firstNewProposalId);
      const transition = submission.commitment.transitions[transitionIndex];
      if (!transition) {
        this.logger.warn(
          `Missing transition for Shasta proposal ${proposalId.toString()} in tx ${log.transactionHash}`
        );
        continue;
      }

      prepared.push({
        proposalId,
        transitionProposedAt: new Date(Number(transition.timestamp) * 1000),
        transitionProposer: transition.proposer.toLowerCase(),
        actualProver: normalizedActualProver,
        provenAt,
        provenBlock,
        proofTxHash: log.transactionHash,
        verifierAddress,
        proofSystems,
        teeVerifiers,
        transitionParentHash:
          transitionIndex === 0
            ? submission.commitment.firstProposalParentBlockHash
            : submission.commitment.transitions[transitionIndex - 1]?.blockHash ?? null,
        transitionBlockHash: transition.blockHash,
        transitionStateRoot:
          proposalId === lastProposalId ? submission.commitment.endStateRoot : null
      });
    }

    return prepared;
  }

  private async writeProof(tx: Prisma.TransactionClient, proof: PreparedProof) {
    const { proposalId, transitionProposedAt, transitionProposer, ...proofFields } = proof;
    const verifiedFields = {
      ...proofFields,
      verifiedAt: proof.provenAt,
      verifiedBlock: proof.provenBlock,
      verifiedTxHash: proof.proofTxHash,
      status: "verified" as const,
      isContested: false
    };

    await tx.shastaProposal.upsert({
      where: { proposalId },
      create: {
        proposalId,
        proposedAt: transitionProposedAt,
        proposedBlock: proof.provenBlock,
        proposedTxHash: null,
        // Only reached when no Proposed row exists, so the transition is the only source.
        proposer: transitionProposer,
        parentProposalHash: null,
        ...verifiedFields
      },
      update: {
        ...verifiedFields,
        proofSystems: { set: proof.proofSystems },
        teeVerifiers: { set: proof.teeVerifiers }
      }
    });
  }

  private async getLogsSafe(
    event: AbiEvent,
    fromBlock: bigint,
    toBlock: bigint
  ): Promise<Log[]> {
    const client = this.chain.getClient();
    const address = this.config.shastaInboxAddress as `0x${string}`;
    const queue: Array<{ from: bigint; to: bigint; attempts: number }> = [
      { from: fromBlock, to: toBlock, attempts: 0 }
    ];
    const results: Log[] = [];

    while (queue.length) {
      const range = queue.shift();
      if (!range) {
        continue;
      }

      if (this.logRangeLimit && range.to - range.from + 1n > this.logRangeLimit) {
        this.enqueueRanges(queue, range.from, range.to, this.logRangeLimit);
        continue;
      }

      try {
        const logs = await client.getLogs({
          address,
          event,
          fromBlock: range.from,
          toBlock: range.to
        });
        results.push(...logs);
      } catch (error) {
        if (this.isHttpRequestError(error) || this.isTimeoutError(error)) {
          if (range.from < range.to) {
            const mid = (range.from + range.to) / 2n;
            queue.unshift({ from: mid + 1n, to: range.to, attempts: range.attempts });
            queue.unshift({ from: range.from, to: mid, attempts: range.attempts });
            continue;
          }

          if (range.attempts < 6) {
            const delayMs = Math.min(1000 * 2 ** range.attempts, 15000);
            await this.sleep(delayMs);
            queue.unshift({ ...range, attempts: range.attempts + 1 });
            continue;
          }
        }

        if (this.isLogRangeError(error) && range.from < range.to) {
          const limit = this.extractLogRangeLimit(error);
          if (limit && limit > 0n) {
            this.logRangeLimit = limit;
            this.enqueueRanges(queue, range.from, range.to, limit);
          } else {
            const mid = (range.from + range.to) / 2n;
            queue.unshift({ from: mid + 1n, to: range.to, attempts: 0 });
            queue.unshift({ from: range.from, to: mid, attempts: 0 });
          }
          continue;
        }

        if (this.isRateLimitError(error) && range.attempts < 6) {
          const delayMs = Math.min(1000 * 2 ** range.attempts, 15000);
          await this.sleep(delayMs);
          queue.unshift({ ...range, attempts: range.attempts + 1 });
          continue;
        }

        throw error;
      }
    }

    return results;
  }

  private async fetchLogsWithTiming(
    label: string,
    event: AbiEvent,
    fromBlock: bigint,
    toBlock: bigint
  ): Promise<Log[]> {
    const startedAt = Date.now();
    const logs = await this.getLogsSafe(event, fromBlock, toBlock);
    this.logger.log(
      `Range ${fromBlock} -> ${toBlock} fetched ${label}: ${logs.length} log(s) in ${this.formatDuration(
        startedAt
      )}.`
    );
    return logs;
  }

  private formatDuration(startedAt: number): string {
    return `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
  }

  private isLogRangeError(error: unknown): boolean {
    const details = (error as { details?: string }).details;
    const message = (error as { message?: string }).message;
    const shortMessage = (error as { shortMessage?: string }).shortMessage;
    const text = [details, message, shortMessage].filter(Boolean).join(" ").toLowerCase();
    return text.includes("eth_getlogs") && text.includes("block range");
  }

  private isHttpRequestError(error: unknown): boolean {
    if (error instanceof HttpRequestError) {
      return true;
    }

    const details = (error as { details?: string }).details;
    const message = (error as { message?: string }).message;
    const shortMessage = (error as { shortMessage?: string }).shortMessage;
    const text = [details, message, shortMessage].filter(Boolean).join(" ").toLowerCase();
    return (
      text.includes("http request failed") ||
      text.includes("fetch failed") ||
      text.includes("econnreset") ||
      text.includes("econnrefused") ||
      text.includes("ehostunreach") ||
      text.includes("enotfound")
    );
  }

  private isTimeoutError(error: unknown): boolean {
    if (error instanceof TimeoutError) {
      return true;
    }

    const details = (error as { details?: string }).details;
    const message = (error as { message?: string }).message;
    const shortMessage = (error as { shortMessage?: string }).shortMessage;
    const text = [details, message, shortMessage].filter(Boolean).join(" ").toLowerCase();
    return text.includes("timed out") || text.includes("timeout");
  }

  private extractLogRangeLimit(error: unknown): bigint | null {
    const details = (error as { details?: string }).details;
    const message = (error as { message?: string }).message;
    const shortMessage = (error as { shortMessage?: string }).shortMessage;
    const text = [details, message, shortMessage].filter(Boolean).join(" ");

    const limitMatch = text.match(new RegExp("up to a (\\d+) block range", "i"));
    if (limitMatch?.[1]) {
      return BigInt(limitMatch[1]);
    }

    const rangeMatch = text.match(
      new RegExp("range should work:\\s*\\[0x([0-9a-f]+),\\s*0x([0-9a-f]+)\\]", "i")
    );
    if (rangeMatch?.[1] && rangeMatch?.[2]) {
      const from = BigInt(`0x${rangeMatch[1]}`);
      const to = BigInt(`0x${rangeMatch[2]}`);
      if (to >= from) {
        return to - from + 1n;
      }
    }

    return null;
  }

  private enqueueRanges(
    queue: Array<{ from: bigint; to: bigint; attempts: number }>,
    from: bigint,
    to: bigint,
    maxRange: bigint
  ) {
    let cursor = from;
    while (cursor <= to) {
      const end = cursor + maxRange - 1n > to ? to : cursor + maxRange - 1n;
      queue.push({ from: cursor, to: end, attempts: 0 });
      cursor = end + 1n;
    }
  }

  private isRateLimitError(error: unknown): boolean {
    const status = (error as { status?: number }).status;
    if (status === 429) {
      return true;
    }

    const details = (error as { details?: string }).details;
    const message = (error as { message?: string }).message;
    const shortMessage = (error as { shortMessage?: string }).shortMessage;
    const text = [details, message, shortMessage].filter(Boolean).join(" ").toLowerCase();
    return (
      text.includes("429") ||
      text.includes("rate limit") ||
      text.includes("compute units") ||
      text.includes("throughput")
    );
  }

  private async sleep(ms: number) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async getLastProcessedBlock(): Promise<bigint | null> {
    const state = await this.prisma.shastaIndexingState.findUnique({
      where: { chainId: this.config.chainId },
      select: { lastProcessedBlock: true }
    });

    return state?.lastProcessedBlock ?? null;
  }

  private async acquireIndexingLock(
    startBlock: bigint
  ): Promise<{ lockId: string; lastProcessedBlock: bigint } | null> {
    const lockId = randomUUID();
    const ttlSeconds = this.config.indexerLockTtlSeconds;
    const [row] = await this.prisma.$queryRaw<{ last_processed_block: bigint }[]>`
      INSERT INTO shasta_indexing_state (
        chain_id,
        last_processed_block,
        lock_id,
        lock_expires_at,
        last_run_started_at,
        last_run_status,
        last_run_error
      )
      VALUES (
        ${this.config.chainId},
        ${startBlock},
        ${lockId}::uuid,
        NOW() + (${ttlSeconds} * INTERVAL '1 second'),
        NOW(),
        'running',
        NULL
      )
      ON CONFLICT (chain_id) DO UPDATE
      SET
        lock_id = EXCLUDED.lock_id,
        lock_expires_at = EXCLUDED.lock_expires_at,
        last_run_started_at = EXCLUDED.last_run_started_at,
        last_run_status = EXCLUDED.last_run_status,
        last_run_error = NULL
      WHERE shasta_indexing_state.lock_expires_at IS NULL
        OR shasta_indexing_state.lock_expires_at < NOW()
      RETURNING last_processed_block
    `;

    if (!row) {
      return null;
    }

    return { lockId, lastProcessedBlock: row.last_processed_block };
  }

  private async checkpointIndexingProgress(lockId: string, lastProcessedBlock: bigint) {
    const lockExpiresAt = new Date(Date.now() + this.config.indexerLockTtlSeconds * 1000);
    const result = await this.prisma.shastaIndexingState.updateMany({
      where: { chainId: this.config.chainId, lockId },
      data: {
        lastProcessedBlock,
        lockExpiresAt
      }
    });

    if (!result.count) {
      throw new Error("Indexer lock lost or expired");
    }
  }

  private async releaseIndexingLock(
    lockId: string,
    status: "success" | "partial" | "failed",
    error?: unknown
  ) {
    const errorMessage = status === "failed" ? this.formatError(error) : null;
    await this.prisma.shastaIndexingState.updateMany({
      where: { chainId: this.config.chainId, lockId },
      data: {
        lockId: null,
        lockExpiresAt: null,
        lastRunFinishedAt: new Date(),
        lastRunStatus: status,
        lastRunError: errorMessage
      }
    });
  }

  private formatError(error: unknown): string {
    if (error instanceof Error) {
      return (error.message || error.name).slice(0, 2000);
    }
    return String(error ?? "Unknown error").slice(0, 2000);
  }
}
