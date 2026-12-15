'use strict';

const {
  ChannelType,
  ContainerBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
} = require('discord.js');
const { BRAND, COLORS } = require('../../config/defaults');
const { formatPln } = require('../security/sanitize');
const { getGuildLimitRoles } = require('../security/permissions');
const { createEmojiResolver } = require('./emojiResolver');
const { findCategoryByPriceRange, findExistingChannelBySlug } = require('./serverSetup');

const DAY_MS = 24 * 60 * 60 * 1000;

const SAFETY_THRESHOLDS = Object.freeze({
  NEW_ACCOUNT_HIGH_RISK_DAYS: 7,
  NEW_ACCOUNT_MEDIUM_RISK_DAYS: 30,
  HIGH_AMOUNT_PLN: 1000,
  MEDIUM_AMOUNT_PLN: 500,
  RECENT_UNCOMPLETED_HIGH_COUNT: 3,
});

const ELEVATED_RISK_METHODS = new Set(['psc_no_receipt']);

const REQUIRED_TIER_RANGES = Object.freeze([
  { label: '(0-20) PLN', key: 'buyTier1CategoryId', min: 0, max: 20 },
  { label: '(20-50) PLN', key: 'buyTier2CategoryId', min: 20, max: 50 },
  { label: '(50-100) PLN', key: 'buyTier3CategoryId', min: 50, max: 100 },
  { label: '(100-200) PLN', key: 'buyTier4CategoryId', min: 100, max: 200 },
  { label: '(200-500) PLN', key: 'buyTier5CategoryId', min: 200, max: 500 },
  { label: '(500-1000) PLN', key: 'buyTier6CategoryId', min: 500, max: 1000 },
  { label: '(1000+) PLN', key: 'buyTier7CategoryId', min: 1000, max: Infinity },
]);

/**
 * Ocenia poziom ryzyka transakcji wymiany na podstawie:
 * - wieku konta Discord klienta
 * - kwoty wymiany w PLN
 * - metody płatności (np. PSC bez paragonu)
 * - historii klienta w bazie (czarna lista, nieukończone tickety w 24h, liczba zrealizowanych wymian).
 */
function evaluateTicketSafety({
  db,
  guildId,
  user,
  amountPlnGrosze = 0,
  fromMethod = null,
  toMethod = null,
  now = Date.now(),
}) {
  const warnings = [];
  let score = 0;

  const createdTs = user?.createdTimestamp || null;
  const accountAgeDays = createdTs ? Math.max(0, Math.floor((now - createdTs) / DAY_MS)) : null;

  if (accountAgeDays !== null) {
    if (accountAgeDays < SAFETY_THRESHOLDS.NEW_ACCOUNT_HIGH_RISK_DAYS) {
      score += 40;
      warnings.push({
        severity: 'HIGH',
        code: 'NEW_ACCOUNT_CRITICAL',
        text: `Bardzo nowe konto Discord (**${accountAgeDays} dni**) — zweryfikuj tożsamość i źródło płatności.`,
      });
    } else if (accountAgeDays < SAFETY_THRESHOLDS.NEW_ACCOUNT_MEDIUM_RISK_DAYS) {
      score += 20;
      warnings.push({
        severity: 'MEDIUM',
        code: 'NEW_ACCOUNT',
        text: `Świeże konto Discord (**${accountAgeDays} dni**).`,
      });
    }
  }

  const amountPln = typeof amountPlnGrosze === 'number' && Number.isFinite(amountPlnGrosze) ? amountPlnGrosze / 100 : 0;
  if (amountPln >= SAFETY_THRESHOLDS.HIGH_AMOUNT_PLN) {
    score += 35;
    warnings.push({
      severity: 'HIGH',
      code: 'HIGH_VALUE_EXCHANGE',
      text: `Wysoka kwota wymiany (**${formatPln(amountPlnGrosze)} PLN**) — wymagana podwójna weryfikacja płatności.`,
    });
  } else if (amountPln >= SAFETY_THRESHOLDS.MEDIUM_AMOUNT_PLN) {
    score += 15;
    warnings.push({
      severity: 'MEDIUM',
      code: 'ELEVATED_VALUE_EXCHANGE',
      text: `Podwyższona kwota wymiany (**${formatPln(amountPlnGrosze)} PLN**).`,
    });
  }

  if (ELEVATED_RISK_METHODS.has(fromMethod) || ELEVATED_RISK_METHODS.has(toMethod)) {
    score += 20;
    warnings.push({
      severity: 'MEDIUM',
      code: 'PSC_NO_RECEIPT',
      text: 'Metoda **PSC BEZ PARAGONU** — dokładnie sprawdź kod przed przekazaniem środków.',
    });
  }

  const blacklisted = typeof db?.isBlacklisted === 'function' ? db.isBlacklisted(guildId, user?.id) : null;
  if (blacklisted) {
    score += 100;
    warnings.push({
      severity: 'HIGH',
      code: 'BLACKLISTED',
      text: `Użytkownik figuruje na czarnej liście (${blacklisted.reason || 'brak powodu'}).`,
    });
  }

  const history =
    typeof db?.getClientSafetyHistory === 'function' && user?.id
      ? db.getClientSafetyHistory(guildId, user.id, now - DAY_MS)
      : {
          totalExchangeCount: 0,
          completedCount: 0,
          activeCount: 0,
          recentUncompletedCount: 0,
          totalVolumeGrosze: 0,
        };

  if (history.recentUncompletedCount >= SAFETY_THRESHOLDS.RECENT_UNCOMPLETED_HIGH_COUNT) {
    score += 35;
    warnings.push({
      severity: 'HIGH',
      code: 'RECENT_UNCOMPLETED_SPIKE',
      text: `Klient ma **${history.recentUncompletedCount}** nieukończonych/anulowanych ticketów w ostatnich 24h.`,
    });
  }

  // Zaufany klient z historią zrealizowanych wymian obniża delikatnie wynik (ale nie kasuje alertu HIGH)
  if (history.completedCount >= 3 && !blacklisted) {
    score = Math.max(0, score - 10);
  }

  let riskLevel = 'LOW';
  if (score >= 40 || warnings.some((w) => w.severity === 'HIGH')) {
    riskLevel = 'HIGH';
  } else if (score >= 15 || warnings.length > 0) {
    riskLevel = 'MEDIUM';
  }

  return {
    riskLevel,
    score: Math.min(100, score),
    accountAgeDays,
    amountPln,
    blacklisted: Boolean(blacklisted),
    history,
    warnings,
  };
}

/**
 * Buduje kartę alertu Safety Check (Components V2) wysyłaną w tickecie przy wykryciu ryzyka MEDIUM / HIGH.
 */
function buildTicketSafetyAlertPayload(safety, guild = null) {
  const em = createEmojiResolver(guild);
  const isHigh = safety.riskLevel === 'HIGH';
  const badge = isHigh ? '🔴 WYSOKIE RYZYKO' : '🟡 PODWYŻSZONA UWAGA';
  const color = isHigh ? COLORS.WARNING_RED : COLORS.WARN_YELLOW;

  const lines = safety.warnings.map(
    (w) => `> ${w.severity === 'HIGH' ? '🚨' : '⚠️'} ${w.text}`
  );
  if (safety.history.completedCount > 0) {
    lines.push(
      `> ${em.uiText('success')} Historia klienta: **${safety.history.completedCount}** zrealizowanych wymian (\`${formatPln(safety.history.totalVolumeGrosze)} PLN\`).`
    );
  } else {
    lines.push(`> ${em.uiText('info')} Historia klienta: brak wcześniejszych zrealizowanych wymian na serwerze.`);
  }

  const container = new ContainerBuilder()
    .setAccentColor(color)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `### ${em.uiText('shield')} Safety Check — ${badge} (\`${safety.score}/100\`)`
      )
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    )
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} Automatyczny system bezpieczeństwa • ${BRAND.COPYRIGHT}`)
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
  };
}

/**
 * Pełny audyt bezpieczeństwa systemu i serwera (/safetycheck system):
 * - integralność SQLite (PRAGMA integrity_check)
 * - zdrowie puli Worker Threads + live ping
 * - uprawnienia bota na serwerze i na kluczowych kanałach
 * - dostępność wszystkich 7 kategorii cenowych + Pomoc
 * - blokada pisania @everyone na #legit-check
 * - konfiguracja ról limitowych.
 */
async function runGuildSafetyAudit({ guild, db, workerPool = null, client = null }) {
  const checks = [];
  const cfg = db.getOrCreateGuildConfig(guild.id);

  // 1. Integralność bazy SQLite
  try {
    const integrity = db.checkIntegrity();
    checks.push({
      name: 'Baza danych SQLite',
      status: integrity.ok ? 'PASS' : 'FAIL',
      detail: integrity.ok ? 'PRAGMA integrity_check = OK' : `Błąd integralności: ${integrity.result}`,
    });
  } catch (err) {
    checks.push({
      name: 'Baza danych SQLite',
      status: 'FAIL',
      detail: `Wyjątek: ${err?.message || err}`,
    });
  }

  // 2. Pula Worker Threads (Multithreading)
  if (workerPool && typeof workerPool.getStats === 'function') {
    try {
      const stats = workerPool.getStats();
      const ping = await workerPool.ping();
      const ok = ping.ok && stats.aliveWorkers > 0;
      checks.push({
        name: 'Multithreading (Worker Threads)',
        status: ok ? 'PASS' : 'FAIL',
        detail: `Wątki: **${stats.aliveWorkers}/${stats.poolSize}** (zajęte: ${stats.busyWorkers}, kolejka: ${stats.queuedTasks}) • Ping: \`${ping.latencyMs}ms\` • Wykonane: **${stats.completedTasks}**`,
      });
    } catch (err) {
      checks.push({
        name: 'Multithreading (Worker Threads)',
        status: 'FAIL',
        detail: `Ping nieudany: ${err?.message || err}`,
      });
    }
  } else {
    checks.push({
      name: 'Multithreading (Worker Threads)',
      status: 'WARN',
      detail: 'Pula wątków roboczych nie jest aktywna (tryb jednowątkowy).',
    });
  }

  // 3. Uprawnienia bota na serwerze
  const botMember = guild.members.me || (await guild.members.fetchMe().catch(() => null));
  if (botMember) {
    const needed = [
      ['ManageChannels', PermissionFlagsBits.ManageChannels],
      ['ManageRoles', PermissionFlagsBits.ManageRoles],
      ['ManageMessages', PermissionFlagsBits.ManageMessages],
      ['ManageWebhooks', PermissionFlagsBits.ManageWebhooks],
    ];
    const missing = needed.filter(([, bit]) => !botMember.permissions.has(bit)).map(([name]) => name);
    checks.push({
      name: 'Uprawnienia bota na serwerze',
      status: missing.length === 0 ? 'PASS' : 'WARN',
      detail:
        missing.length === 0
          ? 'Wszystkie wymagane uprawnienia aktywne (`ManageChannels`, `ManageRoles`, `ManageMessages`, `ManageWebhooks`).'
          : `Brak globalnych uprawnień: ${missing.map((m) => `\`${m}\``).join(', ')}.`,
    });
  }

  // 4. Kategorie cenowe (7 progów) + Pomoc
  const missingTiers = [];
  for (const tier of REQUIRED_TIER_RANGES) {
    const byId = cfg[tier.key] ? guild.channels.cache.get(cfg[tier.key]) : null;
    const byRange = findCategoryByPriceRange(guild, tier.min, tier.max);
    if ((!byId || byId.type !== ChannelType.GuildCategory) && !byRange) {
      missingTiers.push(tier.label);
    }
  }
  const hasSupportCat =
    (cfg.otherCategoryId && guild.channels.cache.get(cfg.otherCategoryId)?.type === ChannelType.GuildCategory) ||
    Boolean(findExistingChannelBySlug(guild, ChannelType.GuildCategory, 'pomoc'));

  checks.push({
    name: 'Kategorie cenowe (7 progów) i Pomoc',
    status: missingTiers.length === 0 && hasSupportCat ? 'PASS' : 'WARN',
    detail:
      missingTiers.length === 0 && hasSupportCat
        ? 'Wszystkie 7 progów `(0-20)`..`(1000+) PLN` oraz kategoria `Pomoc` są dostępne.'
        : `Brakujące: ${[...missingTiers, ...(hasSupportCat ? [] : ['Pomoc'])].map((x) => `\`${x}\``).join(', ')}.`,
  });

  // 5. Ochrona kanału #legit-check
  const legitCh = cfg.legitCheckChannelId
    ? guild.channels.cache.get(cfg.legitCheckChannelId) ||
      (await guild.channels.fetch(cfg.legitCheckChannelId).catch(() => null))
    : null;
  if (!legitCh) {
    checks.push({
      name: 'Ochrona #legit-check',
      status: 'WARN',
      detail: 'Kanał `#legit-check` nie jest podpięty (użyj `/setup configure` lub `/panel typ:Legit Check`).',
    });
  } else {
    const everyonePerms = legitCh.permissionsFor?.(guild.roles.everyone);
    const readOnlyForEveryone = everyonePerms ? !everyonePerms.has(PermissionFlagsBits.SendMessages) : false;
    const botCanManage = botMember
      ? botMember.permissionsIn(legitCh).has([PermissionFlagsBits.ManageMessages, PermissionFlagsBits.ManageWebhooks])
      : false;

    checks.push({
      name: 'Ochrona #legit-check',
      status: readOnlyForEveryone && botCanManage ? 'PASS' : 'WARN',
      detail: `Kanał <#${legitCh.id}> • \`@everyone\` tylko odczyt: **${readOnlyForEveryone ? 'Tak' : 'Nie'}** • Bot (ManageMessages + Webhooks): **${botCanManage ? 'Tak' : 'Nie'}**.`,
    });
  }

  // 6. Role limitowe
  const limitRoles = getGuildLimitRoles(guild, cfg);
  checks.push({
    name: 'Role limitowe realizatorów',
    status: limitRoles.length > 0 ? 'PASS' : 'WARN',
    detail:
      limitRoles.length > 0
        ? `Wykryto **${limitRoles.length}** ról limitowych (${limitRoles.map((r) => `\`${r.role.name}\``).join(', ')}).`
        : 'Brak ról limitowych (`limit 20/50/100/200`, `NO LIMIT`).',
  });

  // 7. Pamięć procesu i uptime
  const memMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
  const uptimeMin = Math.floor(process.uptime() / 60);
  const wsPing = typeof client?.ws?.ping === 'number' && client.ws.ping >= 0 ? `${Math.round(client.ws.ping)}ms` : 'n/a';
  checks.push({
    name: 'Stan procesu i Discord Gateway',
    status: 'PASS',
    detail: `RAM: \`${memMb} MB\` • Uptime: \`${uptimeMin} min\` • Gateway ping: \`${wsPing}\`.`,
  });

  const failedCount = checks.filter((c) => c.status === 'FAIL').length;
  const warnCount = checks.filter((c) => c.status === 'WARN').length;
  const overall = failedCount > 0 ? 'FAIL' : warnCount > 0 ? 'WARN' : 'PASS';

  return { overall, failedCount, warnCount, checks };
}

module.exports = {
  SAFETY_THRESHOLDS,
  evaluateTicketSafety,
  buildTicketSafetyAlertPayload,
  runGuildSafetyAudit,
};
