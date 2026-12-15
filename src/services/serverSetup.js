'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { COLORS } = require('../../config/defaults');
const {
  buildCalculatorPanelPayload,
  buildFeesPanelPayload,
  buildLegitCheckInfoPayload,
  buildTicketPanelPayload,
  buildTrustGuidePayload,
} = require('./ui');
const { safeAllowedMentions } = require('../security/sanitize');

const SRC_ASSETS_DIR = path.resolve(__dirname, '..', 'assets');
const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const MAX_EMOJI_BYTES = 256 * 1024; // Limit Discorda: 256 KB na emoji

const EMOJI_NAME_ALIASES = Object.freeze({
  succes: 'success',
});

const DEFAULT_ROLES = Object.freeze([
  { configKey: 'sellerRoleId', name: 'Realizator', matchRe: /^@?(?:realizator|sprzedawc)/i, color: COLORS.BRAND_PURPLE },
  { configKey: 'supportRoleId', name: 'Moderator', matchRe: /^@?(?:moderator|support|pomoc)/i, color: 0x3498db },
  { configKey: 'nolimitRoleId', name: 'NO LIMIT', matchRe: /\bno\s*limit\b/i, color: 0x2ecc71 },
  { configKey: 'limit200RoleId', name: 'limit 200', matchRe: /\blimit\s*200\b/i, color: 0x99aab5 },
  { configKey: 'limit100RoleId', name: 'limit 100', matchRe: /\blimit\s*100\b/i, color: 0x99aab5 },
  { configKey: 'limit50RoleId', name: 'limit 50', matchRe: /\blimit\s*50\b/i, color: 0x99aab5 },
  { configKey: 'limit20RoleId', name: 'limit 20', matchRe: /\blimit\s*20\b/i, color: 0x99aab5 },
]);

const TICKET_TIER_CATEGORIES = Object.freeze([
  { key: 'buyTier1CategoryId', name: '(0-20) PLN', min: 0, max: 20 },
  { key: 'buyTier2CategoryId', name: '(20-50) PLN', min: 20, max: 50 },
  { key: 'buyTier3CategoryId', name: '(50-100) PLN', min: 50, max: 100 },
  { key: 'buyTier4CategoryId', name: '(100-200) PLN', min: 100, max: 200 },
  { key: 'buyTier5CategoryId', name: '(200-500) PLN', min: 200, max: 500 },
  { key: 'buyTier6CategoryId', name: '(500-1000) PLN', min: 500, max: 1000 },
  { key: 'buyTier7CategoryId', name: '(1000+) PLN', min: 1000, max: Infinity },
  { key: 'otherCategoryId', name: '❓ | Pomoc', min: null, max: null },
]);

/**
 * Parsuje zakres cenowy PLN z nazwy kategorii Discord, np.:
 * - "(0-20) PLN", "(20-50) PLN", "(200-500) PLN", "(500-1000) PLN", "$ | Wymiana (0→20)" -> { min, max }
 * - "(1000+) PLN", "$ | Wymiana (200+)", "1000+" -> { min, max: Infinity }
 */
function parsePriceTierCategoryName(name) {
  const raw = String(name || '');
  const rangeMatch = /(?:^|[^\d])(\d+)\s*(?:-|–|—|→|->)\s*(\d+)(?:\b|[^\d]|$)/.exec(raw);
  if (rangeMatch) {
    const min = Number.parseInt(rangeMatch[1], 10);
    const max = Number.parseInt(rangeMatch[2], 10);
    if (Number.isFinite(min) && Number.isFinite(max) && max > min) {
      return { min, max };
    }
  }

  const plusMatch = /(?:^|[^\d])(\d+)\s*\+(?:\b|[^\d]|$)/.exec(raw);
  if (plusMatch) {
    const min = Number.parseInt(plusMatch[1], 10);
    if (Number.isFinite(min) && min >= 0) {
      return { min, max: Infinity };
    }
  }

  return null;
}

function amountMatchesPriceTier(amountPln, tier) {
  if (!tier || typeof amountPln !== 'number' || !Number.isFinite(amountPln)) return false;
  const safeAmount = Math.max(0, amountPln);
  if (tier.max === Infinity) {
    return tier.min === 0 ? safeAmount >= 0 : safeAmount > tier.min;
  }
  if (tier.min === 0) {
    return safeAmount >= 0 && safeAmount <= tier.max;
  }
  return safeAmount > tier.min && safeAmount <= tier.max;
}

function compareSnowflakesAsc(aId, bId) {
  try {
    const diff = BigInt(aId) - BigInt(bId);
    return diff < 0n ? -1 : diff > 0n ? 1 : 0;
  } catch {
    return String(aId).localeCompare(String(bId));
  }
}

/**
 * Automatycznie znajduje kategorię Discord odpowiadającą kwocie w PLN po nazwie kategorii
 * (obsługuje zarówno "(0-20) PLN".."(1000+) PLN", jak i "$ | Wymiana (0→20)".."(200+)").
 * Preferuje najwęższy (najbardziej konkretny) pasujący przedział.
 */
function findPriceTierCategoryByAmount(guild, amountPln) {
  if (!guild?.channels?.cache) return null;

  const matches = [];
  for (const ch of guild.channels.cache.values()) {
    if (ch.type !== ChannelType.GuildCategory) continue;
    const tier = parsePriceTierCategoryName(ch.name);
    if (!tier) continue;
    if (amountMatchesPriceTier(amountPln, tier)) {
      const span = tier.max === Infinity ? Number.POSITIVE_INFINITY : tier.max - tier.min;
      matches.push({ channel: ch, span, min: tier.min });
    }
  }

  if (matches.length === 0) return null;

  matches.sort((a, b) => {
    if (a.span !== b.span) return a.span - b.span;
    if (a.min !== b.min) return b.min - a.min;
    return compareSnowflakesAsc(a.channel.id, b.channel.id);
  });
  return matches[0].channel;
}

/**
 * Znajduje istniejącą kategorię cenową o dokładnie podanym zakresie (min, max) — używane przez /setup all,
 * aby ponownie wykorzystać np. "(0-20) PLN" zamiast tworzyć duplikat.
 */
function findCategoryByPriceRange(guild, min, max) {
  if (!guild?.channels?.cache || typeof min !== 'number') return null;

  const matches = [];
  for (const ch of guild.channels.cache.values()) {
    if (ch.type !== ChannelType.GuildCategory) continue;
    const tier = parsePriceTierCategoryName(ch.name);
    if (tier && tier.min === min && tier.max === max) {
      matches.push(ch);
    }
  }
  if (matches.length === 0) return null;
  matches.sort((a, b) => compareSnowflakesAsc(a.id, b.id));
  return matches[0];
}

function normalizeEmojiName(filename) {
  const base = path.basename(filename, path.extname(filename));
  const cleaned = base.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 32);
  if (cleaned.length < 2) return null;
  const lower = cleaned.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(EMOJI_NAME_ALIASES, lower)) {
    return EMOJI_NAME_ALIASES[lower];
  }
  return cleaned;
}

/**
 * Skanuje katalog src/assets i zwraca bezpieczną listę plików graficznych gotowych do wgrania jako emoji.
 */
function listIconFiles(assetsDir = SRC_ASSETS_DIR) {
  if (!fs.existsSync(assetsDir)) return [];

  const entries = fs.readdirSync(assetsDir, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    // Bezpieczeństwo: tylko zwykłe pliki (bez podkatalogów i symlinków)
    if (!entry.isFile() || entry.isSymbolicLink()) continue;

    const ext = path.extname(entry.name).toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.has(ext)) continue;

    const emojiName = normalizeEmojiName(entry.name);
    if (!emojiName) continue;

    const fullPath = path.join(assetsDir, entry.name);
    const stat = fs.statSync(fullPath);
    if (stat.size <= 0 || stat.size > MAX_EMOJI_BYTES) continue;

    files.push({
      fileName: entry.name,
      fullPath,
      emojiName,
      size: stat.size,
    });
  }

  files.sort((a, b) => a.emojiName.localeCompare(b.emojiName));
  return files;
}

/**
 * Wgrywa brakujące (lub przy replaceExisting=true podmienia istniejące) ikony z src/assets jako customowe emoji na serwer Discord.
 */
async function uploadServerIconsFromAssets(
  guild,
  actorTag = 'Setup',
  assetsDir = SRC_ASSETS_DIR,
  { replaceExisting = false } = {}
) {
  const report = {
    uploaded: [],
    replaced: [],
    skipped: [],
    failed: [],
    missingPermission: false,
    limitReached: false,
  };

  const botMember = guild.members.me || (await guild.members.fetchMe().catch(() => null));
  const canManageExpressions =
    botMember?.permissions.has(PermissionFlagsBits.ManageGuildExpressions) ||
    (!replaceExisting && botMember?.permissions.has(PermissionFlagsBits.CreateGuildExpressions)) ||
    botMember?.permissions.has(PermissionFlagsBits.Administrator);

  if (!canManageExpressions) {
    report.missingPermission = true;
    return report;
  }

  const iconFiles = listIconFiles(assetsDir);
  if (iconFiles.length === 0) return report;

  await guild.emojis.fetch().catch(() => {});
  const existingByLower = new Map();
  for (const e of guild.emojis.cache.values()) {
    const key = String(e.name || '').toLowerCase();
    if (key) existingByLower.set(key, e);
  }

  for (const icon of iconFiles) {
    const lower = icon.emojiName.toLowerCase();
    const existing = existingByLower.get(lower);

    if (existing && !replaceExisting) {
      report.skipped.push(icon.emojiName);
      continue;
    }

    try {
      if (existing && replaceExisting) {
        await existing.delete(`Ticket Bot /setup icons (nadpisz) — przez ${actorTag}`);
        existingByLower.delete(lower);
      }

      const buf = fs.readFileSync(icon.fullPath);
      const created = await guild.emojis.create({
        attachment: buf,
        name: icon.emojiName,
        reason: `Ticket Bot /setup ${replaceExisting ? 'icons (nadpisz)' : 'all'} — wgrano przez ${actorTag}`,
      });
      existingByLower.set(lower, created);
      if (existing) {
        report.replaced.push(created.name);
      } else {
        report.uploaded.push(created.name);
      }
    } catch (err) {
      // Kod 30008 = Maximum number of emojis reached
      if (err?.code === 30008) {
        report.limitReached = true;
        report.failed.push(`${icon.emojiName} (brak wolnych slotów emoji)`);
        break;
      }
      report.failed.push(`${icon.emojiName} (${err?.message || 'błąd'})`);
    }
  }

  // Odśwież cache emoji serwera, aby panele od razu użyły świeżo wgranych ikon
  await guild.emojis.fetch().catch(() => {});
  return report;
}

/**
 * Normalizuje nazwę kanału/kategorii Discord do czystego sluga ASCII:
 * usuwa emoji, polskie znaki (ą/ć/ę/ł/ń/ó/ś/ź/ż), separatory (｜, ・, ×, •) i znaki specjalne.
 * Np. "｜📩・stwórz・ticket" -> "stworz-ticket", "× 🛡️ ・ ZAUFANIE" -> "zaufanie".
 */
function normalizeDiscordSlug(name) {
  return String(name || '')
    .replace(/\s*→\s*\d+$/u, '')
    .replace(/[łŁ]/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function matchesDiscordSlug(actualName, targetName) {
  const actual = normalizeDiscordSlug(actualName);
  const target = normalizeDiscordSlug(targetName);
  if (!actual || !target) return false;
  return actual === target || actual.endsWith(`-${target}`);
}

function findExistingChannelBySlug(guild, type, targetName, { preferredId = null } = {}) {
  if (preferredId) {
    const byId = guild.channels.cache.get(preferredId);
    if (byId && byId.type === type && matchesDiscordSlug(byId.name, targetName)) {
      return byId;
    }
  }

  const matches = Array.from(guild.channels.cache.values()).filter(
    (c) => c.type === type && matchesDiscordSlug(c.name, targetName)
  );
  if (matches.length === 0) return null;

  // Zawsze preferuj najstarszy (oryginalny) kanał, aby uniknąć używania nowszych duplikatów
  matches.sort((a, b) => {
    try {
      const diff = BigInt(a.id) - BigInt(b.id);
      return diff < 0n ? -1 : diff > 0n ? 1 : 0;
    } catch {
      return String(a.id).localeCompare(String(b.id));
    }
  });
  return matches[0];
}

async function ensureCategory(guild, name, overwrites, reason) {
  const existing = findExistingChannelBySlug(guild, ChannelType.GuildCategory, name);
  if (existing) return { channel: existing, created: false };

  const created = await guild.channels.create({
    name,
    type: ChannelType.GuildCategory,
    permissionOverwrites: overwrites,
    reason,
  });
  return { channel: created, created: true };
}

async function ensureTextChannel(guild, { name, parentId, topic, overwrites, reason, preferredId = null }) {
  const existing = findExistingChannelBySlug(guild, ChannelType.GuildText, name, { preferredId });
  if (existing) {
    if (parentId && !existing.parentId) {
      await existing.setParent(parentId, { lockPermissions: false }).catch(() => {});
    }
    return { channel: existing, created: false };
  }

  const created = await guild.channels.create({
    name,
    type: ChannelType.GuildText,
    parent: parentId || undefined,
    topic,
    permissionOverwrites: overwrites,
    reason,
  });
  return { channel: created, created: true };
}

async function deployPanelToChannel(channel, payload, botUserId, { replaceExisting = false } = {}) {
  const botMember =
    channel.guild?.members?.me ||
    (await channel.guild?.members?.fetchMe?.().catch(() => null));
  const perms = botMember ? botMember.permissionsIn(channel) : null;
  if (
    perms &&
    (!perms.has(PermissionFlagsBits.SendMessages) ||
      (Array.isArray(payload?.files) && payload.files.length > 0 && !perms.has(PermissionFlagsBits.AttachFiles)))
  ) {
    const err = new Error('Missing Permissions');
    err.code = 50013;
    throw err;
  }

  const recent = await channel.messages.fetch({ limit: 15 }).catch(() => null);
  const existingBotMsgs = recent
    ? Array.from(recent.values()).filter((m) => m.author?.id === botUserId && !m.webhookId)
    : [];

  if (existingBotMsgs.length > 0 && !replaceExisting) {
    return { sent: false, skipped: true };
  }

  if (replaceExisting) {
    for (const msg of existingBotMsgs) {
      await msg.delete().catch(() => {});
    }
  }

  const sent = await channel.send({
    ...payload,
    allowedMentions: safeAllowedMentions(),
  });
  return { sent: true, skipped: false, messageId: sent.id };
}

/**
 * Buduje cały serwer od zera:
 * 1) Wgrywa ikony z C:\Users\Dawid\Desktop\bot\src\assets
 * 2) Tworzy role (Sprzedawca, NO LIMIT, limit 200/100/50/20)
 * 3) Tworzy kategorie i kanały (PROWIZJE, TICKET, 5 progów cenowych Wymiana, Pomoc, ADMINISTRACJA/#logi-ticketow)
 * 4) Zapisuje konfigurację w SQLite
 * 5) Wysyła gotowe 3 panele (Lista Prowizji, Kalkulator, Stwórz Ticket) z wgranymi ikonami
 */
async function bootstrapFullServer({ guild, client, db, actorUser, replacePanels = false }) {
  const reason = `Ticket Bot /setup all przez ${actorUser.tag}`;
  const botId = client.user.id;
  const everyoneId = guild.roles.everyone.id;

  // 1. Wgraj ikony z src/assets
  const icons = await uploadServerIconsFromAssets(guild, actorUser.tag);

  // 2. Utwórz brakujące role i zapisz ich ID w bazie (dla /newseller oraz dostępu wg kwoty)
  const rolesCreated = [];
  const rolesExisting = [];
  const currentCfg = db.getOrCreateGuildConfig(guild.id);
  const rolePatch = {};

  for (const spec of DEFAULT_ROLES) {
    const savedId = currentCfg[spec.configKey];
    let role = savedId ? guild.roles.cache.get(savedId) : null;
    if (!role) {
      role = guild.roles.cache.find(
        (r) => !r.managed && r.id !== everyoneId && spec.matchRe.test(r.name)
      );
    }

    if (!role) {
      role = await guild.roles.create({
        name: spec.name,
        color: spec.color,
        mentionable: false,
        permissions: [], // Bezpieczeństwo: role nigdy nie dostają Administratora
        reason,
      });
      rolesCreated.push(role.name);
    } else {
      rolesExisting.push(role.name);
    }

    rolePatch[spec.configKey] = role.id;
  }

  // Uprawnienia dla publicznych kanałów panelowych (tylko odczyt dla graczy)
  const publicReadOnlyOverwrites = [
    {
      id: everyoneId,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory],
      deny: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.AddReactions],
    },
    {
      id: botId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ManageMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    },
  ];

  const privateAdminOverwrites = [
    { id: everyoneId, deny: [PermissionFlagsBits.ViewChannel] },
    {
      id: botId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    },
  ];

  // Uprawnienia dla kanału #legit-check (domyślnie tylko odczyt dla @everyone — bot sam odblokowuje pisanie klientowi po zakończeniu wymiany!)
  const legitCheckOverwrites = [
    {
      id: everyoneId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.ReadMessageHistory,
      ],
      deny: [PermissionFlagsBits.SendMessages],
    },
    {
      id: botId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.ManageMessages,
        PermissionFlagsBits.ManageWebhooks,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    },
  ];

  const channelsCreated = [];

  // 3a. Kategoria ZAUFANIE: #czy-legit (informacje) oraz #legit-check (opinie + webhooki)
  const trustCat = await ensureCategory(guild, 'ZAUFANIE', publicReadOnlyOverwrites, reason);
  if (trustCat.created) channelsCreated.push(`📁 ${trustCat.channel.name}`);

  const trustInfoChan = await ensureTextChannel(guild, {
    name: 'czy-legit',
    parentId: trustCat.channel.id,
    topic: 'Zasady bezpieczeństwa i weryfikacja wymian — Ticket Bot',
    overwrites: publicReadOnlyOverwrites,
    reason,
  });
  if (trustInfoChan.created) channelsCreated.push(`#${trustInfoChan.channel.name}`);

  const legitCheckChan = await ensureTextChannel(guild, {
    name: 'legit-check',
    parentId: trustCat.channel.id,
    topic: 'Zweryfikowane opinie (+rep) klientów po wymianach — Ticket Bot',
    overwrites: legitCheckOverwrites,
    reason,
  });
  if (legitCheckChan.created) {
    channelsCreated.push(`#${legitCheckChan.channel.name}`);
  } else {
    await legitCheckChan.channel.permissionOverwrites
      ?.edit(everyoneId, { SendMessages: false }, { reason })
      .catch(() => {});
  }

  // 3b. Kategorie i kanały panelowe: PROWIZJE oraz TICKET
  const feesCat = await ensureCategory(guild, 'PROWIZJE', publicReadOnlyOverwrites, reason);
  if (feesCat.created) channelsCreated.push(`📁 ${feesCat.channel.name}`);

  const feesChan = await ensureTextChannel(guild, {
    name: 'lista-prowizji',
    parentId: feesCat.channel.id,
    topic: 'Aktualna lista prowizji wymian — Ticket Bot',
    overwrites: publicReadOnlyOverwrites,
    reason,
  });
  if (feesChan.created) channelsCreated.push(`#${feesChan.channel.name}`);

  const calcChan = await ensureTextChannel(guild, {
    name: 'oblicz-prowizje',
    parentId: feesCat.channel.id,
    topic: 'Interaktywny kalkulator prowizji (PLN / USD / EUR) — Ticket Bot',
    overwrites: publicReadOnlyOverwrites,
    reason,
  });
  if (calcChan.created) channelsCreated.push(`#${calcChan.channel.name}`);

  const ticketCat = await ensureCategory(guild, 'TICKET', publicReadOnlyOverwrites, reason);
  if (ticketCat.created) channelsCreated.push(`📁 ${ticketCat.channel.name}`);

  const ticketPanelChan = await ensureTextChannel(guild, {
    name: 'stworz-ticket',
    parentId: ticketCat.channel.id,
    topic: 'Otwórz ticket wymiany lub pomocy — Ticket Bot',
    overwrites: publicReadOnlyOverwrites,
    reason,
  });
  if (ticketPanelChan.created) channelsCreated.push(`#${ticketPanelChan.channel.name}`);

  // 4. Kategorie progów cenowych dla otwieranych ticketów
  const patch = { ...rolePatch };

  for (const spec of TICKET_TIER_CATEGORIES) {
    const existingById = currentCfg[spec.key] ? guild.channels.cache.get(currentCfg[spec.key]) : null;
    if (existingById && existingById.type === ChannelType.GuildCategory) {
      patch[spec.key] = existingById.id;
      continue;
    }

    if (typeof spec.min === 'number') {
      const existingByRange = findCategoryByPriceRange(guild, spec.min, spec.max);
      if (existingByRange) {
        patch[spec.key] = existingByRange.id;
        continue;
      }
    }

    const res = await ensureCategory(guild, spec.name, undefined, reason);
    patch[spec.key] = res.channel.id;
    if (res.created) channelsCreated.push(`📁 ${res.channel.name}`);
  }
  patch.defaultCategoryId = patch.buyTier1CategoryId;

  // 5. Kategoria ADMINISTRACJA + prywatny kanał #logi-ticketow
  const adminCat = await ensureCategory(guild, 'ADMINISTRACJA', privateAdminOverwrites, reason);
  if (adminCat.created) channelsCreated.push(`📁 ${adminCat.channel.name}`);

  const logChan = await ensureTextChannel(guild, {
    name: 'logi-ticketow',
    parentId: adminCat.channel.id,
    topic: 'Logi transakcji i transkrypty HTML — Ticket Bot',
    overwrites: privateAdminOverwrites,
    reason,
  });
  if (logChan.created) channelsCreated.push(`#${logChan.channel.name}`);
  patch.logChannelId = logChan.channel.id;
  patch.legitCheckChannelId = legitCheckChan.channel.id;

  const updatedConfig = db.updateGuildConfig(guild.id, patch);

  // 6. Wyślij gotowe panele i wiadomości informacyjne z wgranymi customowymi ikonami
  const panelsDeployed = [];

  const pTrust = await deployPanelToChannel(
    trustInfoChan.channel,
    buildTrustGuidePayload(updatedConfig, guild, legitCheckChan.channel.id),
    botId,
    { replaceExisting: replacePanels }
  );
  if (pTrust.sent) panelsDeployed.push(`<#${trustInfoChan.channel.id}> (Informacje Zaufanie)`);

  const pLegit = await deployPanelToChannel(
    legitCheckChan.channel,
    buildLegitCheckInfoPayload(updatedConfig, guild),
    botId,
    { replaceExisting: replacePanels }
  );
  if (pLegit.sent) {
    if (pLegit.messageId) {
      db.updateGuildConfig(guild.id, { legitCheckStickyMessageId: pLegit.messageId });
    }
    panelsDeployed.push(`<#${legitCheckChan.channel.id}> (Legit Check Wzór)`);
  }
  const pFees = await deployPanelToChannel(
    feesChan.channel,
    buildFeesPanelPayload(updatedConfig, guild),
    botId,
    { replaceExisting: replacePanels }
  );
  if (pFees.sent) panelsDeployed.push(`<#${feesChan.channel.id}> (Lista Prowizji)`);

  const pCalc = await deployPanelToChannel(
    calcChan.channel,
    buildCalculatorPanelPayload(updatedConfig, guild),
    botId,
    { replaceExisting: replacePanels }
  );
  if (pCalc.sent) panelsDeployed.push(`<#${calcChan.channel.id}> (Kalkulator)`);

  const pTicket = await deployPanelToChannel(
    ticketPanelChan.channel,
    buildTicketPanelPayload(updatedConfig, guild),
    botId,
    { replaceExisting: replacePanels }
  );
  if (pTicket.sent) panelsDeployed.push(`<#${ticketPanelChan.channel.id}> (Stwórz Ticket)`);

  db.logAudit(guild.id, null, actorUser.id, 'SETUP_ALL', {
    iconsUploaded: icons.uploaded.length,
    rolesCreated,
    channelsCreatedCount: channelsCreated.length,
    panelsDeployedCount: panelsDeployed.length,
  });

  return {
    icons,
    rolesCreated,
    rolesExisting,
    channelsCreated,
    panelsDeployed,
    updatedConfig,
  };
}

/**
 * Odświeża panele bota wyłącznie na już istniejących kanałach (dopasowanych po nazwie niezależnie od emoji/ozdobników).
 * NIGDY nie tworzy nowych kanałów, kategorii ani ról.
 */
async function refreshExistingPanels({ guild, client, db, actorUser }) {
  const botId = client.user.id;
  await guild.channels.fetch().catch(() => {});
  await guild.emojis.fetch().catch(() => {});

  const currentCfg = db.getOrCreateGuildConfig(guild.id);
  const trustInfoChan = findExistingChannelBySlug(guild, ChannelType.GuildText, 'czy-legit');
  const legitCheckChan = findExistingChannelBySlug(guild, ChannelType.GuildText, 'legit-check');
  const feesChan = findExistingChannelBySlug(guild, ChannelType.GuildText, 'lista-prowizji');
  const calcChan = findExistingChannelBySlug(guild, ChannelType.GuildText, 'oblicz-prowizje');
  const ticketPanelChan = findExistingChannelBySlug(guild, ChannelType.GuildText, 'stworz-ticket');

  const patch = {};
  if (legitCheckChan) patch.legitCheckChannelId = legitCheckChan.id;
  const updatedConfig =
    Object.keys(patch).length > 0 ? db.updateGuildConfig(guild.id, patch) : currentCfg;

  const refreshed = [];
  const missing = [];
  const failed = [];

  async function tryDeploy(channel, missingLabel, label, payload, onSent = null) {
    if (!channel) {
      missing.push(missingLabel);
      return;
    }
    try {
      const res = await deployPanelToChannel(channel, payload, botId, { replaceExisting: true });
      if (res.sent) {
        if (typeof onSent === 'function') onSent(res);
        refreshed.push(`<#${channel.id}> (${label})`);
      }
    } catch (err) {
      failed.push(`<#${channel.id}> (${label} — ${err?.code === 50013 ? 'brak uprawnień bota na tym kanale' : err?.message || 'błąd'})`);
    }
  }

  await tryDeploy(
    trustInfoChan,
    '#czy-legit',
    'Informacje Zaufanie',
    buildTrustGuidePayload(updatedConfig, guild, legitCheckChan?.id || updatedConfig.legitCheckChannelId)
  );

  await tryDeploy(
    legitCheckChan,
    '#legit-check',
    'Legit Check Wzór',
    buildLegitCheckInfoPayload(updatedConfig, guild),
    (res) => {
      if (res.messageId) {
        db.updateGuildConfig(guild.id, { legitCheckStickyMessageId: res.messageId });
      }
    }
  );

  await tryDeploy(
    feesChan,
    '#lista-prowizji',
    'Lista Prowizji',
    buildFeesPanelPayload(updatedConfig, guild)
  );

  await tryDeploy(
    calcChan,
    '#oblicz-prowizje',
    'Kalkulator',
    buildCalculatorPanelPayload(updatedConfig, guild)
  );

  await tryDeploy(
    ticketPanelChan,
    '#stworz-ticket',
    'Stwórz Ticket',
    buildTicketPanelPayload(updatedConfig, guild)
  );

  db.logAudit(guild.id, null, actorUser.id, 'SETUP_PANELS', {
    refreshedCount: refreshed.length,
    missing,
    failedCount: failed.length,
  });

  return { refreshed, missing, failed };
}

module.exports = {
  SRC_ASSETS_DIR,
  normalizeEmojiName,
  normalizeDiscordSlug,
  matchesDiscordSlug,
  findExistingChannelBySlug,
  parsePriceTierCategoryName,
  findPriceTierCategoryByAmount,
  findCategoryByPriceRange,
  listIconFiles,
  uploadServerIconsFromAssets,
  bootstrapFullServer,
  refreshExistingPanels,
};
