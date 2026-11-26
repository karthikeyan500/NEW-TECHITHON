import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeRankedLeaderboard,
  computeTeamEconomyStats,
  DEFAULT_ROOM_SETTINGS,
  isRenderableImageSrc,
  type EconomyTransaction,
  type Team,
} from '../src/shared/types.ts';
import {
  buildPublicSnapshotFromDocs,
  canAutoCloseAuctionAt,
  parseCsvLines,
  resolveAnswerDurationSec,
  resolveAuctionDurationSec,
  sanitizeImageOrEmoji,
} from '../src/lib/firestoreAuction.ts';
import { computeCountdownRemainingMs } from '../src/lib/useServerCountdown.ts';

const BASE_URL = process.env.TEST_URL || 'http://127.0.0.1:3000';

function makeTeam(overrides: Partial<Team>): Team {
  return {
    id: 'team_default',
    roomId: 'room_1',
    teamName: 'Default Team',
    nameSlug: 'default-team',
    coinBalance: 100,
    points: 0,
    correctCount: 0,
    wrongCount: 0,
    answerSessionsCount: 0,
    totalResponseTimeMs: 0,
    connectionStatus: 'ONLINE',
    participationStatus: 'ACTIVE',
    joinedAt: 1000,
    lastSeenAt: 1000,
    ...overrides,
  };
}

async function testLiveServerEndpoints(): Promise<void> {
  const healthRes = await fetch(`${BASE_URL}/api/health`);
  assert.equal(healthRes.status, 200, '/api/health must return 200');
  const healthJson = (await healthRes.json()) as { ok: boolean; serverTime: number };
  assert.equal(healthJson.ok, true);
  assert.ok(typeof healthJson.serverTime === 'number' && healthJson.serverTime > 0);

  const configRes = await fetch(`${BASE_URL}/api/config`);
  assert.equal(configRes.status, 200, '/api/config must return 200');
  const configJson = (await configRes.json()) as { shareBaseUrl: string };
  assert.ok(typeof configJson.shareBaseUrl === 'string' && configJson.shareBaseUrl.startsWith('http'));

  const routes = ['/', '/create-room', '/host', '/join', '/team', '/audience', '/leaderboard', '/about'];
  for (const route of routes) {
    const res = await fetch(`${BASE_URL}${route}`);
    assert.equal(res.status, 200, `SPA route ${route} must serve 200 OK`);
    const html = await res.text();
    assert.ok(html.includes('TECH AUCTION 2026'), `Route ${route} HTML must include app title`);
  }
}

function testDefaultEconomySettings(): void {
  assert.equal(DEFAULT_ROOM_SETTINGS.startingCoins, 100);
  assert.equal(DEFAULT_ROOM_SETTINGS.startingPoints, 0);
  assert.equal(DEFAULT_ROOM_SETTINGS.correctCoinReward, 10);
  assert.equal(DEFAULT_ROOM_SETTINGS.correctPointReward, 20);
  assert.equal(DEFAULT_ROOM_SETTINGS.wrongCoinPenalty, 10);
  assert.equal(DEFAULT_ROOM_SETTINGS.wrongPointPenalty, 10);
  assert.equal(DEFAULT_ROOM_SETTINGS.deductWinningBid, true);
}

function testLeaderboardPointsOnlyAndTieBreaker(): void {
  const teams: Team[] = [
    // Low points, huge coin balance -> MUST NOT outrank higher-points teams
    makeTeam({
      id: 't_rich_low_pts',
      teamName: 'Coin Hoarders',
      coinBalance: 9999,
      points: 10,
      totalResponseTimeMs: 1200,
    }),
    // Higher points, slower time
    makeTeam({
      id: 't_slower',
      teamName: 'Vector Pilots',
      coinBalance: 5,
      points: 40,
      totalResponseTimeMs: 4200,
    }),
    // Same highest points, faster time -> Rank #1
    makeTeam({
      id: 't_fastest',
      teamName: 'Quantum Bidders',
      coinBalance: 0,
      points: 40,
      totalResponseTimeMs: 2100,
    }),
    // Identical points and identical response time to t_slower -> tied rank #2
    makeTeam({
      id: 't_tied',
      teamName: 'Alpha Nodes',
      coinBalance: 500,
      points: 40,
      totalResponseTimeMs: 4200,
    }),
    // Removed team must not appear
    makeTeam({
      id: 't_removed',
      teamName: 'Disqualified',
      coinBalance: 5000,
      points: 999,
      participationStatus: 'REMOVED',
    }),
  ];

  const ranked = computeRankedLeaderboard(teams);
  assert.equal(ranked.length, 4, 'Removed team must be excluded from leaderboard');
  assert.equal(ranked[0].teamId, 't_fastest');
  assert.equal(ranked[0].rank, 1);
  assert.equal(ranked[1].teamId, 't_tied');
  assert.equal(ranked[1].rank, 2);
  assert.equal(ranked[2].teamId, 't_slower');
  assert.equal(ranked[2].rank, 2, 'Equal points & equal response time must share rank');
  assert.equal(ranked[3].teamId, 't_rich_low_pts');
  assert.equal(ranked[3].rank, 4, 'Rank after a 2-way tie at #2 must advance to #4');
  assert.equal(ranked[0].coinBalance, 0, 'Leaderboard entry preserves available coins for display');
  assert.equal(ranked[3].coinBalance, 9999);
}

function testSeparateCoinAndPointEconomyStats(): void {
  const txs: EconomyTransaction[] = [
    {
      id: 'tx1',
      roomId: 'r1',
      teamId: 'teamA',
      teamName: 'Team A',
      currencyType: 'COINS',
      transactionType: 'BID_DEDUCTION',
      previousBalance: 100,
      configuredChange: -35,
      actualChange: -35,
      newBalance: 65,
      reason: 'Winning bid deducted',
      itemId: 'i1',
      itemName: 'GPU Node',
      auctionId: 'a1',
      hostId: 'h1',
      timestamp: 1000,
    },
    {
      id: 'tx2',
      roomId: 'r1',
      teamId: 'teamA',
      teamName: 'Team A',
      currencyType: 'COINS',
      transactionType: 'CORRECT_REWARD',
      previousBalance: 65,
      configuredChange: 10,
      actualChange: 10,
      newBalance: 75,
      reason: 'CORRECT answer',
      itemId: 'i1',
      itemName: 'GPU Node',
      auctionId: 'a1',
      hostId: 'h1',
      timestamp: 1001,
    },
    {
      id: 'tx3',
      roomId: 'r1',
      teamId: 'teamA',
      teamName: 'Team A',
      currencyType: 'POINTS',
      transactionType: 'CORRECT_REWARD',
      previousBalance: 0,
      configuredChange: 20,
      actualChange: 20,
      newBalance: 20,
      reason: 'CORRECT answer',
      itemId: 'i1',
      itemName: 'GPU Node',
      auctionId: 'a1',
      hostId: 'h1',
      timestamp: 1001,
    },
    {
      id: 'tx4',
      roomId: 'r1',
      teamId: 'teamA',
      teamName: 'Team A',
      currencyType: 'COINS',
      transactionType: 'WRONG_PENALTY',
      previousBalance: 75,
      configuredChange: -10,
      actualChange: -10,
      newBalance: 65,
      reason: 'WRONG answer',
      itemId: 'i2',
      itemName: 'FPGA',
      auctionId: 'a2',
      hostId: 'h1',
      timestamp: 2000,
    },
    {
      id: 'tx5',
      roomId: 'r1',
      teamId: 'teamA',
      teamName: 'Team A',
      currencyType: 'POINTS',
      transactionType: 'WRONG_PENALTY',
      previousBalance: 20,
      configuredChange: -10,
      actualChange: -10,
      newBalance: 10,
      reason: 'WRONG answer',
      itemId: 'i2',
      itemName: 'FPGA',
      auctionId: 'a2',
      hostId: 'h1',
      timestamp: 2000,
    },
  ];

  const stats = computeTeamEconomyStats(txs, 'teamA');
  assert.equal(stats.coinsSpentOnBids, 35);
  assert.equal(stats.coinsEarnedCorrect, 10);
  assert.equal(stats.coinsLostWrong, 10);
  assert.equal(stats.pointsEarnedCorrect, 20);
  assert.equal(stats.pointsLostWrong, 10);
}

function testImageUploadValidationAndForms(): void {
  const validPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const validWebp = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';

  assert.equal(isRenderableImageSrc(validPng), true);
  assert.equal(isRenderableImageSrc(validWebp), true);
  assert.equal(isRenderableImageSrc('blob:http://localhost:3000/abc'), false);
  assert.equal(sanitizeImageOrEmoji(validWebp), validWebp);

  assert.throws(
    () => sanitizeImageOrEmoji('blob:https://example.com/1234-5678'),
    /Temporary browser object URLs/,
  );
  assert.throws(
    () => sanitizeImageOrEmoji('data:image/svg+xml;base64,PHN2Zz4='),
    /JPG, PNG, or WebP/,
  );
  assert.throws(
    () => sanitizeImageOrEmoji(`data:image/jpeg;base64,${'A'.repeat(250_005)}`),
    /under 200 KB/,
  );

  // Verify CreateRoomSection and CustomItemsSection UI form markup
  const createRoomSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/host/CreateRoomSection.tsx'),
    'utf8',
  );
  const customItemsSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/host/CustomItemsSection.tsx'),
    'utf8',
  );

  for (const [name, src] of [
    ['CreateRoomSection.tsx', createRoomSrc],
    ['CustomItemsSection.tsx', customItemsSrc],
  ]) {
    assert.ok(!src.includes('Emoji or Image URL'), `${name} must not have Emoji or Image URL input`);
    assert.ok(
      src.includes('Upload Image from Computer'),
      `${name} must provide "Upload Image from Computer"`,
    );
    assert.ok(src.includes('type="file"'), `${name} must use a real file input`);
    assert.ok(
      src.includes('.jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp'),
      `${name} must accept JPG, JPEG, PNG, and WEBP`,
    );
    assert.ok(src.includes('Replace Image'), `${name} must offer Replace Image`);
    assert.ok(src.includes('Remove Image'), `${name} must offer Remove Image`);
  }

  // Verify CSV parser still works cleanly
  const parsed = parseCsvLines('itemName,category,startingBid\n"FPGA, Kintex",Hardware,25');
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1][0], 'FPGA, Kintex');
}

function testFirestoreRulesEnforceEconomySeparation(): void {
  const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  assert.ok(rulesSrc.includes('incoming().coinBalance == get(/databases/$(database)/documents/rooms/$(roomId)).data.settings.startingCoins'));
  assert.ok(rulesSrc.includes('incoming().points == get(/databases/$(database)/documents/rooms/$(roomId)).data.settings.startingPoints'));
  assert.ok(rulesSrc.includes('incoming().highestBid <= get(/databases/$(database)/documents/rooms/$(roomId)/teams/$(incoming().highestBidderTeamId)).data.coinBalance'));
  assert.ok(rulesSrc.includes('data.imageOrEmoji.size() <= 250000'));
}

function testAuctionTimerAndAutoCloseGuards(): void {
  const now = 1_700_000_000_000;

  // 1. Duration resolution (seconds, never 0 or NaN)
  assert.equal(resolveAuctionDurationSec(null, 30), 30);
  assert.equal(resolveAuctionDurationSec(0, 30), 30);
  assert.equal(resolveAuctionDurationSec(-10, 30), 30);
  assert.equal(resolveAuctionDurationSec(Number.NaN, 30), 30);
  assert.equal(resolveAuctionDurationSec(45, 30), 45);
  assert.equal(resolveAnswerDurationSec(0, 20), 20);
  assert.equal(resolveAnswerDurationSec(25, 20), 25);

  // 2. Synchronous countdown calculation (Render #1 never flashes 0 for an active 30s deadline)
  const deadline30s = now + 30 * 1000;
  assert.equal(computeCountdownRemainingMs(deadline30s, false, null, now), 30_000);
  assert.equal(computeCountdownRemainingMs(deadline30s, false, null, now + 12_500), 17_500);
  assert.equal(computeCountdownRemainingMs(deadline30s, false, null, deadline30s + 100), 0);
  assert.equal(computeCountdownRemainingMs(deadline30s, true, 14_200, now + 50_000), 14_200);
  assert.equal(computeCountdownRemainingMs(null, false, null, now), 0);

  // 3. Split-listener snapshot safety: never bind currentAuction to stale closed auction
  const splitSnap = buildPublicSnapshotFromDocs(
    {
      id: 'room_1',
      roomCode: 'ABC123',
      roomName: 'Timer Test Room',
      hasPin: false,
      hostId: 'host_1',
      hostName: 'Host',
      machineState: 'AUCTION_OPEN',
      isPaused: false,
      isActive: true,
      settings: DEFAULT_ROOM_SETTINGS,
      currentItemIndex: 0,
      currentAuctionId: 'auc_new',
      currentAnswerSessionId: null,
      teamCount: 1,
      itemCount: 1,
      unusedItemCount: 1,
      createdAt: now - 60_000,
    },
    [],
    [
      {
        id: 'item_1',
        sortOrder: 0,
        itemName: 'GPU Rig',
        category: 'Hardware',
        imageOrEmoji: '💻',
        difficulty: '',
        startingBid: 10,
        auctionDurationOverride: null,
        answerDurationOverride: null,
        status: 'PENDING',
      },
    ],
    [
      {
        id: 'auc_old',
        roomId: 'room_1',
        itemId: 'item_1',
        startingBid: 10,
        auctionStatus: 'CLOSED',
        startTimestamp: now - 40_000,
        deadlineTimestamp: now - 10_000,
        closedTimestamp: now - 10_000,
        highestBid: 10,
        highestBidderTeamId: null,
        highestBidderTeamName: null,
        sequenceCounter: 0,
        bidDeducted: false,
        deductedAmount: 0,
        bidRefunded: false,
      },
    ],
    [],
    [],
  );
  assert.equal(
    splitSnap.currentAuction,
    null,
    'Split snapshot before auc_new arrives must not bind currentAuction to stale auc_old',
  );

  // 4. Auto-close guard clauses
  const activeRoom = {
    machineState: 'AUCTION_OPEN' as const,
    isPaused: false,
    currentAuctionId: 'auc_new',
  };
  const validAuction = {
    id: 'auc_new',
    auctionStatus: 'OPEN' as const,
    startTimestamp: now,
    deadlineTimestamp: deadline30s,
  };

  assert.equal(canAutoCloseAuctionAt(activeRoom, validAuction, now), false);
  assert.equal(canAutoCloseAuctionAt(activeRoom, validAuction, now + 29_000), false);
  assert.equal(canAutoCloseAuctionAt({ ...activeRoom, isPaused: true }, validAuction, deadline30s + 1000), false);
  assert.equal(canAutoCloseAuctionAt({ ...activeRoom, currentAuctionId: 'auc_other' }, validAuction, deadline30s + 1000), false);
  assert.equal(canAutoCloseAuctionAt(activeRoom, { ...validAuction, startTimestamp: 0 }, deadline30s + 1000), false);
  assert.equal(canAutoCloseAuctionAt(activeRoom, validAuction, deadline30s), true);
}

async function runAll(): Promise<void> {
  await testLiveServerEndpoints();
  testDefaultEconomySettings();
  testLeaderboardPointsOnlyAndTieBreaker();
  testSeparateCoinAndPointEconomyStats();
  testImageUploadValidationAndForms();
  testFirestoreRulesEnforceEconomySeparation();
  testAuctionTimerAndAutoCloseGuards();
  console.log('ALL FUNCTIONAL VERIFICATION CHECKS PASSED (7/7 suites).');
  process.exit(0);
}

runAll().catch((err) => {
  console.error('VERIFICATION FAILED:', err);
  process.exit(1);
});
