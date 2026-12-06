import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import {
  HTML_CACHE_CONTROL,
  IMMUTABLE_ASSET_CACHE_CONTROL,
  STATIC_ASSET_CACHE_CONTROL,
} from '../../src/api/cache-headers.js';
import { buildServer } from '../../src/api/server.js';
import type { AppConfig } from '../../src/core/config.js';
import type { GithubGistVerificationService } from '../../src/services/github-gist-verification.service.js';
import type { OperatorWalletVerificationService } from '../../src/services/operator-wallet-verification.service.js';
import type { ValidatorService } from '../../src/services/validator.service.js';
import type { AggregatesRepository } from '../../src/storage/repositories/aggregates.repo.js';
import type { ClaimService } from '../../src/services/claim.service.js';
import type { ClaimsRepository } from '../../src/storage/repositories/claims.repo.js';
import type { EpochsRepository } from '../../src/storage/repositories/epochs.repo.js';
import type { OperatorWalletsRepository } from '../../src/storage/repositories/operator-wallets.repo.js';
import type { ProfilesRepository } from '../../src/storage/repositories/profiles.repo.js';
import type { ProcessedBlocksRepository } from '../../src/storage/repositories/processed-blocks.repo.js';
import type { SimdDiscussionsRepository } from '../../src/storage/repositories/simd-discussions.repo.js';
import type { SimdProposalsRepository } from '../../src/storage/repositories/simd-proposals.repo.js';
import type { StatsRepository } from '../../src/storage/repositories/stats.repo.js';
import type { TierSnapshotsRepository } from '../../src/storage/repositories/tier-snapshots.repo.js';
import type { ValidatorClaimEventsRepository } from '../../src/storage/repositories/validator-claim-events.repo.js';
import type { ValidatorGithubRepository } from '../../src/storage/repositories/validator-github.repo.js';
import type { ValidatorsRepository } from '../../src/storage/repositories/validators.repo.js';
import type { WalletActivityRepository } from '../../src/storage/repositories/wallet-activity.repo.js';
import type { WatchedDynamicRepository } from '../../src/storage/repositories/watched-dynamic.repo.js';
import {
  FakeAggregatesRepo,
  FakeEpochsRepo,
  FakePool,
  FakeProcessedBlocksRepo,
  FakeStatsRepo,
  FakeValidatorService,
  FakeValidatorsRepo,
  FakeWatchedDynamicRepo,
  makeEpochInfo,
} from '../unit/api/_fakes.js';

const silent = pino({ level: 'silent' });

function makeConfig(): AppConfig {
  // Enough of AppConfig to satisfy buildServer.
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    HTTP_PORT: 8080,
    HTTP_HOST: '0.0.0.0',
    METRICS_PORT: 0,
    WORKER_METRICS_PORT: 0,
    SITE_URL: 'https://test.example.com',
    SITE_NAME: 'TestSite',
    SOLANA_RPC_URL: 'https://example.invalid',
    SOLANA_RPC_TIMEOUT_MS: 30_000,
    SOLANA_RPC_CONCURRENCY: 4,
    SOLANA_RPC_MAX_RETRIES: 3,
    SOLANA_RPC_CREDITS_PER_SEC: 0,
    SOLANA_RPC_BURST_CREDITS: 0,
    API_RATE_LIMIT_MAX: 60,
    API_RATE_LIMIT_WINDOW_MS: 60_000,
    TRUST_PROXY_HOPS: 0,
    POSTGRES_URL: 'postgres://localhost/x',
    POSTGRES_POOL_SIZE: 10,
    POSTGRES_STATEMENT_TIMEOUT_MS: 10_000,
    BLOCK_FEE_COLLECTORS: {},
    VALIDATORS_WATCH_LIST: { mode: 'explicit', votes: [] },
    EPOCH_WATCH_INTERVAL_MS: 30_000,
    SLOT_INGEST_INTERVAL_MS: 60_000,
    FEE_INGEST_INTERVAL_MS: 30_000,
    FEE_INGEST_BATCH_SIZE: 50,
    AGGREGATES_INTERVAL_MS: 300_000,
    CLOSED_EPOCH_RECONCILE_INTERVAL_MS: 4 * 60 * 60 * 1000,
    VALIDATOR_INFO_INTERVAL_MS: 6 * 60 * 60 * 1000,
    VALIDATOR_INFO_BULK_INTERVAL_MS: 6 * 60 * 60 * 1000,
    CLUSTER_NODES_INTERVAL_MS: 30 * 60 * 1000,
    WALLET_ACTIVITY_INTERVAL_MS: 6 * 60 * 60 * 1000,
    WALLET_FEE_BACKFILL_INTERVAL_MS: 60 * 60 * 1000,
    WALLET_FEE_BACKFILL_PER_TICK_LIMIT: 500,
    VALIDATORS_APP_INTERVAL_MS: 2 * 60 * 60 * 1000,
    ANTHROPIC_MODEL: 'claude-sonnet-4-6',
    SIMD_CURATION_INTERVAL_MS: 12 * 60 * 60 * 1000,
    STAKEWIZ_TENURE_INTERVAL_MS: 24 * 60 * 60 * 1000,
    TIER_SNAPSHOT_INTERVAL_MS: 30 * 60 * 1000,
    SLOT_FINALITY_BUFFER: 32,
    SHUTDOWN_TIMEOUT_MS: 15_000,
  };
}

/**
 * The server now demands the on-demand track wiring (`watchedDynamic` +
 * `services.validator`). The smoke test doesn't exercise the track path
 * itself — dedicated route tests cover that — so we bolt on the stub
 * fakes just to satisfy DI.
 */
function makeDeps(): Parameters<typeof buildServer>[0] {
  const pool = new FakePool('ok');
  return {
    config: makeConfig(),
    logger: silent,
    pool: pool as unknown as pg.Pool,
    repos: {
      validators: new FakeValidatorsRepo() as unknown as ValidatorsRepository,
      epochs: new FakeEpochsRepo() as unknown as EpochsRepository,
      stats: new FakeStatsRepo() as unknown as StatsRepository,
      processedBlocks: new FakeProcessedBlocksRepo() as unknown as ProcessedBlocksRepository,
      aggregates: new FakeAggregatesRepo() as unknown as AggregatesRepository,
      watchedDynamic: new FakeWatchedDynamicRepo() as unknown as WatchedDynamicRepository,
      // Stub: the smoke test doesn't exercise the claim/profile
      // route either — a no-op `findOptedOutVotes` is enough to
      // satisfy the leaderboard route's optional chain.
      profiles: {
        findOptedOutVotes: async () => new Set<string>(),
        findByVote: async () => null,
        upsert: async () => {},
      } as unknown as ProfilesRepository,
      // Stub: same shape — no claimed validators in the smoke test
      // bootstrap; the leaderboard's optional `claimsRepo.findClaimedVotes`
      // call returns an empty Set.
      claims: {
        findClaimedVotes: async () => new Set<string>(),
        findByVote: async () => null,
        upsert: async () => {},
        bumpNonce: async () => {},
      } as unknown as ClaimsRepository,
      // Stub: SEC-M4 audit log. The smoke test never hits a
      // claim-surface mutation or the `/v1/claims/:vote/audit` read,
      // so a no-op `append` + empty `listByVote` satisfy DI.
      validatorClaimEvents: {
        append: async () => {},
        listByVote: async () => [],
      } as unknown as ValidatorClaimEventsRepository,
      // Stubs: the Phase 3-6 repos (Claim v2, wallet-activity,
      // SIMD proposals/discussions) are wired into `buildServer`
      // unconditionally. The smoke test never hits the routes that
      // read them — it boots the server and probes /healthz, the SEO
      // surfaces, and /mcp — so empty objects satisfy the DI
      // signature without modelling any behaviour, same as the
      // `profiles` / `claims` / `claim` stubs above.
      validatorGithub: {} as unknown as ValidatorGithubRepository,
      operatorWallets: {} as unknown as OperatorWalletsRepository,
      walletActivity: {} as unknown as WalletActivityRepository,
      simdProposals: {} as unknown as SimdProposalsRepository,
      simdDiscussions: {} as unknown as SimdDiscussionsRepository,
      // Stub: migration-0045 tier snapshots. The smoke test never hits
      // the /tier trend or /tier/history surfaces, so a no-op
      // findByVote/findLatestTwo satisfies DI.
      tierSnapshots: {
        findByVote: async () => [],
        findLatestTwo: async () => [],
      } as unknown as TierSnapshotsRepository,
    },
    services: {
      validator: new FakeValidatorService() as unknown as ValidatorService,
      // Stub: claim service is only invoked by the /v1/claims/:vote
      // mutating endpoints; the smoke test boots the server and hits
      // /healthz, so nothing reaches claimService in practice. The
      // empty object satisfies the TypeScript constructor signature.
      claim: {} as unknown as ClaimService,
      // Stubs: Claim v2 verification services — only invoked by the
      // PUT /v1/claims/:vote/github + POST /v1/claims/:vote/wallets
      // endpoints, which the smoke test never reaches.
      githubGist: {} as unknown as GithubGistVerificationService,
      operatorWallet: {} as unknown as OperatorWalletVerificationService,
    },
  };
}

describe('smoke: api server boots and routes 200/degraded', () => {
  it('returns a healthz response without blowing up', async () => {
    const app = await buildServer(makeDeps());

    try {
      const res = await app.inject({ method: 'GET', url: '/healthz' });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { status: string; checks: { db: string } };
      expect(['ok', 'degraded']).toContain(body.status);
      expect(body.checks.db).toBe('ok');
    } finally {
      await app.close();
    }
  });

  it('routes /v1/epoch/current through the same app', async () => {
    const app = await buildServer(makeDeps());

    try {
      const res = await app.inject({ method: 'GET', url: '/v1/epoch/current' });
      expect(res.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('an unknown /v1/* path returns a JSON 404 envelope, not the SPA HTML shell (REST-M9)', async () => {
    // Regression guard: the `setNotFoundHandler` SPA fallback only
    // fires WITH a UI build dir, and it must NOT serve `spa-fallback.html`
    // for `/v1/*` — an unknown API path has to 404 with the JSON
    // error envelope so a typed client never parses an HTML body as
    // a 200. The conditional route registration that originally
    // motivated this finding is gone (deps are required, all routes
    // always register), but the `/v1/` guard inside the handler
    // still has to hold — this asserts it positively.
    const uiDir = await mkdtemp(join(tmpdir(), 'whoearns-ui-build-'));
    await writeFile(join(uiDir, 'index.html'), '<!doctype html><title>WhoEarns</title>');
    await writeFile(join(uiDir, 'spa-fallback.html'), '<!doctype html><title>WhoEarns SPA</title>');
    const deps = makeDeps();
    deps.uiBuildDir = uiDir;
    const app = await buildServer(deps);

    try {
      // Browser-style Accept header — the exact case where the SPA
      // fallback is tempted to fire. It must still 404-as-JSON for /v1/*.
      const res = await app.inject({
        method: 'GET',
        url: '/v1/this-route-does-not-exist',
        headers: { accept: 'text/html,application/xhtml+xml' },
      });
      expect(res.statusCode).toBe(404);
      expect(res.headers['content-type']).toMatch(/^application\/json/);
      const body = res.json() as { error?: { code?: string } };
      expect(body.error?.code).toBe('not_found');
      // Belt-and-braces: the body is the JSON envelope, not the shell.
      expect(res.body).not.toContain('<!doctype html');

      // A non-/v1/ unknown path with the same Accept SHOULD get the
      // SPA shell — confirms the guard is path-scoped, not blanket-off.
      const spa = await app.inject({
        method: 'GET',
        url: '/some-client-route',
        headers: { accept: 'text/html' },
      });
      expect(spa.statusCode).toBe(200);
      expect(spa.headers['content-type']).toMatch(/^text\/html/);
    } finally {
      await app.close();
      await rm(uiDir, { recursive: true, force: true });
    }
  });

  it('serves immutable assets for one year while keeping HTML revalidated', async () => {
    const uiDir = await mkdtemp(join(tmpdir(), 'whoearns-ui-build-'));
    await mkdir(join(uiDir, '_app', 'immutable', 'entry'), { recursive: true });
    await mkdir(join(uiDir, '_app'), { recursive: true });
    await mkdir(join(uiDir, 'brand'), { recursive: true });
    await writeFile(join(uiDir, 'index.html'), '<!doctype html><title>WhoEarns</title>');
    await writeFile(join(uiDir, 'spa-fallback.html'), '<!doctype html><title>WhoEarns</title>');
    await writeFile(join(uiDir, '_app', 'env.js'), 'export {};');
    await writeFile(join(uiDir, '_app', 'immutable', 'entry', 'start.fake.js'), 'export {};');
    await writeFile(join(uiDir, 'brand', 'logo.svg'), '<svg></svg>');

    const deps = makeDeps();
    deps.uiBuildDir = uiDir;
    const app = await buildServer(deps);

    try {
      const asset = await app.inject({
        method: 'GET',
        url: '/_app/immutable/entry/start.fake.js',
      });
      expect(asset.statusCode).toBe(200);
      expect(asset.headers['cache-control']).toBe(IMMUTABLE_ASSET_CACHE_CONTROL);

      const html = await app.inject({ method: 'GET', url: '/' });
      expect(html.statusCode).toBe(200);
      expect(html.headers['cache-control']).toBe(HTML_CACHE_CONTROL);

      const env = await app.inject({ method: 'GET', url: '/_app/env.js' });
      expect(env.statusCode).toBe(200);
      expect(env.headers['cache-control']).toBe(HTML_CACHE_CONTROL);

      const brand = await app.inject({ method: 'GET', url: '/brand/logo.svg' });
      expect(brand.statusCode).toBe(200);
      expect(brand.headers['cache-control']).toBe(STATIC_ASSET_CACHE_CONTROL);
    } finally {
      await app.close();
      await rm(uiDir, { recursive: true, force: true });
    }
  });

  // ─────────────── Phase 2 SEO route smoke tests ───────────────
  // Each verifies the route registers, returns the right content-type,
  // and (where it matters) bakes the configured SITE_URL into the body
  // — catching the "I forgot to template the URL" regression early.

  it('serves /sitemap.xml with the configured SITE_URL', async () => {
    const app = await buildServer(makeDeps());
    try {
      const res = await app.inject({ method: 'GET', url: '/sitemap.xml' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toMatch(/^application\/xml/);
      // Has at least the static homepage entry, scoped to SITE_URL.
      expect(res.body).toContain('<loc>https://test.example.com/</loc>');
      expect(res.body).toContain('<urlset');
    } finally {
      await app.close();
    }
  });

  it('serves /robots.txt with AI-crawler whitelist + sitemap pointer', async () => {
    const app = await buildServer(makeDeps());
    try {
      const res = await app.inject({ method: 'GET', url: '/robots.txt' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toMatch(/^text\/plain/);
      expect(res.body).toContain('User-agent: GPTBot');
      expect(res.body).toContain('User-agent: ClaudeBot');
      expect(res.body).toContain('Sitemap: https://test.example.com/sitemap.xml');
    } finally {
      await app.close();
    }
  });

  it('serves /llms.txt and /llms-full.txt with absolute URLs', async () => {
    const app = await buildServer(makeDeps());
    try {
      const llms = await app.inject({ method: 'GET', url: '/llms.txt' });
      expect(llms.statusCode).toBe(200);
      expect(llms.body).toContain('https://test.example.com/');
      // Header echoes the configured SITE_NAME — not a literal brand
      // string — so a fork rebrand only needs the env change, no
      // test edits.
      expect(llms.body).toContain('# TestSite');

      const full = await app.inject({ method: 'GET', url: '/llms-full.txt' });
      expect(full.statusCode).toBe(200);
      expect(full.body).toContain('Streamable HTTP');
      expect(full.body).toContain('https://test.example.com');
      expect(full.body).toContain('window=live_trend');
      expect(full.body).toContain('income_per_slot');
      expect(full.body).toContain('/v1/validators/search');
      expect(full.body).not.toContain('Ranked validators for the latest\n  closed epoch');
    } finally {
      await app.close();
    }
  });

  it('serves /.well-known/ai-plugin.json with templated URLs', async () => {
    const app = await buildServer(makeDeps());
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/.well-known/ai-plugin.json',
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toMatch(/^application\/json/);
      const body = res.json() as { api: { url: string }; legal_info_url: string };
      expect(body.api.url).toBe('https://test.example.com/openapi.yaml');
      expect(body.legal_info_url).toBe('https://test.example.com/about');
    } finally {
      await app.close();
    }
  });

  it('serves /openapi.yaml with the patched servers[0].url', async () => {
    const app = await buildServer(makeDeps());
    try {
      const res = await app.inject({ method: 'GET', url: '/openapi.yaml' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toMatch(/^application\/yaml/);
      // The patched server URL must be the active deployment's
      // SITE_URL — never the default "0base" URL or the unrewritten
      // value from `docs/openapi.yaml`.
      expect(res.body).toContain('url: https://test.example.com');
      expect(res.body).toContain('title: TestSite API');
      // Spot-check that the rest of the document round-tripped.
      expect(res.body).toMatch(/openapi: ['"]?3\./);
    } finally {
      await app.close();
    }
  });

  it('/metrics is NOT exposed on the main port (cluster-internal pattern)', async () => {
    // The metrics endpoint moved off the main API port — see
    // METRICS_PORT in config.ts. A request to /metrics on the main
    // port should fall through to the standard 404 envelope. This
    // guards against accidental regressions that re-expose counters
    // on the public ingress.
    const app = await buildServer(makeDeps());
    try {
      const res = await app.inject({ method: 'GET', url: '/metrics' });
      expect(res.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('starts a separate metrics listener when METRICS_PORT is set', async () => {
    // Pick a random high port to avoid clashes with whatever else
    // is listening on the test host (CI might have port 9091 in use).
    const port = 30000 + Math.floor(Math.random() * 20000);
    const deps = makeDeps();
    deps.config = { ...deps.config, METRICS_PORT: port };
    const app = await buildServer(deps);
    try {
      // Hit the metrics port directly with a real HTTP request — we
      // can't use Fastify's `app.inject` because it only exercises
      // the main app's request pipeline.
      const res = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type') ?? '').toMatch(/text\/plain/);
      const body = await res.text();
      expect(body).toContain('http_requests_total');
      expect(body).toContain('process_cpu_user_seconds_total');
    } finally {
      // Closing the main app fires the onClose hook that tears down
      // the metrics listener too — verifies the cleanup contract.
      await app.close();
    }
  });

  it('responds to MCP tools/list over Streamable HTTP', async () => {
    const app = await buildServer(makeDeps());
    try {
      // JSON-RPC `tools/list` is the cheapest probe: doesn't hit any
      // repo, just enumerates the registered tools. If MCP plumbing
      // is wired wrong this 500s; if the SDK is happy we get back
      // six tool names. The MCP Inspector and Claude Desktop both
      // start with this exact request.
      const res = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          'content-type': 'application/json',
          // Streamable-HTTP transport responds with SSE by default;
          // `enableJsonResponse: true` in the route lets us also
          // accept plain JSON, but the client still has to ask for
          // it via Accept.
          accept: 'application/json, text/event-stream',
        },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        result?: { tools: Array<{ name: string }> };
      };
      const toolNames = (body.result?.tools ?? []).map((t) => t.name).sort();
      expect(toolNames).toEqual([
        'get_current_epoch',
        'get_leaderboard',
        'get_validator',
        'get_validator_badges',
        'get_validator_leader_slots',
        'get_validator_tier',
      ]);
    } finally {
      await app.close();
    }
  });

  it('returns current epoch slotsElapsed with the same inclusive clamp as /v1/epoch/current', async () => {
    const deps = makeDeps();
    const epochs = deps.repos.epochs as unknown as FakeEpochsRepo;
    epochs.rows.set(
      500,
      makeEpochInfo(500, 1_000, 1_099, {
        isClosed: false,
        currentSlot: 1_150,
      }),
    );
    const app = await buildServer(deps);
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'get_current_epoch', arguments: {} },
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { result?: { content?: Array<{ text?: string }> } };
      const payload = JSON.parse(body.result?.content?.[0]?.text ?? '{}') as {
        slotsElapsed?: number;
      };
      expect(payload.slotsElapsed).toBe(100);
    } finally {
      await app.close();
    }
  });

  it('rejects public MCP streaming verbs', async () => {
    const app = await buildServer(makeDeps());
    try {
      const res = await app.inject({ method: 'GET', url: '/mcp' });
      expect(res.statusCode).toBe(405);
      expect(res.headers.allow).toBe('POST');
    } finally {
      await app.close();
    }
  });

  it('rate-limits MCP calls because the endpoint is public', async () => {
    const deps = makeDeps();
    deps.config = { ...deps.config, API_RATE_LIMIT_MAX: 1, API_RATE_LIMIT_WINDOW_MS: 60_000 };
    const app = await buildServer(deps);
    try {
      const request = {
        method: 'POST' as const,
        url: '/mcp',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      };
      expect((await app.inject(request)).statusCode).toBe(200);
      expect((await app.inject(request)).statusCode).toBe(429);
    } finally {
      await app.close();
    }
  });
});
