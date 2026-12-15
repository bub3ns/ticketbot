'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { FIXED_ROLES, LIMITS } = require('../../config/defaults');

class TicketDatabase {
  constructor(dbPath) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    this.init();
  }

  init() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS guild_configs (
        guild_id TEXT PRIMARY KEY,
        seller_role_id TEXT,
        customer_role_id TEXT,
        admin_role_id TEXT,
        support_role_id TEXT,
        limit20_role_id TEXT,
        limit50_role_id TEXT,
        limit100_role_id TEXT,
        limit200_role_id TEXT,
        nolimit_role_id TEXT,
        default_category_id TEXT,
        buy_tier1_category_id TEXT,
        buy_tier2_category_id TEXT,
        buy_tier3_category_id TEXT,
        buy_tier4_category_id TEXT,
        buy_tier5_category_id TEXT,
        buy_tier6_category_id TEXT,
        buy_tier7_category_id TEXT,
        sell_category_id TEXT,
        other_category_id TEXT,
        log_channel_id TEXT,
        support_log_channel_id TEXT,
        legit_check_channel_id TEXT,
        legit_check_sticky_message_id TEXT,
        reviews_channel_id TEXT,
        welcome_channel_id TEXT,
        panel_banner_url TEXT,
        panel_title TEXT,
        raffle_seconds INTEGER NOT NULL DEFAULT ${LIMITS.DEFAULT_RAFFLE_SECONDS},
        max_open_tickets INTEGER NOT NULL DEFAULT ${LIMITS.DEFAULT_MAX_OPEN_TICKETS_PER_USER},
        default_seller_limit_grosze INTEGER,
        lock_on_claim INTEGER NOT NULL DEFAULT 0,
        dm_transcripts INTEGER NOT NULL DEFAULT 1,
        ticket_counter INTEGER NOT NULL DEFAULT 0,
        support_counter INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tickets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        ticket_number INTEGER NOT NULL,
        channel_id TEXT NOT NULL UNIQUE,
        main_message_id TEXT,
        warning_message_id TEXT,
        creator_id TEXT NOT NULL,
        category_type TEXT NOT NULL,
        server_id TEXT,
        payment_id TEXT,
        from_method TEXT,
        to_method TEXT,
        currency_code TEXT NOT NULL DEFAULT 'PLN',
        amount_original_cents INTEGER,
        amount_grosze INTEGER,
        subject TEXT,
        details TEXT,
        status TEXT NOT NULL DEFAULT 'OPEN',
        claimed_by TEXT,
        claimed_at INTEGER,
        completed_by TEXT,
        completed_at INTEGER,
        closed_by TEXT,
        closed_at INTEGER,
        close_reason TEXT,
        vouch_sent INTEGER NOT NULL DEFAULT 0,
        last_notify_at INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(guild_id, ticket_number)
      );

      CREATE INDEX IF NOT EXISTS idx_tickets_guild_status
        ON tickets(guild_id, status);

      CREATE INDEX IF NOT EXISTS idx_tickets_guild_creator_status
        ON tickets(guild_id, creator_id, status);

      CREATE INDEX IF NOT EXISTS idx_tickets_guild_claimer_status
        ON tickets(guild_id, claimed_by, status);

      CREATE TABLE IF NOT EXISTS seller_limits (
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        limit_grosze INTEGER,
        set_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (guild_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        ticket_id INTEGER,
        actor_id TEXT NOT NULL,
        action TEXT NOT NULL,
        metadata_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_guild_created
        ON audit_logs(guild_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS ticket_blacklist (
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        reason TEXT,
        added_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        PRIMARY KEY (guild_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS bot_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sellers (
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        ltc_address TEXT NOT NULL,
        limit_grosze INTEGER,
        added_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (guild_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS seller_wallets (
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        method_id TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (guild_id, user_id, method_id)
      );

      CREATE INDEX IF NOT EXISTS idx_seller_wallets_guild_user
        ON seller_wallets(guild_id, user_id);

      CREATE TABLE IF NOT EXISTS ticket_reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        ticket_id INTEGER NOT NULL,
        ticket_number INTEGER NOT NULL,
        author_id TEXT NOT NULL,
        exchanger_id TEXT NOT NULL,
        speed_rating INTEGER NOT NULL,
        flow_rating INTEGER NOT NULL,
        execution_rating INTEGER NOT NULL,
        comment TEXT,
        message_id TEXT,
        channel_id TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE(guild_id, ticket_id)
      );

      CREATE INDEX IF NOT EXISTS idx_reviews_guild_exchanger
        ON ticket_reviews(guild_id, exchanger_id);

      CREATE TABLE IF NOT EXISTS support_tickets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        ticket_number INTEGER NOT NULL,
        channel_id TEXT NOT NULL UNIQUE,
        main_message_id TEXT,
        creator_id TEXT NOT NULL,
        issue_type TEXT,
        subject TEXT NOT NULL,
        details TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'OPEN',
        claimed_by TEXT,
        claimed_at INTEGER,
        escalated_at INTEGER,
        closed_by TEXT,
        closed_at INTEGER,
        close_reason TEXT,
        last_notify_at INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(guild_id, ticket_number)
      );

      CREATE INDEX IF NOT EXISTS idx_support_tickets_guild_status
        ON support_tickets(guild_id, status);

      CREATE INDEX IF NOT EXISTS idx_support_tickets_guild_creator_status
        ON support_tickets(guild_id, creator_id, status);
    `);

    this.migrateSchema();
    this.prepareStatements();
  }

  migrateSchema() {
    const cols = this.db.prepare('PRAGMA table_info(guild_configs)').all();
    const names = new Set(cols.map((c) => c.name));
    if (!names.has('lock_on_claim')) {
      this.db.exec('ALTER TABLE guild_configs ADD COLUMN lock_on_claim INTEGER NOT NULL DEFAULT 0');
    }
    if (!names.has('dm_transcripts')) {
      this.db.exec('ALTER TABLE guild_configs ADD COLUMN dm_transcripts INTEGER NOT NULL DEFAULT 1');
    }
    if (!names.has('buy_tier4_category_id')) {
      this.db.exec('ALTER TABLE guild_configs ADD COLUMN buy_tier4_category_id TEXT');
    }
    if (!names.has('buy_tier5_category_id')) {
      this.db.exec('ALTER TABLE guild_configs ADD COLUMN buy_tier5_category_id TEXT');
    }
    if (!names.has('buy_tier6_category_id')) {
      this.db.exec('ALTER TABLE guild_configs ADD COLUMN buy_tier6_category_id TEXT');
    }
    if (!names.has('buy_tier7_category_id')) {
      this.db.exec('ALTER TABLE guild_configs ADD COLUMN buy_tier7_category_id TEXT');
    }
    for (const roleCol of [
      'customer_role_id',
      'limit20_role_id',
      'limit50_role_id',
      'limit100_role_id',
      'limit200_role_id',
      'nolimit_role_id',
      'legit_check_channel_id',
      'legit_check_sticky_message_id',
      'reviews_channel_id',
      'welcome_channel_id',
      'support_role_id',
      'support_log_channel_id',
    ]) {
      if (!names.has(roleCol)) {
        this.db.exec(`ALTER TABLE guild_configs ADD COLUMN ${roleCol} TEXT`);
      }
    }
    // Uzupełnij stałe domyślne ID ról (Realizator i Customer), jeśli jeszcze nie zapisano w bazie
    this.db
      .prepare('UPDATE guild_configs SET seller_role_id = ? WHERE seller_role_id IS NULL')
      .run(FIXED_ROLES.SELLER_ROLE_ID);
    this.db
      .prepare('UPDATE guild_configs SET customer_role_id = ? WHERE customer_role_id IS NULL')
      .run(FIXED_ROLES.CUSTOMER_ROLE_ID);
    if (!names.has('support_counter')) {
      this.db.exec('ALTER TABLE guild_configs ADD COLUMN support_counter INTEGER NOT NULL DEFAULT 0');
    }

    // Jeśli serwer nie ma jeszcze żadnego ticketa, a licznik był na starym domyślnym 1000, zacznij od 0 (pierwszy ticket = 1)
    this.db.exec(`
      UPDATE guild_configs
      SET ticket_counter = 0
      WHERE ticket_counter = 1000
        AND NOT EXISTS (SELECT 1 FROM tickets WHERE tickets.guild_id = guild_configs.guild_id)
    `);

    const ticketCols = this.db.prepare('PRAGMA table_info(tickets)').all();
    const ticketColNames = new Set(ticketCols.map((c) => c.name));
    if (!ticketColNames.has('from_method')) {
      this.db.exec('ALTER TABLE tickets ADD COLUMN from_method TEXT');
    }
    if (!ticketColNames.has('to_method')) {
      this.db.exec('ALTER TABLE tickets ADD COLUMN to_method TEXT');
    }
    if (!ticketColNames.has('currency_code')) {
      this.db.exec("ALTER TABLE tickets ADD COLUMN currency_code TEXT NOT NULL DEFAULT 'PLN'");
    }
    if (!ticketColNames.has('amount_original_cents')) {
      this.db.exec('ALTER TABLE tickets ADD COLUMN amount_original_cents INTEGER');
    }

    const supportCols = this.db.prepare('PRAGMA table_info(support_tickets)').all();
    const supportColNames = new Set(supportCols.map((c) => c.name));
    if (!supportColNames.has('issue_type')) {
      this.db.exec('ALTER TABLE support_tickets ADD COLUMN issue_type TEXT');
    }
    if (!supportColNames.has('escalated_at')) {
      this.db.exec('ALTER TABLE support_tickets ADD COLUMN escalated_at INTEGER');
    }

    const blacklistCols = this.db.prepare('PRAGMA table_info(ticket_blacklist)').all();
    const blacklistColNames = new Set(blacklistCols.map((c) => c.name));
    if (!blacklistColNames.has('expires_at')) {
      this.db.exec('ALTER TABLE ticket_blacklist ADD COLUMN expires_at INTEGER');
    }
    if (!ticketColNames.has('vouch_sent')) {
      this.db.exec('ALTER TABLE tickets ADD COLUMN vouch_sent INTEGER NOT NULL DEFAULT 0');
    }
  }

  prepareStatements() {
    this.stmts = {
      getGuildConfig: this.db.prepare('SELECT * FROM guild_configs WHERE guild_id = ?'),
      ensureGuildConfig: this.db.prepare(`
        INSERT INTO guild_configs (guild_id, seller_role_id, customer_role_id, updated_at)
        VALUES (?, '${FIXED_ROLES.SELLER_ROLE_ID}', '${FIXED_ROLES.CUSTOMER_ROLE_ID}', ?)
        ON CONFLICT(guild_id) DO NOTHING
      `),
      incrementCounter: this.db.prepare(`
        UPDATE guild_configs
        SET ticket_counter = ticket_counter + 1, updated_at = ?
        WHERE guild_id = ?
        RETURNING ticket_counter
      `),
      countOpenByCreator: this.db.prepare(`
        SELECT COUNT(*) AS cnt
        FROM tickets
        WHERE guild_id = ? AND creator_id = ? AND status IN ('OPEN', 'RAFFLING', 'CLAIMED')
      `),
      insertTicket: this.db.prepare(`
        INSERT INTO tickets (
          guild_id, ticket_number, channel_id, main_message_id, warning_message_id,
          creator_id, category_type, from_method, to_method, currency_code,
          amount_original_cents, amount_grosze, subject, details, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)
      `),
      getTicketByChannel: this.db.prepare(`
        SELECT * FROM tickets WHERE guild_id = ? AND channel_id = ?
      `),
      getTicketById: this.db.prepare(`
        SELECT * FROM tickets WHERE guild_id = ? AND id = ?
      `),
      getPendingVouchTicketsByCreator: this.db.prepare(`
        SELECT * FROM tickets
        WHERE guild_id = ? AND creator_id = ? AND status = 'COMPLETED' AND vouch_sent = 0
        ORDER BY completed_at DESC
        LIMIT 5
      `),
      updateTicketMessages: this.db.prepare(`
        UPDATE tickets
        SET main_message_id = ?, warning_message_id = ?, updated_at = ?
        WHERE guild_id = ? AND id = ?
      `),
      setTicketStatus: this.db.prepare(`
        UPDATE tickets
        SET status = ?, updated_at = ?
        WHERE guild_id = ? AND id = ?
      `),
      claimTicket: this.db.prepare(`
        UPDATE tickets
        SET status = 'CLAIMED', claimed_by = ?, claimed_at = ?, updated_at = ?
        WHERE guild_id = ? AND id = ? AND status IN ('OPEN', 'RAFFLING')
      `),
      unclaimTicket: this.db.prepare(`
        UPDATE tickets
        SET status = 'OPEN', claimed_by = NULL, claimed_at = NULL, updated_at = ?
        WHERE guild_id = ? AND id = ? AND status = 'CLAIMED'
      `),
      completeTicket: this.db.prepare(`
        UPDATE tickets
        SET status = 'COMPLETED', completed_by = ?, completed_at = ?, updated_at = ?
        WHERE guild_id = ? AND id = ? AND status = 'CLAIMED' AND claimed_by IS NOT NULL
      `),
      closeTicket: this.db.prepare(`
        UPDATE tickets
        SET status = 'CLOSED', closed_by = ?, closed_at = ?, close_reason = ?, updated_at = ?
        WHERE guild_id = ? AND id = ? AND status != 'CLOSED'
      `),
      updateTicketTransaction: this.db.prepare(`
        UPDATE tickets
        SET from_method = ?, to_method = ?, currency_code = ?, amount_original_cents = ?, amount_grosze = ?, updated_at = ?
        WHERE guild_id = ? AND id = ? AND status != 'CLOSED'
      `),
      updateLastNotify: this.db.prepare(`
        UPDATE tickets
        SET last_notify_at = ?, updated_at = ?
        WHERE guild_id = ? AND id = ?
      `),
      markVouchSent: this.db.prepare(`
        UPDATE tickets
        SET vouch_sent = 1, updated_at = ?
        WHERE guild_id = ? AND id = ? AND status = 'COMPLETED' AND vouch_sent = 0
      `),
      recoverStaleRaffles: this.db.prepare(`
        UPDATE tickets
        SET status = 'OPEN', updated_at = ?
        WHERE status = 'RAFFLING'
      `),
      getSellerLimit: this.db.prepare(`
        SELECT limit_grosze FROM seller_limits WHERE guild_id = ? AND user_id = ?
      `),
      upsertSellerLimit: this.db.prepare(`
        INSERT INTO seller_limits (guild_id, user_id, limit_grosze, set_by, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(guild_id, user_id)
        DO UPDATE SET limit_grosze = excluded.limit_grosze, set_by = excluded.set_by, updated_at = excluded.updated_at
      `),
      deleteSellerLimit: this.db.prepare(`
        DELETE FROM seller_limits WHERE guild_id = ? AND user_id = ?
      `),
      listSellerLimits: this.db.prepare(`
        SELECT user_id, limit_grosze, updated_at
        FROM seller_limits
        WHERE guild_id = ?
        ORDER BY COALESCE(limit_grosze, 999999999) DESC
        LIMIT 25
      `),
      insertAuditLog: this.db.prepare(`
        INSERT INTO audit_logs (guild_id, ticket_id, actor_id, action, metadata_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `),
      getGuildStats: this.db.prepare(`
        SELECT
          COUNT(*) AS total_tickets,
          SUM(CASE WHEN status IN ('OPEN', 'RAFFLING', 'CLAIMED') THEN 1 ELSE 0 END) AS active_tickets,
          SUM(CASE WHEN status = 'COMPLETED' OR completed_at IS NOT NULL THEN 1 ELSE 0 END) AS completed_tickets,
          SUM(CASE WHEN vouch_sent = 1 THEN 1 ELSE 0 END) AS vouches_count,
          COALESCE(SUM(CASE WHEN completed_at IS NOT NULL THEN amount_grosze ELSE 0 END), 0) AS completed_volume_grosze
        FROM tickets
        WHERE guild_id = ? AND category_type != 'support'
      `),
      getSellerStats: this.db.prepare(`
        SELECT
          COUNT(*) AS completed_count,
          SUM(CASE WHEN vouch_sent = 1 THEN 1 ELSE 0 END) AS vouches_count,
          COALESCE(SUM(amount_grosze), 0) AS completed_volume_grosze
        FROM tickets
        WHERE guild_id = ? AND category_type != 'support' AND (completed_by = ? OR (claimed_by = ? AND completed_at IS NOT NULL))
      `),
      getTopSellers: this.db.prepare(`
        SELECT
          COALESCE(completed_by, claimed_by) AS seller_id,
          COUNT(*) AS completed_count,
          COALESCE(SUM(amount_grosze), 0) AS volume_grosze
        FROM tickets
        WHERE guild_id = ? AND category_type != 'support' AND completed_at IS NOT NULL AND COALESCE(completed_by, claimed_by) IS NOT NULL
        GROUP BY COALESCE(completed_by, claimed_by)
        ORDER BY completed_count DESC, volume_grosze DESC
        LIMIT 10
      `),
      getBlacklistEntry: this.db.prepare(`
        SELECT user_id, reason, added_by, created_at, expires_at
        FROM ticket_blacklist
        WHERE guild_id = ? AND user_id = ?
      `),
      upsertBlacklist: this.db.prepare(`
        INSERT INTO ticket_blacklist (guild_id, user_id, reason, added_by, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(guild_id, user_id)
        DO UPDATE SET
          reason = excluded.reason,
          added_by = excluded.added_by,
          created_at = excluded.created_at,
          expires_at = excluded.expires_at
      `),
      deleteBlacklist: this.db.prepare(`
        DELETE FROM ticket_blacklist WHERE guild_id = ? AND user_id = ?
      `),
      pruneExpiredBlacklist: this.db.prepare(`
        DELETE FROM ticket_blacklist
        WHERE guild_id = ? AND expires_at IS NOT NULL AND expires_at <= ?
      `),
      listBlacklist: this.db.prepare(`
        SELECT user_id, reason, added_by, created_at, expires_at
        FROM ticket_blacklist
        WHERE guild_id = ?
        ORDER BY created_at DESC
        LIMIT 25
      `),
      getMeta: this.db.prepare('SELECT value FROM bot_meta WHERE key = ?'),
      setMeta: this.db.prepare(`
        INSERT INTO bot_meta (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `),
      upsertSeller: this.db.prepare(`
        INSERT INTO sellers (guild_id, user_id, ltc_address, limit_grosze, added_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(guild_id, user_id)
        DO UPDATE SET
          ltc_address = excluded.ltc_address,
          limit_grosze = excluded.limit_grosze,
          added_by = excluded.added_by,
          updated_at = excluded.updated_at
      `),
      getSeller: this.db.prepare(`
        SELECT guild_id, user_id, ltc_address, limit_grosze, added_by, created_at, updated_at
        FROM sellers
        WHERE guild_id = ? AND user_id = ?
      `),
      deleteSeller: this.db.prepare(`
        DELETE FROM sellers WHERE guild_id = ? AND user_id = ?
      `),
      listSellers: this.db.prepare(`
        SELECT guild_id, user_id, ltc_address, limit_grosze, added_by, created_at, updated_at
        FROM sellers
        WHERE guild_id = ?
        ORDER BY COALESCE(limit_grosze, 999999999) DESC, created_at ASC
        LIMIT 25
      `),
      upsertSellerWallet: this.db.prepare(`
        INSERT INTO seller_wallets (guild_id, user_id, method_id, value, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(guild_id, user_id, method_id)
        DO UPDATE SET
          value = excluded.value,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `),
      getSellerWallets: this.db.prepare(`
        SELECT method_id, value, updated_by, updated_at
        FROM seller_wallets
        WHERE guild_id = ? AND user_id = ?
        ORDER BY method_id ASC
      `),
      deleteSellerWallet: this.db.prepare(`
        DELETE FROM seller_wallets WHERE guild_id = ? AND user_id = ? AND method_id = ?
      `),
      deleteAllSellerWallets: this.db.prepare(`
        DELETE FROM seller_wallets WHERE guild_id = ? AND user_id = ?
      `),
      updateSellerLtcAddress: this.db.prepare(`
        UPDATE sellers SET ltc_address = ?, updated_at = ? WHERE guild_id = ? AND user_id = ?
      `),
      getReviewByTicket: this.db.prepare(`
        SELECT * FROM ticket_reviews WHERE guild_id = ? AND ticket_id = ?
      `),
      insertTicketReview: this.db.prepare(`
        INSERT INTO ticket_reviews (
          guild_id, ticket_id, ticket_number, author_id, exchanger_id,
          speed_rating, flow_rating, execution_rating, comment, message_id, channel_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      incrementSupportCounter: this.db.prepare(`
        UPDATE guild_configs
        SET support_counter = support_counter + 1, updated_at = ?
        WHERE guild_id = ?
        RETURNING support_counter
      `),
      countOpenSupportByCreator: this.db.prepare(`
        SELECT COUNT(*) AS cnt
        FROM support_tickets
        WHERE guild_id = ? AND creator_id = ? AND status IN ('OPEN', 'CLAIMED')
      `),
      insertSupportTicket: this.db.prepare(`
        INSERT INTO support_tickets (
          guild_id, ticket_number, channel_id, main_message_id, creator_id,
          issue_type, subject, details, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)
      `),
      getSupportTicketByChannel: this.db.prepare(`
        SELECT * FROM support_tickets WHERE guild_id = ? AND channel_id = ?
      `),
      getSupportTicketById: this.db.prepare(`
        SELECT * FROM support_tickets WHERE guild_id = ? AND id = ?
      `),
      updateSupportTicketMessage: this.db.prepare(`
        UPDATE support_tickets
        SET main_message_id = ?, updated_at = ?
        WHERE guild_id = ? AND id = ?
      `),
      claimSupportTicket: this.db.prepare(`
        UPDATE support_tickets
        SET status = 'CLAIMED', claimed_by = ?, claimed_at = ?, updated_at = ?
        WHERE guild_id = ? AND id = ? AND status = 'OPEN' AND claimed_by IS NULL
      `),
      unclaimSupportTicket: this.db.prepare(`
        UPDATE support_tickets
        SET status = 'OPEN', claimed_by = NULL, claimed_at = NULL, updated_at = ?
        WHERE guild_id = ? AND id = ? AND status = 'CLAIMED'
      `),
      escalateSupportTicket: this.db.prepare(`
        UPDATE support_tickets
        SET status = 'OPEN', claimed_by = NULL, claimed_at = NULL, escalated_at = ?, updated_at = ?
        WHERE guild_id = ? AND id = ? AND status != 'CLOSED'
      `),
      closeSupportTicket: this.db.prepare(`
        UPDATE support_tickets
        SET status = 'CLOSED', closed_by = ?, closed_at = ?, close_reason = ?, updated_at = ?
        WHERE guild_id = ? AND id = ? AND status != 'CLOSED'
      `),
      updateSupportLastNotify: this.db.prepare(`
        UPDATE support_tickets
        SET last_notify_at = ?, updated_at = ?
        WHERE guild_id = ? AND id = ?
      `),
      getSupportGuildStats: this.db.prepare(`
        SELECT
          COUNT(*) AS total_support,
          SUM(CASE WHEN status IN ('OPEN', 'CLAIMED') THEN 1 ELSE 0 END) AS active_support,
          SUM(CASE WHEN status = 'CLOSED' THEN 1 ELSE 0 END) AS closed_support
        FROM support_tickets
        WHERE guild_id = ?
      `),
    };
  }

  runInTransaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignoruj błąd rollbacku, jeśli transakcja nie była aktywna
      }
      throw err;
    }
  }

  mapConfigRow(row) {
    if (!row) return null;
    return {
      guildId: row.guild_id,
      sellerRoleId: row.seller_role_id || FIXED_ROLES.SELLER_ROLE_ID,
      customerRoleId: row.customer_role_id || FIXED_ROLES.CUSTOMER_ROLE_ID,
      adminRoleId: row.admin_role_id,
      supportRoleId: row.support_role_id || null,
      limit20RoleId: row.limit20_role_id || null,
      limit50RoleId: row.limit50_role_id || null,
      limit100RoleId: row.limit100_role_id || null,
      limit200RoleId: row.limit200_role_id || null,
      nolimitRoleId: row.nolimit_role_id || null,
      defaultCategoryId: row.default_category_id,
      buyTier1CategoryId: row.buy_tier1_category_id,
      buyTier2CategoryId: row.buy_tier2_category_id,
      buyTier3CategoryId: row.buy_tier3_category_id,
      buyTier4CategoryId: row.buy_tier4_category_id,
      buyTier5CategoryId: row.buy_tier5_category_id,
      buyTier6CategoryId: row.buy_tier6_category_id || null,
      buyTier7CategoryId: row.buy_tier7_category_id || null,
      sellCategoryId: row.sell_category_id,
      otherCategoryId: row.other_category_id,
      logChannelId: row.log_channel_id,
      supportLogChannelId: row.support_log_channel_id || null,
      legitCheckChannelId: row.legit_check_channel_id || null,
      legitCheckStickyMessageId: row.legit_check_sticky_message_id || null,
      reviewsChannelId: row.reviews_channel_id || null,
      welcomeChannelId: row.welcome_channel_id || null,
      panelBannerUrl: row.panel_banner_url,
      panelTitle: row.panel_title,
      raffleSeconds: row.raffle_seconds,
      maxOpenTickets: row.max_open_tickets,
      defaultSellerLimitGrosze: row.default_seller_limit_grosze,
      lockOnClaim: Boolean(row.lock_on_claim),
      dmTranscripts: row.dm_transcripts === undefined ? true : Boolean(row.dm_transcripts),
      ticketCounter: row.ticket_counter,
      supportCounter: row.support_counter || 0,
      updatedAt: row.updated_at,
    };
  }

  mapSupportTicketRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      guildId: row.guild_id,
      ticketNumber: row.ticket_number,
      channelId: row.channel_id,
      mainMessageId: row.main_message_id,
      creatorId: row.creator_id,
      categoryType: 'support',
      issueType: row.issue_type || null,
      subject: row.subject,
      details: row.details,
      status: row.status,
      claimedBy: row.claimed_by,
      claimedAt: row.claimed_at,
      escalatedAt: row.escalated_at || null,
      closedBy: row.closed_by,
      closedAt: row.closed_at,
      closeReason: row.close_reason,
      lastNotifyAt: row.last_notify_at || 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  mapTicketRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      guildId: row.guild_id,
      ticketNumber: row.ticket_number,
      channelId: row.channel_id,
      mainMessageId: row.main_message_id,
      warningMessageId: row.warning_message_id,
      creatorId: row.creator_id,
      categoryType: row.category_type,
      fromMethod: row.from_method || row.server_id || null,
      toMethod: row.to_method || row.payment_id || null,
      currencyCode: row.currency_code || 'PLN',
      amountOriginalCents: row.amount_original_cents ?? row.amount_grosze ?? null,
      amountGrosze: row.amount_grosze,
      subject: row.subject,
      details: row.details,
      status: row.status,
      claimedBy: row.claimed_by,
      claimedAt: row.claimed_at,
      completedBy: row.completed_by,
      completedAt: row.completed_at,
      closedBy: row.closed_by,
      closedAt: row.closed_at,
      closeReason: row.close_reason,
      vouchSent: Boolean(row.vouch_sent),
      lastNotifyAt: row.last_notify_at || 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getOrCreateGuildConfig(guildId) {
    const now = Date.now();
    this.stmts.ensureGuildConfig.run(guildId, now);
    return this.mapConfigRow(this.stmts.getGuildConfig.get(guildId));
  }

  updateGuildConfig(guildId, patch) {
    const allowedColumns = Object.freeze({
      sellerRoleId: 'seller_role_id',
      customerRoleId: 'customer_role_id',
      adminRoleId: 'admin_role_id',
      supportRoleId: 'support_role_id',
      limit20RoleId: 'limit20_role_id',
      limit50RoleId: 'limit50_role_id',
      limit100RoleId: 'limit100_role_id',
      limit200RoleId: 'limit200_role_id',
      nolimitRoleId: 'nolimit_role_id',
      defaultCategoryId: 'default_category_id',
      buyTier1CategoryId: 'buy_tier1_category_id',
      buyTier2CategoryId: 'buy_tier2_category_id',
      buyTier3CategoryId: 'buy_tier3_category_id',
      buyTier4CategoryId: 'buy_tier4_category_id',
      buyTier5CategoryId: 'buy_tier5_category_id',
      buyTier6CategoryId: 'buy_tier6_category_id',
      buyTier7CategoryId: 'buy_tier7_category_id',
      sellCategoryId: 'sell_category_id',
      otherCategoryId: 'other_category_id',
      logChannelId: 'log_channel_id',
      supportLogChannelId: 'support_log_channel_id',
      legitCheckChannelId: 'legit_check_channel_id',
      legitCheckStickyMessageId: 'legit_check_sticky_message_id',
      reviewsChannelId: 'reviews_channel_id',
      welcomeChannelId: 'welcome_channel_id',
      panelBannerUrl: 'panel_banner_url',
      panelTitle: 'panel_title',
      raffleSeconds: 'raffle_seconds',
      maxOpenTickets: 'max_open_tickets',
      defaultSellerLimitGrosze: 'default_seller_limit_grosze',
      lockOnClaim: 'lock_on_claim',
      dmTranscripts: 'dm_transcripts',
    });

    const entries = Object.entries(patch).filter(
      ([key, value]) => Object.prototype.hasOwnProperty.call(allowedColumns, key) && value !== undefined
    );

    const now = Date.now();
    this.stmts.ensureGuildConfig.run(guildId, now);

    if (entries.length === 0) {
      return this.getOrCreateGuildConfig(guildId);
    }

    const setClauses = entries.map(([key]) => `${allowedColumns[key]} = ?`);
    setClauses.push('updated_at = ?');
    const values = entries.map(([, val]) => val);
    values.push(now, guildId);

    const stmt = this.db.prepare(
      `UPDATE guild_configs SET ${setClauses.join(', ')} WHERE guild_id = ?`
    );
    stmt.run(...values);

    return this.getOrCreateGuildConfig(guildId);
  }

  nextTicketNumber(guildId) {
    return this.runInTransaction(() => {
      const now = Date.now();
      this.stmts.ensureGuildConfig.run(guildId, now);
      const row = this.stmts.incrementCounter.get(now, guildId);
      return row.ticket_counter;
    });
  }

  countOpenTicketsByCreator(guildId, creatorId) {
    const row = this.stmts.countOpenByCreator.get(guildId, creatorId);
    return Number(row?.cnt || 0);
  }

  createTicket(ticketData) {
    const now = Date.now();
    const result = this.stmts.insertTicket.run(
      ticketData.guildId,
      ticketData.ticketNumber,
      ticketData.channelId,
      ticketData.mainMessageId || null,
      ticketData.warningMessageId || null,
      ticketData.creatorId,
      ticketData.categoryType,
      ticketData.fromMethod || null,
      ticketData.toMethod || null,
      ticketData.currencyCode || 'PLN',
      ticketData.amountOriginalCents ?? ticketData.amountGrosze ?? null,
      ticketData.amountGrosze ?? null,
      ticketData.subject || null,
      ticketData.details || null,
      now,
      now
    );
    return this.getTicketById(ticketData.guildId, Number(result.lastInsertRowid));
  }

  getTicketByChannel(guildId, channelId) {
    return this.mapTicketRow(this.stmts.getTicketByChannel.get(guildId, channelId));
  }

  getTicketById(guildId, ticketId) {
    return this.mapTicketRow(this.stmts.getTicketById.get(guildId, ticketId));
  }

  getPendingVouchTicketsByCreator(guildId, creatorId) {
    return this.stmts.getPendingVouchTicketsByCreator
      .all(guildId, creatorId)
      .map((row) => this.mapTicketRow(row));
  }

  updateTicketMessages(guildId, ticketId, mainMessageId, warningMessageId) {
    this.stmts.updateTicketMessages.run(mainMessageId, warningMessageId, Date.now(), guildId, ticketId);
  }

  setTicketStatus(guildId, ticketId, status) {
    this.stmts.setTicketStatus.run(status, Date.now(), guildId, ticketId);
  }

  claimTicket(guildId, ticketId, sellerId) {
    const now = Date.now();
    const res = this.stmts.claimTicket.run(sellerId, now, now, guildId, ticketId);
    return res.changes > 0;
  }

  unclaimTicket(guildId, ticketId) {
    const res = this.stmts.unclaimTicket.run(Date.now(), guildId, ticketId);
    return res.changes > 0;
  }

  completeTicket(guildId, ticketId, actorId) {
    const now = Date.now();
    const res = this.stmts.completeTicket.run(actorId, now, now, guildId, ticketId);
    return res.changes > 0;
  }

  closeTicket(guildId, ticketId, actorId, reason = null) {
    const now = Date.now();
    const res = this.stmts.closeTicket.run(actorId, now, reason, now, guildId, ticketId);
    return res.changes > 0;
  }

  updateTicketTransaction(guildId, ticketId, { fromMethod, toMethod, currencyCode, amountOriginalCents, amountGrosze }) {
    const res = this.stmts.updateTicketTransaction.run(
      fromMethod,
      toMethod,
      currencyCode || 'PLN',
      amountOriginalCents,
      amountGrosze,
      Date.now(),
      guildId,
      ticketId
    );
    return res.changes > 0;
  }

  updateLastNotify(guildId, ticketId, timestamp = Date.now()) {
    this.stmts.updateLastNotify.run(timestamp, timestamp, guildId, ticketId);
  }

  markVouchSent(guildId, ticketId) {
    const res = this.stmts.markVouchSent.run(Date.now(), guildId, ticketId);
    return res.changes > 0;
  }

  recoverStaleRaffles() {
    const res = this.stmts.recoverStaleRaffles.run(Date.now());
    return Number(res.changes || 0);
  }

  getSellerLimit(guildId, userId) {
    const row = this.stmts.getSellerLimit.get(guildId, userId);
    if (!row) return null;
    return row.limit_grosze;
  }

  setSellerLimit(guildId, userId, limitGrosze, setBy) {
    this.stmts.upsertSellerLimit.run(guildId, userId, limitGrosze, setBy, Date.now());
  }

  removeSellerLimit(guildId, userId) {
    const res = this.stmts.deleteSellerLimit.run(guildId, userId);
    return res.changes > 0;
  }

  listSellerLimits(guildId) {
    return this.stmts.listSellerLimits.all(guildId).map((r) => ({
      userId: r.user_id,
      limitGrosze: r.limit_grosze,
      updatedAt: r.updated_at,
    }));
  }

  logAudit(guildId, ticketId, actorId, action, metadata = null) {
    const json = metadata ? JSON.stringify(metadata) : null;
    this.stmts.insertAuditLog.run(guildId, ticketId ?? null, actorId, action, json, Date.now());
  }

  getGuildStats(guildId) {
    const row = this.stmts.getGuildStats.get(guildId);
    return {
      totalTickets: Number(row?.total_tickets || 0),
      activeTickets: Number(row?.active_tickets || 0),
      completedTickets: Number(row?.completed_tickets || 0),
      vouchesCount: Number(row?.vouches_count || 0),
      completedVolumeGrosze: Number(row?.completed_volume_grosze || 0),
    };
  }

  getSellerStats(guildId, sellerId) {
    const row = this.stmts.getSellerStats.get(guildId, sellerId, sellerId);
    return {
      completedCount: Number(row?.completed_count || 0),
      vouchesCount: Number(row?.vouches_count || 0),
      completedVolumeGrosze: Number(row?.completed_volume_grosze || 0),
    };
  }

  getTopSellers(guildId) {
    return this.stmts.getTopSellers.all(guildId).map((r) => ({
      sellerId: r.seller_id,
      completedCount: Number(r.completed_count || 0),
      volumeGrosze: Number(r.volume_grosze || 0),
    }));
  }

  getBlacklistEntry(guildId, userId) {
    const row = this.stmts.getBlacklistEntry.get(guildId, userId);
    if (!row) return null;
    if (typeof row.expires_at === 'number' && row.expires_at <= Date.now()) {
      this.stmts.deleteBlacklist.run(guildId, userId);
      return null;
    }
    return {
      userId: row.user_id,
      reason: row.reason,
      addedBy: row.added_by,
      createdAt: row.created_at,
      expiresAt: typeof row.expires_at === 'number' ? row.expires_at : null,
    };
  }

  addBlacklist(guildId, userId, reason, addedBy, { expiresAt = null } = {}) {
    const normalizedExpires =
      typeof expiresAt === 'number' && Number.isFinite(expiresAt) ? Math.floor(expiresAt) : null;
    this.stmts.upsertBlacklist.run(
      guildId,
      userId,
      reason || null,
      addedBy,
      Date.now(),
      normalizedExpires
    );
  }

  removeBlacklist(guildId, userId) {
    const res = this.stmts.deleteBlacklist.run(guildId, userId);
    return res.changes > 0;
  }

  listBlacklist(guildId) {
    this.stmts.pruneExpiredBlacklist.run(guildId, Date.now());
    return this.stmts.listBlacklist.all(guildId).map((r) => ({
      userId: r.user_id,
      reason: r.reason,
      addedBy: r.added_by,
      createdAt: r.created_at,
      expiresAt: typeof r.expires_at === 'number' ? r.expires_at : null,
    }));
  }

  getMeta(key) {
    const row = this.stmts.getMeta.get(key);
    return row ? row.value : null;
  }

  setMeta(key, value) {
    this.stmts.setMeta.run(key, String(value), Date.now());
  }

  upsertSeller(guildId, userId, { ltcAddress, limitGrosze, addedBy }) {
    const now = Date.now();
    this.runInTransaction(() => {
      this.stmts.upsertSeller.run(guildId, userId, ltcAddress, limitGrosze, addedBy, now, now);
      this.stmts.upsertSellerLimit.run(guildId, userId, limitGrosze, addedBy, now);
      if (ltcAddress && String(ltcAddress).trim()) {
        this.stmts.upsertSellerWallet.run(guildId, userId, 'ltc', String(ltcAddress).trim(), addedBy, now);
      }
    });
    return this.getSeller(guildId, userId);
  }

  getSeller(guildId, userId) {
    const row = this.stmts.getSeller.get(guildId, userId);
    if (!row) return null;
    return {
      guildId: row.guild_id,
      userId: row.user_id,
      ltcAddress: row.ltc_address,
      limitGrosze: row.limit_grosze,
      addedBy: row.added_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  removeSeller(guildId, userId) {
    return this.runInTransaction(() => {
      const sRes = this.stmts.deleteSeller.run(guildId, userId);
      const lRes = this.stmts.deleteSellerLimit.run(guildId, userId);
      const wRes = this.stmts.deleteAllSellerWallets.run(guildId, userId);
      return sRes.changes > 0 || lRes.changes > 0 || wRes.changes > 0;
    });
  }

  setSellerWallet(guildId, userId, methodId, value, updatedBy) {
    const now = Date.now();
    const cleanMethod = String(methodId || '').trim().toLowerCase();
    const cleanValue = String(value || '').trim();
    this.runInTransaction(() => {
      this.stmts.upsertSellerWallet.run(guildId, userId, cleanMethod, cleanValue, updatedBy, now);
      if (cleanMethod === 'ltc') {
        this.stmts.updateSellerLtcAddress.run(cleanValue, now, guildId, userId);
      }
    });
    return this.getSellerWallets(guildId, userId);
  }

  deleteSellerWallet(guildId, userId, methodId) {
    const now = Date.now();
    const cleanMethod = String(methodId || '').trim().toLowerCase();
    return this.runInTransaction(() => {
      const res = this.stmts.deleteSellerWallet.run(guildId, userId, cleanMethod);
      let ltcCleared = false;
      if (cleanMethod === 'ltc') {
        const upd = this.stmts.updateSellerLtcAddress.run('', now, guildId, userId);
        ltcCleared = upd.changes > 0;
      }
      return res.changes > 0 || ltcCleared;
    });
  }

  getSellerWallets(guildId, userId) {
    const rows = this.stmts.getSellerWallets.all(guildId, userId);
    const wallets = {};
    for (const r of rows) {
      if (r.method_id && r.value) {
        wallets[r.method_id] = r.value;
      }
    }
    // Kompatybilność wsteczna: jeśli realizator był dodany przez /newseller przed migracją tabeli seller_wallets
    if (!wallets.ltc) {
      const seller = this.stmts.getSeller.get(guildId, userId);
      if (seller?.ltc_address && String(seller.ltc_address).trim()) {
        wallets.ltc = String(seller.ltc_address).trim();
      }
    }
    return wallets;
  }

  listSellers(guildId) {
    return this.stmts.listSellers.all(guildId).map((row) => ({
      guildId: row.guild_id,
      userId: row.user_id,
      ltcAddress: row.ltc_address,
      limitGrosze: row.limit_grosze,
      addedBy: row.added_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  getReviewByTicket(guildId, ticketId) {
    const row = this.stmts.getReviewByTicket.get(guildId, ticketId);
    if (!row) return null;
    return {
      id: row.id,
      guildId: row.guild_id,
      ticketId: row.ticket_id,
      ticketNumber: row.ticket_number,
      authorId: row.author_id,
      exchangerId: row.exchanger_id,
      speedRating: row.speed_rating,
      flowRating: row.flow_rating,
      executionRating: row.execution_rating,
      comment: row.comment || null,
      messageId: row.message_id || null,
      channelId: row.channel_id || null,
      createdAt: row.created_at,
    };
  }

  createTicketReview(data) {
    const now = Date.now();
    try {
      this.stmts.insertTicketReview.run(
        data.guildId,
        data.ticketId,
        data.ticketNumber,
        data.authorId,
        data.exchangerId,
        data.speedRating,
        data.flowRating,
        data.executionRating,
        data.comment || null,
        data.messageId || null,
        data.channelId || null,
        now
      );
      return this.getReviewByTicket(data.guildId, data.ticketId);
    } catch (err) {
      if (String(err?.message || '').includes('UNIQUE')) {
        return null;
      }
      throw err;
    }
  }

  nextSupportTicketNumber(guildId) {
    return this.runInTransaction(() => {
      const now = Date.now();
      this.stmts.ensureGuildConfig.run(guildId, now);
      const row = this.stmts.incrementSupportCounter.get(now, guildId);
      return row.support_counter;
    });
  }

  countOpenSupportTicketsByCreator(guildId, creatorId) {
    const row = this.stmts.countOpenSupportByCreator.get(guildId, creatorId);
    return Number(row?.cnt || 0);
  }

  createSupportTicket(data) {
    const now = Date.now();
    const result = this.stmts.insertSupportTicket.run(
      data.guildId,
      data.ticketNumber,
      data.channelId,
      data.mainMessageId || null,
      data.creatorId,
      data.issueType || null,
      data.subject,
      data.details,
      now,
      now
    );
    return this.getSupportTicketById(data.guildId, Number(result.lastInsertRowid));
  }

  getSupportTicketByChannel(guildId, channelId) {
    return this.mapSupportTicketRow(this.stmts.getSupportTicketByChannel.get(guildId, channelId));
  }

  getSupportTicketById(guildId, ticketId) {
    return this.mapSupportTicketRow(this.stmts.getSupportTicketById.get(guildId, ticketId));
  }

  updateSupportTicketMessage(guildId, ticketId, mainMessageId) {
    this.stmts.updateSupportTicketMessage.run(mainMessageId, Date.now(), guildId, ticketId);
  }

  claimSupportTicket(guildId, ticketId, staffId) {
    const now = Date.now();
    const res = this.stmts.claimSupportTicket.run(staffId, now, now, guildId, ticketId);
    return res.changes > 0;
  }

  unclaimSupportTicket(guildId, ticketId) {
    const res = this.stmts.unclaimSupportTicket.run(Date.now(), guildId, ticketId);
    return res.changes > 0;
  }

  escalateSupportTicket(guildId, ticketId) {
    const now = Date.now();
    const res = this.stmts.escalateSupportTicket.run(now, now, guildId, ticketId);
    return res.changes > 0;
  }

  closeSupportTicket(guildId, ticketId, actorId, reason = null) {
    const now = Date.now();
    const res = this.stmts.closeSupportTicket.run(actorId, now, reason, now, guildId, ticketId);
    return res.changes > 0;
  }

  updateSupportLastNotify(guildId, ticketId, timestamp = Date.now()) {
    this.stmts.updateSupportLastNotify.run(timestamp, timestamp, guildId, ticketId);
  }

  getSupportGuildStats(guildId) {
    const row = this.stmts.getSupportGuildStats.get(guildId);
    return {
      totalSupport: Number(row?.total_support || 0),
      activeSupport: Number(row?.active_support || 0),
      closedSupport: Number(row?.closed_support || 0),
    };
  }

  /**
   * Sprawdza spójność bazy danych SQLite (PRAGMA integrity_check) na potrzeby Safety Checks.
   */
  checkIntegrity() {
    const row = this.db.prepare('PRAGMA integrity_check').get();
    const value = row ? Object.values(row)[0] : 'unknown';
    return {
      ok: String(value).toLowerCase() === 'ok',
      result: String(value),
    };
  }

  /**
   * Statystyki klienta wykorzystywane przez transakcyjne Safety Checks (ocena ryzyka).
   */
  getClientSafetyHistory(guildId, userId, sinceMs = Date.now() - 24 * 60 * 60 * 1000) {
    const row = this.db
      .prepare(`
        SELECT
          COUNT(*) AS total_exchange,
          SUM(CASE WHEN completed_at IS NOT NULL THEN 1 ELSE 0 END) AS completed_count,
          SUM(CASE WHEN status IN ('OPEN', 'RAFFLING', 'CLAIMED', 'COMPLETED') THEN 1 ELSE 0 END) AS active_count,
          SUM(CASE WHEN status = 'CLOSED' AND completed_at IS NULL AND created_at >= ? THEN 1 ELSE 0 END) AS recent_uncompleted,
          COALESCE(SUM(CASE WHEN completed_at IS NOT NULL THEN amount_grosze ELSE 0 END), 0) AS total_volume_grosze
        FROM tickets
        WHERE guild_id = ? AND creator_id = ? AND category_type = 'exchange'
      `)
      .get(sinceMs, guildId, userId);

    return {
      totalExchangeCount: Number(row?.total_exchange || 0),
      completedCount: Number(row?.completed_count || 0),
      activeCount: Number(row?.active_count || 0),
      recentUncompletedCount: Number(row?.recent_uncompleted || 0),
      totalVolumeGrosze: Number(row?.total_volume_grosze || 0),
    };
  }

  /**
   * Pobiera listę zamówień wymiany (Orders) z bezpiecznymi filtrami parametryzowanymi i paginacją.
   */
  listOrders(guildId, { status = null, creatorId = null, claimerId = null, limit = 10, offset = 0 } = {}) {
    const safeLimit = Math.max(1, Math.min(25, Math.floor(Number(limit) || 10)));
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));

    const where = ["guild_id = ?", "category_type = 'exchange'"];
    const params = [guildId];

    if (status === 'ACTIVE') {
      where.push("status IN ('OPEN', 'RAFFLING', 'CLAIMED', 'COMPLETED')");
    } else if (status === 'QUEUE') {
      where.push("status IN ('OPEN', 'RAFFLING')");
    } else if (status && ['OPEN', 'RAFFLING', 'CLAIMED', 'COMPLETED', 'CLOSED'].includes(status)) {
      where.push('status = ?');
      params.push(status);
    }

    if (creatorId) {
      where.push('creator_id = ?');
      params.push(creatorId);
    }
    if (claimerId) {
      where.push('claimed_by = ?');
      params.push(claimerId);
    }

    const whereSql = where.join(' AND ');
    const countRow = this.db.prepare(`SELECT COUNT(*) AS cnt FROM tickets WHERE ${whereSql}`).get(...params);
    const rows = this.db
      .prepare(`SELECT * FROM tickets WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, safeLimit, safeOffset);

    return {
      total: Number(countRow?.cnt || 0),
      items: rows.map((r) => this.mapTicketRow(r)),
    };
  }

  getOrderByNumber(guildId, ticketNumber) {
    const num = Math.floor(Number(ticketNumber));
    if (!Number.isFinite(num) || num <= 0) return null;
    const row = this.db
      .prepare("SELECT * FROM tickets WHERE guild_id = ? AND ticket_number = ? AND category_type = 'exchange'")
      .get(guildId, num);
    return this.mapTicketRow(row);
  }

  getOrdersSummary(guildId) {
    const row = this.db
      .prepare(`
        SELECT
          COUNT(*) AS total_orders,
          SUM(CASE WHEN status = 'OPEN' THEN 1 ELSE 0 END) AS open_count,
          SUM(CASE WHEN status = 'RAFFLING' THEN 1 ELSE 0 END) AS raffling_count,
          SUM(CASE WHEN status = 'CLAIMED' THEN 1 ELSE 0 END) AS claimed_count,
          SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed_count,
          SUM(CASE WHEN status = 'CLOSED' THEN 1 ELSE 0 END) AS closed_count,
          SUM(CASE WHEN status = 'COMPLETED' AND vouch_sent = 0 THEN 1 ELSE 0 END) AS pending_vouch_count,
          COALESCE(SUM(CASE WHEN completed_at IS NOT NULL THEN amount_grosze ELSE 0 END), 0) AS completed_volume_grosze
        FROM tickets
        WHERE guild_id = ? AND category_type = 'exchange'
      `)
      .get(guildId);

    return {
      totalOrders: Number(row?.total_orders || 0),
      openCount: Number(row?.open_count || 0),
      rafflingCount: Number(row?.raffling_count || 0),
      claimedCount: Number(row?.claimed_count || 0),
      completedCount: Number(row?.completed_count || 0),
      closedCount: Number(row?.closed_count || 0),
      pendingVouchCount: Number(row?.pending_vouch_count || 0),
      completedVolumeGrosze: Number(row?.completed_volume_grosze || 0),
    };
  }

  close() {
    this.db.close();
  }
}

module.exports = { TicketDatabase };
