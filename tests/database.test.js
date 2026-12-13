'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TicketDatabase } = require('../src/db/database');

test('TicketDatabase enforces atomic counters, guild isolation (IDOR), and state transitions', () => {
  const db = new TicketDatabase(':memory:');
  try {
    const g1 = '111111111111111111';
    const g2 = '222222222222222222';

    const n1 = db.nextTicketNumber(g1);
    const n2 = db.nextTicketNumber(g1);
    assert.equal(n1, 1);
    assert.equal(n2, 2);

    const t1 = db.createTicket({
      guildId: g1,
      ticketNumber: n1,
      channelId: '333333333333333333',
      creatorId: '444444444444444444',
      categoryType: 'exchange',
      fromMethod: 'blik',
      toMethod: 'paypal',
      currencyCode: 'PLN',
      amountOriginalCents: 2100,
      amountGrosze: 2100,
    });

    assert.equal(t1.status, 'OPEN');
    assert.equal(t1.fromMethod, 'blik');
    assert.equal(t1.toMethod, 'paypal');
    assert.equal(t1.currencyCode, 'PLN');
    assert.equal(t1.amountOriginalCents, 2100);
    assert.equal(db.countOpenTicketsByCreator(g1, '444444444444444444'), 1);

    // IDOR check: Guild 2 cannot fetch or modify Guild 1's ticket
    assert.equal(db.getTicketById(g2, t1.id), null);
    assert.equal(db.claimTicket(g2, t1.id, '555555555555555555'), false);

    // Cannot complete an unclaimed OPEN ticket!
    assert.equal(db.completeTicket(g1, t1.id, '555555555555555555'), false);

    // Claim -> cannot double claim
    assert.equal(db.claimTicket(g1, t1.id, '555555555555555555'), true);
    assert.equal(db.claimTicket(g1, t1.id, '666666666666666666'), false);

    // Unclaim -> back to OPEN -> claim again
    assert.equal(db.unclaimTicket(g1, t1.id), true);
    assert.equal(db.getTicketById(g1, t1.id).claimedBy, null);
    assert.equal(db.claimTicket(g1, t1.id, '666666666666666666'), true);

    // Complete -> updates stats + one-time atomic vouch_sent guard
    assert.equal(db.completeTicket(g1, t1.id, '666666666666666666'), true);
    assert.equal(db.markVouchSent(g1, t1.id), true);
    assert.equal(db.markVouchSent(g1, t1.id), false); // prevents duplicate +rep spam!
    const stats = db.getSellerStats(g1, '666666666666666666');
    assert.equal(stats.completedCount, 1);
    assert.equal(stats.vouchesCount, 1);
    assert.equal(stats.completedVolumeGrosze, 2100);

    // Close -> prevents double close
    assert.equal(db.closeTicket(g1, t1.id, '666666666666666666', "'); DROP TABLE tickets; --"), true);
    assert.equal(db.closeTicket(g1, t1.id, '666666666666666666', 'again'), false);

    // Verify table intact after SQL injection string in close reason
    const reloaded = db.getTicketById(g1, t1.id);
    assert.equal(reloaded.status, 'CLOSED');
    assert.equal(reloaded.closeReason, "'); DROP TABLE tickets; --");
  } finally {
    db.close();
  }
});

test('TicketDatabase seller limits and stale raffle recovery', () => {
  const db = new TicketDatabase(':memory:');
  try {
    const g1 = '111111111111111111';
    const seller = '777777777777777777';

    assert.equal(db.getSellerLimit(g1, seller), null);
    db.setSellerLimit(g1, seller, 5000, '999999999999999999');
    assert.equal(db.getSellerLimit(g1, seller), 5000);

    db.setSellerLimit(g1, seller, 20000, '999999999999999999');
    assert.equal(db.getSellerLimit(g1, seller), 20000);

    const n = db.nextTicketNumber(g1);
    const t = db.createTicket({
      guildId: g1,
      ticketNumber: n,
      channelId: '888888888888888888',
      creatorId: '444444444444444444',
      categoryType: 'buy',
      amountGrosze: 5000,
    });
    db.setTicketStatus(g1, t.id, 'RAFFLING');
    assert.equal(db.recoverStaleRaffles(), 1);
    assert.equal(db.getTicketById(g1, t.id).status, 'OPEN');
  } finally {
    db.close();
  }
});

test('TicketDatabase blacklist, guild config flags, and bot_meta persistence', () => {
  const db = new TicketDatabase(':memory:');
  try {
    const g1 = '111111111111111111';
    const g2 = '222222222222222222';
    const badUser = '555555555555555555';

    assert.equal(db.getBlacklistEntry(g1, badUser), null);
    db.addBlacklist(g1, badUser, 'Spam ticketami', '999999999999999999');
    const entry = db.getBlacklistEntry(g1, badUser);
    assert.ok(entry);
    assert.equal(entry.reason, 'Spam ticketami');
    // Guild isolation check
    assert.equal(db.getBlacklistEntry(g2, badUser), null);
    assert.equal(db.listBlacklist(g1).length, 1);
    assert.equal(db.removeBlacklist(g1, badUser), true);
    assert.equal(db.getBlacklistEntry(g1, badUser), null);

    const cfg = db.updateGuildConfig(g1, { lockOnClaim: 1, dmTranscripts: 0 });
    assert.equal(cfg.lockOnClaim, true);
    assert.equal(cfg.dmTranscripts, false);

    assert.equal(db.getMeta('avatar_sha256'), null);
    db.setMeta('avatar_sha256', 'abc123');
    assert.equal(db.getMeta('avatar_sha256'), 'abc123');

    // Sellers table + saved role IDs
    const sellerRow = db.upsertSeller(g1, '777777777777777777', {
      ltcAddress: 'ltc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh',
      limitGrosze: 5000,
      addedBy: '999999999999999999',
    });
    assert.equal(sellerRow.ltcAddress, 'ltc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh');
    assert.equal(sellerRow.limitGrosze, 5000);
    assert.equal(db.getSellerLimit(g1, '777777777777777777'), 5000);
    assert.equal(db.listSellers(g1).length, 1);
    assert.equal(db.removeSeller(g1, '777777777777777777'), true);
    assert.equal(db.getSeller(g1, '777777777777777777'), null);

    const roleCfg = db.updateGuildConfig(g1, {
      sellerRoleId: '100000000000000002',
      limit20RoleId: '100000000000000020',
      nolimitRoleId: '100000000000000999',
    });
    assert.equal(roleCfg.sellerRoleId, '100000000000000002');
    assert.equal(roleCfg.limit20RoleId, '100000000000000020');
    assert.equal(roleCfg.nolimitRoleId, '100000000000000999');
  } finally {
    db.close();
  }
});

test('RaffleManager blocks self-claiming by non-admin sellers and enforces seller limits', () => {
  const { RaffleManager } = require('../src/services/raffle');
  const db = new TicketDatabase(':memory:');
  try {
    const g1 = '111111111111111111';
    const sellerRoleId = '888888888888888888';
    const sellerId = '777777777777777777';
    const buyerId = '444444444444444444';

    db.setSellerLimit(g1, sellerId, 5000, '999999999999999999'); // 50 PLN
    const raffle = new RaffleManager({ db, logger: { error() {} } });

    const mockSellerMember = {
      id: sellerId,
      guild: { id: g1, ownerId: '999999999999999999' },
      permissions: { has: () => false },
      roles: { cache: new Map([[sellerRoleId, { id: sellerRoleId, name: 'Sprzedawca' }]]) },
    };
    const guildConfig = { sellerRoleId, adminRoleId: null };

    // Self-claim attempt rejected for BOTH normal Realizator AND Admin!
    const selfRes = raffle.validateSellerEligibility(
      mockSellerMember,
      { creatorId: sellerId, amountGrosze: 2000 },
      guildConfig
    );
    assert.equal(selfRes.ok, false);

    const mockAdminMember = {
      id: sellerId,
      guild: { id: g1, ownerId: sellerId },
      permissions: { has: () => true },
      roles: { cache: new Map() },
    };
    assert.equal(
      raffle.validateSellerEligibility(mockAdminMember, { creatorId: sellerId, amountGrosze: 2000 }, guildConfig).ok,
      false
    );

    // Amount over 50 PLN limit rejected
    const overLimit = raffle.validateSellerEligibility(
      mockSellerMember,
      { creatorId: buyerId, amountGrosze: 6700 },
      guildConfig
    );
    assert.equal(overLimit.ok, false);

    // Valid ticket within limit accepted
    const valid = raffle.validateSellerEligibility(
      mockSellerMember,
      { creatorId: buyerId, amountGrosze: 5000 },
      guildConfig
    );
    assert.equal(valid.ok, true);
    assert.equal(valid.limitGrosze, 5000);
  } finally {
    db.close();
  }
});
