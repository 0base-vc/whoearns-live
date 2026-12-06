import { createServer as createHttpServer } from 'node:http';
import { loadConfig } from '../core/config.js';
import { createLogger } from '../core/logger.js';
import { ShutdownManager } from '../core/shutdown.js';
import { registry as metricsRegistry } from '../api/metrics.js';
import { closePool, createPool } from '../storage/db.js';
import { BlockFetcher } from '../clients/block-fetcher.js';
import { SolanaRpcClient } from '../clients/solana-rpc.js';
import { TokenBucket } from '../clients/token-bucket.js';
import type { RpcLeaderSchedule } from '../clients/types.js';
import { EpochService } from '../services/epoch.service.js';
import { extractLeaderFees, FeeService } from '../services/fee.service.js';
import { GrpcBlockSubscriber } from '../services/grpc-block-subscriber.service.js';
import { SlotService } from '../services/slot.service.js';
import { ValidatorService } from '../services/validator.service.js';
import { WalletActivityIngesterService } from '../services/wallet-activity-ingester.service.js';
import { AggregatesRepository } from '../storage/repositories/aggregates.repo.js';
import { CursorsRepository } from '../storage/repositories/cursors.repo.js';
import { EpochsRepository } from '../storage/repositories/epochs.repo.js';
import { OperatorWalletsRepository } from '../storage/repositories/operator-wallets.repo.js';
import { ProcessedBlocksRepository } from '../storage/repositories/processed-blocks.repo.js';
import { ECONOMIC_COHORT_TTL_MS, StatsRepository } from '../storage/repositories/stats.repo.js';
import { TierSnapshotsRepository } from '../storage/repositories/tier-snapshots.repo.js';
import { ValidatorsRepository } from '../storage/repositories/validators.repo.js';
import { WalletActivityRepository } from '../storage/repositories/wallet-activity.repo.js';
import { WatchedDynamicRepository } from '../storage/repositories/watched-dynamic.repo.js';
import { createAggregatesComputerJob } from '../jobs/aggregates-computer.job.js';
import { createEpochWatcherJob } from '../jobs/epoch-watcher.job.js';
import { createFeeIngesterJob } from '../jobs/fee-ingester.job.js';
import { createIncomeReconcilerJob } from '../jobs/income-reconciler.job.js';
import { createValidatorInfoRefreshJob } from '../jobs/validator-info-refresh.job.js';
import { createValidatorInfoBulkIngesterJob } from '../jobs/validator-info-bulk-ingester.job.js';
import { createSlotIngesterJob } from '../jobs/slot-ingester.job.js';
import { createWalletActivityIngesterJob } from '../jobs/wallet-activity-ingester.job.js';
import { createStakewizTenureIngesterJob } from '../jobs/stakewiz-tenure-ingester.job.js';
import { createTierSnapshotIngesterJob } from '../jobs/tier-snapshot-ingester.job.js';
import { createValidatorsAppClientIngesterJob } from '../jobs/validators-app-client-ingester.job.js';
import { ValidatorsAppClient } from '../clients/validators-app.js';
import { StakewizClient } from '../clients/stakewiz.js';
import { withRpcFallback } from '../jobs/rpc-fallback.js';
import { Scheduler } from '../jobs/scheduler.js';
import { runMigrations } from '../storage/migrations/runner.js';
import type { Epoch, IdentityPubkey, Slot } from '../types/domain.js';

export interface LiveLeaderSlotGate {
  epoch: Epoch;
  firstSlot: Slot;
  lastSlot: Slot;
  identities: IdentityPubkey[];
  slots: Map<Slot, IdentityPubkey>;
}

export async function startWorker(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config);
  logger.info({ mode: 'worker', nodeEnv: config.NODE_ENV }, 'worker:starting');

  const shutdown = new ShutdownManager({ timeoutMs: config.SHUTDOWN_TIMEOUT_MS, logger });
  shutdown.install();

  const pool = createPool(config);
  shutdown.register('db-pool', async () => {
    await closePool(pool);
  });

  // Best-effort migration on startup so the worker can operate without an
  // external migrate step (Helm already runs its own pre-install hook; this
  // is a belt-and-braces check for local/dev boots).
  await runMigrations(pool, logger);

  const validatorsRepo = new ValidatorsRepository(pool);
  const epochsRepo = new EpochsRepository(pool);
  const statsRepo = new StatsRepository(pool, { economicCohortTtlMs: ECONOMIC_COHORT_TTL_MS });
  const tierSnapshotsRepo = new TierSnapshotsRepository(pool);
  const processedBlocksRepo = new ProcessedBlocksRepository(pool);
  const aggregatesRepo = new AggregatesRepository(pool);
  // Runtime-added "someone typed an unknown pubkey" watched set. The
  // fee-ingester unions this with `VALIDATORS_WATCH_LIST` on each tick,
  // so validators tracked on-demand from the API start flowing through
  // without a worker restart.
  const watchedDynamicRepo = new WatchedDynamicRepository(pool);
  // Per-job ingest checkpoint store. Consumed by the wallet-activity
  // indexer (per-wallet "newest signature seen" cursor — SOL-M1
  // backward pagination); available for any future job that needs to
  // checkpoint progress through a longer pipeline.
  const cursorsRepo = new CursorsRepository(pool);

  // Cost-aware upstream rate limit, keyed off env. When
  // `SOLANA_RPC_CREDITS_PER_SEC` is 0 (default), we skip the bucket
  // entirely — preserves prior behaviour for local dev / public RPC
  // deployments. With a paid provider credit budget configured,
  // catch-up bursts naturally hold under the provider cap instead of
  // tripping 429 + backoff.
  const rpcRateLimiter =
    config.SOLANA_RPC_CREDITS_PER_SEC > 0
      ? new TokenBucket(
          config.SOLANA_RPC_BURST_CREDITS > 0
            ? config.SOLANA_RPC_BURST_CREDITS
            : config.SOLANA_RPC_CREDITS_PER_SEC * 2,
          config.SOLANA_RPC_CREDITS_PER_SEC,
        )
      : undefined;
  if (rpcRateLimiter !== undefined) {
    logger.info(
      {
        creditsPerSec: config.SOLANA_RPC_CREDITS_PER_SEC,
        burstCredits:
          config.SOLANA_RPC_BURST_CREDITS > 0
            ? config.SOLANA_RPC_BURST_CREDITS
            : config.SOLANA_RPC_CREDITS_PER_SEC * 2,
      },
      'solana-rpc cost-aware rate limiter enabled',
    );
  }

  const rpc = new SolanaRpcClient({
    url: config.SOLANA_RPC_URL,
    timeoutMs: config.SOLANA_RPC_TIMEOUT_MS,
    concurrency: config.SOLANA_RPC_CONCURRENCY,
    maxRetries: config.SOLANA_RPC_MAX_RETRIES,
    logger,
    ...(rpcRateLimiter !== undefined ? { rateLimiter: rpcRateLimiter } : {}),
  });

  const rpcFallback =
    config.SOLANA_FALLBACK_RPC_URL !== undefined
      ? new SolanaRpcClient({
          url: config.SOLANA_FALLBACK_RPC_URL,
          timeoutMs: Math.min(config.SOLANA_RPC_TIMEOUT_MS, 10_000),
          concurrency: config.SOLANA_RPC_CONCURRENCY,
          maxRetries: 0,
          logger,
          logExhaustedRetries: false,
        })
      : undefined;
  // Archive RPC client for the wallet-fee-backfill's INCREMENTAL
  // walks (see service docstring for the tiered routing table).
  // Public archive endpoints (publicnode) retain ~60h of signature
  // history — too short for the once-per-wallet 365-day initial
  // backfill, but more than enough for routine incremental polling
  // (newest sig since last cursor). Wiring it here keeps the paid
  // primary endpoint idle on the common-case tick.
  //
  // When unset, `WalletFeeBackfillService` falls back to the
  // primary RPC for both tiers, which is functionally equivalent
  // to the pre-tiered behaviour — just more expensive.
  const rpcArchive =
    config.SOLANA_ARCHIVE_RPC_URL !== undefined
      ? new SolanaRpcClient({
          url: config.SOLANA_ARCHIVE_RPC_URL,
          timeoutMs: config.SOLANA_RPC_TIMEOUT_MS,
          concurrency: config.SOLANA_RPC_CONCURRENCY,
          maxRetries: config.SOLANA_RPC_MAX_RETRIES,
          logger,
        })
      : undefined;
  const blockFetcher =
    rpcFallback !== undefined
      ? new BlockFetcher({
          primary: rpc,
          fallback: rpcFallback,
          logger,
        })
      : undefined;
  if (rpcFallback !== undefined) {
    logger.info(
      { fallbackUrl: config.SOLANA_FALLBACK_RPC_URL },
      'solana-rpc fallback endpoint enabled',
    );
  }

  const validatorService = new ValidatorService({
    validatorsRepo,
    watchedDynamicRepo,
    // Wired in worker only — drives the per-(epoch, vote) vote-credits
    // index on every `refreshFromRpc` tick. The API entrypoint
    // intentionally skips this dep because its on-demand validator
    // lookups go through a different code path and must not write.
    statsRepo,
    rpc,
    logger,
  });
  const epochService = new EpochService({ epochsRepo, rpc, logger });
  const slotService = new SlotService({
    statsRepo,
    processedBlocksRepo,
    validatorsRepo,
    logger,
  });
  const feeService = new FeeService({
    rpc,
    blockFeeCollectors: config.BLOCK_FEE_COLLECTORS,
    ...(blockFetcher !== undefined ? { blockFetcher } : {}),
    statsRepo,
    processedBlocksRepo,
    logger,
  });
  const scheduler = new Scheduler({ logger });
  const watchMode = config.VALIDATORS_WATCH_LIST.mode;
  const explicitVotes = config.VALIDATORS_WATCH_LIST.votes;
  // `topN` only exists on the top-mode variant. Default to 100 otherwise
  // so callers can always pass a concrete number.
  const topN =
    config.VALIDATORS_WATCH_LIST.mode === 'top' ? config.VALIDATORS_WATCH_LIST.topN : 100;

  if (watchMode === 'all') {
    logger.warn(
      'worker: watch mode is "*" (all validators) — public RPCs will likely rate-limit heavy operations. Use a paid provider for production.',
    );
  }
  if (watchMode === 'top') {
    logger.info({ topN }, 'worker: watch mode is "top:N" (stake-ranked sample)');
  }

  // Cold-start stagger (OPS-M2/M3). `runLoop` runs each job's first
  // tick immediately unless `initialDelayMs` is set, so without these
  // offsets every RPC-bursty job — slot/fee ingest, the ~500 KB
  // `getClusterNodes` poll, the hundreds-of-`getSignaturesForAddress`
  // wallet-activity sweep — hammers RPC at second 0 of a boot and
  // 429s a public endpoint while `/healthz` is still `degraded`.
  // Fixed per-job offsets (no jitter — single replica, deterministic
  // is easier to reason about). The epoch watcher stays immediate:
  // it's the readiness gate and is one cheap `getEpochInfo` call. The
  // aggregates job stays immediate too — pure SQL, no RPC.
  scheduler.register(
    createEpochWatcherJob({
      epochService,
      validatorService,
      intervalMs: config.EPOCH_WATCH_INTERVAL_MS,
      logger,
    }),
  );
  scheduler.register({
    ...createSlotIngesterJob({
      epochService,
      validatorService,
      slotService,
      rpc,
      ...(rpcFallback !== undefined ? { rpcFallback } : {}),
      watchMode,
      explicitVotes,
      topN,
      intervalMs: config.SLOT_INGEST_INTERVAL_MS,
      finalityBuffer: config.SLOT_FINALITY_BUFFER,
      logger,
    }),
    // +2s: let the epoch watcher's first tick land before slot ingest
    // starts reading the schedule.
    initialDelayMs: 2_000,
  });
  scheduler.register({
    ...createFeeIngesterJob({
      epochService,
      epochsRepo,
      validatorService,
      feeService,
      statsRepo,
      watchedDynamicRepo,
      rpc,
      ...(rpcFallback !== undefined ? { rpcFallback } : {}),
      watchMode,
      explicitVotes,
      topN,
      intervalMs: config.FEE_INGEST_INTERVAL_MS,
      batchSize: config.FEE_INGEST_BATCH_SIZE,
      finalityBuffer: config.SLOT_FINALITY_BUFFER,
      logger,
    }),
    // +6s: the heaviest steady-state RPC consumer (`getBlock` batches);
    // give it room after slot ingest.
    initialDelayMs: 6_000,
  });
  scheduler.register(
    createAggregatesComputerJob({
      epochService,
      validatorService,
      aggregatesRepo,
      watchMode,
      explicitVotes,
      topN,
      // Aggregates roll forward slowly enough that a 5-minute tick is plenty.
      intervalMs: config.AGGREGATES_INTERVAL_MS,
      logger,
    }),
  );
  scheduler.register({
    ...createIncomeReconcilerJob({
      epochService,
      epochsRepo,
      validatorService,
      feeService,
      slotService,
      statsRepo,
      watchedDynamicRepo,
      rpc,
      ...(rpcFallback !== undefined ? { rpcFallback } : {}),
      watchMode,
      explicitVotes,
      topN,
      intervalMs: config.CLOSED_EPOCH_RECONCILE_INTERVAL_MS,
      batchSize: config.FEE_INGEST_BATCH_SIZE,
      logger,
    }),
    // +12s: closed-epoch backfill, also `getBlock`-heavy but not
    // latency-sensitive — happy to wait out the live-path jobs.
    initialDelayMs: 12_000,
  });

  scheduler.register({
    ...createValidatorInfoRefreshJob({
      epochService,
      validatorService,
      validatorsRepo,
      watchMode,
      explicitVotes,
      topN,
      intervalMs: config.VALIDATOR_INFO_INTERVAL_MS,
      logger,
    }),
    // +20s: one RPC per watched validator; off the cold-start path.
    initialDelayMs: 20_000,
  });

  // Cluster-wide on-chain validator-info ingester. Sibling to the
  // watched-set `validator-info-refresh` above, but pulls the WHOLE
  // published cluster in one `getConfigProgramAccounts` so
  // `/v1/validators/search` can find ANY validator by moniker — not
  // just the watched/added subset. See the job docstring.
  scheduler.register({
    ...createValidatorInfoBulkIngesterJob({
      validatorService,
      intervalMs: config.VALIDATOR_INFO_BULK_INTERVAL_MS,
      logger,
    }),
    // +120s: a single ~3 MB getProgramAccounts against the primary
    // RPC — the heaviest single payload in the stagger, and not
    // latency-sensitive (6 h cadence), so it boots last, well clear
    // of the cold-start live-path ingest jobs.
    initialDelayMs: 120_000,
  });

  // DEPRECATED — `cluster-nodes-ingester` registration removed.
  //
  // The gossip-version-string regex classifier in
  // `services/client-kind.ts#classifyClient` can only emit 7 base
  // kinds (agave / jito_solana / firedancer / frankendancer / paladin
  // / sig / unknown); it CANNOT distinguish the 7 additional
  // fork variants (agave_bam, harmonic_*, firebam, raiku, …) that
  // ship the same upstream version string as their base client.
  // Running this job alongside `validators-app-client-ingester`
  // (which CAN distinguish all 14 canonical variants via gossip
  // CRDS decoding) produced a livelock: validators-app would write
  // `agave_bam`, cluster-nodes would overwrite it with `agave`
  // 30 minutes later, validators-app would re-write 6 h after that,
  // cluster-nodes again — average steady state was the WRONG
  // classification because cluster-nodes runs 12× more often.
  //
  // Disabling cluster-nodes-ingester eliminates the livelock.
  // Cost: a brand-new validator joining the cluster waits up to
  // `VALIDATORS_APP_INTERVAL_MS` (2 h) before getting its first
  // canonical classification instead of up to
  // `CLUSTER_NODES_INTERVAL_MS` (30 min) for its first regex
  // classification. The DB column has a `'unknown'` default for
  // the interim period.
  //
  // The job + service code is intentionally kept in-tree so an
  // operator can re-register here in one line if validators.app
  // becomes unreliable (the regex classifier degrades gracefully
  // — base kind is still a useful signal even without specific
  // variants).

  // Phase 4 — wallet-activity ingester (unified). Single job that
  // walks `getSignaturesForAddress` newest-first, calls
  // `getTransactionFeeAndPayer` per sig, filters for outgoing-
  // only via `feePayer === walletPubkey`, and writes both
  // `tx_count` + `tx_fees_lamports` for the day in one upsert.
  // Tiered RPC routing inside the service: primary for the
  // once-per-wallet 365-day initial walk + backfill-mode walks,
  // archive for routine incremental ticks. See the service
  // docstring for the routing table.
  const operatorWalletsRepo = new OperatorWalletsRepository(pool);
  const walletActivityRepo = new WalletActivityRepository(pool);
  const walletActivityIngester = new WalletActivityIngesterService(
    {
      primaryRpc: rpc,
      ...(rpcArchive !== undefined ? { archiveRpc: rpcArchive } : {}),
      repo: walletActivityRepo,
      cursors: cursorsRepo,
      logger,
    },
    { maxFeeFetchesPerTick: config.WALLET_FEE_BACKFILL_PER_TICK_LIMIT },
  );
  scheduler.register({
    ...createWalletActivityIngesterJob({
      operatorWalletsRepo,
      ingester: walletActivityIngester,
      intervalMs: config.WALLET_ACTIVITY_INTERVAL_MS,
      logger,
    }),
    // +45s: the burstiest cold-start job — one initial-walk per
    // registered operator wallet calls hundreds of
    // `getTransactionFeeAndPayer` against the primary endpoint.
    // Delayed boot start keeps the primary RPC from getting a
    // synchronous burst alongside the live-path ingest jobs.
    initialDelayMs: 45_000,
  });
  logger.info(
    {
      intervalMs: config.WALLET_ACTIVITY_INTERVAL_MS,
      perTickLimit: config.WALLET_FEE_BACKFILL_PER_TICK_LIMIT,
      archiveRpcConfigured: rpcArchive !== undefined,
    },
    rpcArchive !== undefined
      ? 'wallet-activity-ingester enabled (tiered: primary for initial/backfill, archive for incremental)'
      : 'wallet-activity-ingester enabled (primary RPC only; SOLANA_ARCHIVE_RPC_URL not set)',
  );

  // Tenure true-age — pulls stakewiz `first_epoch_with_stake` into
  // `validators.genesis_epoch` so the hub Tenure card shows real
  // on-chain age, not indexer-relative age. One bulk HTTP call per
  // tick; off the RPC path entirely.
  scheduler.register({
    ...createStakewizTenureIngesterJob({
      stakewizClient: new StakewizClient({ logger }),
      validatorsRepo,
      intervalMs: config.STAKEWIZ_TENURE_INTERVAL_MS,
      logger,
    }),
    // +60s: not on the RPC path and not latency-sensitive (genesis
    // epoch is immutable) — last in the stagger.
    initialDelayMs: 60_000,
  });

  // Phase 2-extension — canonical client-kind classifier from
  // validators.app. Sibling to `cluster-nodes-ingester` (regex
  // classifier from gossip version strings). Fixed 6 h cadence —
  // see the job's docstring for the two-classifier rationale.
  scheduler.register({
    ...createValidatorsAppClientIngesterJob({
      validatorsAppClient: new ValidatorsAppClient({ logger }),
      validatorsRepo,
      intervalMs: config.VALIDATORS_APP_INTERVAL_MS,
      logger,
    }),
    // +90s: last in the stagger. External HTTP, not RPC-critical,
    // 6 h cadence so the boot tick doesn't compete with the
    // primary-path jobs for outbound bandwidth.
    initialDelayMs: 90_000,
  });

  // Migration 0045 — tier-snapshot ingester. Persists each tracked
  // validator's tier composite for the latest CLOSED epoch so the
  // profile surface can render movement + history. Forward-only; the
  // cursor check makes most ticks a cheap no-op (a closed epoch only
  // appears every ~2 days). Pure SQL — no RPC — but it reads the same
  // history + cohort the /tier endpoint does, so it stays off the
  // cold-start path.
  scheduler.register({
    ...createTierSnapshotIngesterJob({
      statsRepo,
      epochsRepo,
      validatorsRepo,
      cursorsRepo,
      tierSnapshotsRepo,
      intervalMs: config.TIER_SNAPSHOT_INTERVAL_MS,
      logger,
    }),
    // +105s: behind the validators-app ingester. Cheap cursor check on
    // most ticks; the once-per-closed-epoch heavy pass is not latency-
    // sensitive (the tier itself only moves on an epoch boundary).
    initialDelayMs: 105_000,
  });

  shutdown.register('scheduler', async () => {
    await scheduler.stop();
  });

  scheduler.start();
  logger.info({ jobs: scheduler.size }, 'worker:scheduler-started');

  // Worker-process Prometheus `/metrics` listener. The API process owns
  // `METRICS_PORT`; the worker can't share that port (both processes
  // load the same env), and `prom-client` registries are per-process —
  // counters the scheduler increments (`jobs_executed_total{outcome}`,
  // `jobs_tick_duration_seconds`) only show up here. Plain node `http`
  // is enough — the worker has no other HTTP surface and pulling in
  // Fastify just for one route is wasted weight.
  if (config.WORKER_METRICS_PORT > 0) {
    const metricsServer = createHttpServer((req, res) => {
      if (req.url !== '/metrics' || req.method !== 'GET') {
        res.statusCode = 404;
        res.end();
        return;
      }
      metricsRegistry
        .metrics()
        .then((body) => {
          res.statusCode = 200;
          res.setHeader('Content-Type', metricsRegistry.contentType);
          res.end(body);
        })
        .catch((err: unknown) => {
          logger.error({ err }, 'worker:metrics-listener-render-failed');
          res.statusCode = 500;
          res.end();
        });
    });
    await new Promise<void>((resolve, reject) => {
      metricsServer.once('error', reject);
      metricsServer.listen(config.WORKER_METRICS_PORT, '0.0.0.0', () => {
        metricsServer.removeListener('error', reject);
        resolve();
      });
    });
    logger.info({ port: config.WORKER_METRICS_PORT }, 'worker:metrics-listener-started');
    shutdown.register('worker-metrics-listener', async () => {
      await new Promise<void>((resolve) => {
        metricsServer.close(() => resolve());
      });
    });
  }

  // Optional Yellowstone gRPC block subscriber. Runs alongside the
  // polling-path fee-ingester rather than replacing it — gRPC handles
  // the current epoch's blocks at stream latency, JSON-RPC handles
  // backfill + reconnect gaps. On any stream failure we keep
  // operating (the next polling tick catches up) so this whole block
  // is best-effort.
  let grpcSubscriber: GrpcBlockSubscriber | undefined;
  if (config.YELLOWSTONE_GRPC_URL !== undefined) {
    // Some providers (AllNodes/publicnode in particular) hand out a
    // single URL with the auth token embedded as the path suffix:
    //   https://host/<token>
    // Yellowstone clients expect the token in the `x-token` header
    // though, and the endpoint to be the bare origin. Parse the URL
    // and split the two if the path looks like a token. Explicit
    // `YELLOWSTONE_GRPC_X_TOKEN` always wins — users who intentionally
    // configured both should see their explicit value honoured.
    const { endpoint: grpcEndpoint, xToken: grpcXToken } = resolveYellowstoneCredentials(
      config.YELLOWSTONE_GRPC_URL,
      config.YELLOWSTONE_GRPC_X_TOKEN,
      logger,
    );
    void (async (): Promise<void> => {
      try {
        let leaderSlotGate: LiveLeaderSlotGate | null = null;

        const refreshLeaderSlotGate = async (reason: string): Promise<LiveLeaderSlotGate> => {
          const currentInfo = await epochService.syncCurrent();
          const activeVotes = await validatorService.getActiveVotePubkeys(
            watchMode,
            explicitVotes,
            currentInfo.epoch,
            topN !== undefined ? { topN } : undefined,
          );
          const identityMap = await validatorService.getIdentityMap(activeVotes);
          const identities = Array.from(new Set(identityMap.values()));
          const leaderSchedule = await withRpcFallback({
            method: 'getLeaderSchedule',
            logger,
            fallback: rpcFallback,
            context: { epoch: currentInfo.epoch, reason },
            runPrimary: () => rpc.getLeaderSchedule(currentInfo.firstSlot),
            runFallback: (fallback) => fallback.getLeaderSchedule(currentInfo.firstSlot),
          });
          leaderSlotGate = buildLiveLeaderSlotGate({
            epoch: currentInfo.epoch,
            firstSlot: currentInfo.firstSlot,
            lastSlot: currentInfo.lastSlot,
            identities,
            leaderSchedule: leaderSchedule ?? {},
          });
          logger.info(
            {
              epoch: leaderSlotGate.epoch,
              reason,
              identities: leaderSlotGate.identities.length,
              watchedLeaderSlots: leaderSlotGate.slots.size,
            },
            'worker: refreshed gRPC leader-slot gate',
          );
          return leaderSlotGate;
        };

        const initialGate = await refreshLeaderSlotGate('startup');

        grpcSubscriber = new GrpcBlockSubscriber({
          endpoint: grpcEndpoint,
          xToken: grpcXToken,
          shouldHandleSlot: createLiveLeaderSlotFilter({
            getGate: () => leaderSlotGate,
            refreshGate: () => refreshLeaderSlotGate('slot-outside-current-gate'),
            onRefreshError: (err) =>
              logger.warn({ err }, 'worker: gRPC schedule refresh failed, polling will backfill'),
            retryIntervalMs: config.FEE_INGEST_INTERVAL_MS,
          }),
          logger,
          onBlock: async (block) => {
            const gate = leaderSlotGate;
            if (gate === null || block.slot < gate.firstSlot || block.slot > gate.lastSlot) return;

            const expectedLeader = gate.slots.get(block.slot);
            if (expectedLeader === undefined) return;

            const collector = config.BLOCK_FEE_COLLECTORS[expectedLeader];
            if (extractLeaderFees(block.rewards, expectedLeader, collector) === 0n) {
              logger.debug(
                { slot: block.slot, epoch: gate.epoch, expectedLeader },
                'worker: gRPC fee payout could not be attributed, polling will backfill',
              );
              return;
            }

            await feeService.ingestStreamedBlock({
              slot: block.slot,
              epoch: gate.epoch,
              leaderIdentity: expectedLeader,
              blockTime: block.blockTime,
              rewards: block.rewards,
              transactions: block.transactions,
            });
          },
        });
        shutdown.register('grpc-block-subscriber', async () => {
          if (grpcSubscriber !== undefined) await grpcSubscriber.stop();
        });
        await grpcSubscriber.start();
        logger.info(
          {
            endpoint: grpcEndpoint,
            watchCount: initialGate.identities.length,
            watchedLeaderSlots: initialGate.slots.size,
            authenticated: grpcXToken !== undefined,
          },
          'worker: Yellowstone gRPC live-path enabled',
        );
      } catch (err) {
        logger.warn(
          { err },
          'worker: gRPC subscriber failed to start — continuing with polling-only ingestion',
        );
      }
    })();
  }

  // One-shot validator-info backfill — for WATCHED validators only,
  // whose info record hasn't been fetched yet. Strictly scoped to
  // the tracked set (config `VALIDATORS_WATCH_LIST` ∪ dynamic
  // `watched_validators_dynamic`). Scanning the whole `validators`
  // table would pull in every validator we ever saw via
  // `getVoteAccounts` — that's the entire ~2000-validator cluster
  // and is NOT what we want to moniker-fetch. Runs AFTER the
  // scheduler starts so the main pipeline isn't delayed.
  void (async (): Promise<void> => {
    try {
      const currentInfo = await epochService.getCurrent();
      const epochForResolve = currentInfo?.epoch ?? 0;
      const watchedVotes = await validatorService.getActiveVotePubkeys(
        watchMode,
        explicitVotes,
        epochForResolve,
        topN !== undefined ? { topN } : undefined,
      );
      if (watchedVotes.length === 0) {
        logger.debug('worker: no watched validators, skipping info backfill');
        return;
      }
      const identityMap = await validatorService.getIdentityMap(watchedVotes);
      const watchedIdentities = Array.from(new Set(identityMap.values()));
      const needsInfo = await validatorsRepo.findValidatorsWithMissingInfo(watchedIdentities);
      if (needsInfo.length === 0) {
        logger.debug(
          { watchedCount: watchedIdentities.length },
          'worker: all watched validators already have moniker info',
        );
        return;
      }
      logger.info(
        { watchedCount: watchedIdentities.length, toFetch: needsInfo.length },
        'worker: starting one-shot validator-info backfill (watched set only)',
      );
      await validatorService.backfillMissingValidatorInfos(needsInfo);
    } catch (err) {
      logger.warn({ err }, 'worker: validator-info backfill failed (non-fatal)');
    }
  })();
}

/**
 * Refresh once when the stream advances past the cached epoch. Polling fills
 * any blocks received before that schedule is available.
 */
export function createLiveLeaderSlotFilter(args: {
  getGate: () => LiveLeaderSlotGate | null;
  refreshGate: () => Promise<LiveLeaderSlotGate>;
  onRefreshError: (error: unknown) => void;
  retryIntervalMs: number;
}): (slot: Slot) => boolean {
  let refreshing = false;
  let retryAt = 0;
  return (slot) => {
    const gate = args.getGate();
    if (gate !== null && slot <= gate.lastSlot) return gate.slots.has(slot);

    const now = Date.now();
    if (!refreshing && now >= retryAt) {
      refreshing = true;
      retryAt = now + args.retryIntervalMs;
      void args
        .refreshGate()
        .catch(args.onRefreshError)
        .finally(() => {
          refreshing = false;
        });
    }
    return false;
  };
}

export function buildLiveLeaderSlotGate(args: {
  epoch: Epoch;
  firstSlot: Slot;
  lastSlot: Slot;
  identities: IdentityPubkey[];
  leaderSchedule: RpcLeaderSchedule;
}): LiveLeaderSlotGate {
  const identities = Array.from(new Set(args.identities));
  const identitySet = new Set(identities);
  const slots = new Map<Slot, IdentityPubkey>();
  for (const identity of identitySet) {
    const offsets = args.leaderSchedule[identity];
    if (offsets === undefined) continue;
    for (const offset of offsets) {
      const slot = args.firstSlot + offset;
      if (slot < args.firstSlot || slot > args.lastSlot) continue;
      slots.set(slot, identity);
    }
  }
  return {
    epoch: args.epoch,
    firstSlot: args.firstSlot,
    lastSlot: args.lastSlot,
    identities,
    slots,
  };
}

/**
 * Normalise the pair `(YELLOWSTONE_GRPC_URL, YELLOWSTONE_GRPC_X_TOKEN)` into
 * the `(endpoint, xToken)` shape the Yellowstone client expects.
 *
 * Handles the common operator footgun where providers (AllNodes /
 * publicnode, Helius in some docs, etc.) publish a single URL with
 * the auth token baked into the path:
 *
 *   https://solana-yellowstone-grpc.publicnode.com/<64-char-token>
 *
 * Pasted as-is into `YELLOWSTONE_GRPC_URL`, the underlying Yellowstone
 * client sends the token as part of the HTTP path — which the server
 * ignores in favour of the `x-token` header, so the subscription
 * fails with "requires a personal token". The fix operators reach
 * for is to split manually; this helper does it automatically.
 *
 * Priority:
 *   1. Explicit `YELLOWSTONE_GRPC_X_TOKEN` wins if set — operators
 *      who intentionally configured both get what they asked for.
 *   2. Otherwise, if the URL has a non-root path, treat the last
 *      path segment as the implicit x-token and return a clean
 *      origin-only endpoint.
 *   3. Otherwise, pass both through unchanged (unauthenticated mode).
 *
 * Returns a plain object rather than mutating the config so upstream
 * callers can still introspect the original values if needed.
 */
export function resolveYellowstoneCredentials(
  rawUrl: string,
  explicitToken: string | undefined,
  logger: {
    info: (data: unknown, msg: string) => void;
    warn: (data: unknown, msg: string) => void;
  },
): { endpoint: string; xToken: string | undefined } {
  // If both are already split-configured, respect the split.
  if (explicitToken !== undefined && explicitToken.length > 0) {
    return { endpoint: rawUrl, xToken: explicitToken };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    // Malformed URL — let the Yellowstone client error naturally
    // with its own message rather than double-reporting here.
    return { endpoint: rawUrl, xToken: undefined };
  }

  // Path of `/` or empty → nothing to extract, endpoint is already clean.
  const path = parsed.pathname.replace(/^\/+|\/+$/g, '');
  if (path === '') {
    return { endpoint: rawUrl, xToken: undefined };
  }

  // Path-as-token heuristic: treat the path as the implicit x-token.
  // Works for the single-segment `/<token>` shape (publicnode) and
  // gracefully handles multi-segment paths too by joining them back.
  // The backend decides whether the value is a valid token.
  const implicitToken = path;
  const cleanEndpoint = `${parsed.protocol}//${parsed.host}`;

  logger.info(
    { originalUrl: rawUrl, cleanedEndpoint: cleanEndpoint },
    'worker: Yellowstone URL contained a path segment, extracted it as x-token (explicit YELLOWSTONE_GRPC_X_TOKEN not set)',
  );

  return { endpoint: cleanEndpoint, xToken: implicitToken };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startWorker().catch((err: unknown) => {
    console.error('worker failed to start', err);
    process.exit(1);
  });
}
