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
  { configKey: 'nolimitRoleId', name: 'NO LIMIT', matchRe: /\bno\s*limit\b/i, color: 0x2ecc71 },
  { configKey: 'limit200RoleId', name: 'limit 200', matchRe: /\blimit\s*200\b/i, color: 0x99aab5 },
  { configKey: 'limit100RoleId', name: 'limit 100', matchRe: /\blimit\s*100\b/i, color: 0x99aab5 },
  { configKey: 'limit50RoleId', name: 'limit 50', matchRe: /\blimit\s*50\b/i, color: 0x99aab5 },
  { configKey: 'limit20RoleId', name: 'limit 20', matchRe: /\blimit\s*20\b/i, color: 0x99aab5 },
]);

const TICKET_TIER_CATEGORIES = Object.freeze([
  { key: 'buyTier1CategoryId', name: '$ | Wymiana (0→20)' },
  { key: 'buyTier2CategoryId', name: '$ | Wymiana (20→50)' },
  { key: 'buyTier3CategoryId', name: '$ | Wymiana (50→100)' },
  { key: 'buyTier4CategoryId', name: '$ | Wymiana (100→200)' },
  { key: 'buyTier5CategoryId', name: '$ | Wymiana (200+)' },
  { key: 'otherCategoryId', name: '❓ | Pomoc' },
]);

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
 * Wgrywa brakujące ikony z src/assets jako customowe emoji na serwer Discord.
 */
async function uploadServerIconsFromAssets(guild, actorTag = 'Setup', assetsDir = SRC_ASSETS_DIR) {
  const report = {
    uploaded: [],
    skipped: [],
    failed: [],
    missingPermission: false,
    limitReached: false,
  };

  const botMember = guild.members.me || (await guild.members.fetchMe().catch(() => null));
  const canManageExpressions =
    botMember?.permissions.has(PermissionFlagsBits.ManageGuildExpressions) ||
    botMember?.permissions.has(PermissionFlagsBits.CreateGuildExpressions) ||
    botMember?.permissions.has(PermissionFlagsBits.Administrator);

  if (!canManageExpressions) {
    report.missingPermission = true;
    return report;
  }

  const iconFiles = listIconFiles(assetsDir);
  if (iconFiles.length === 0) return report;

  await guild.emojis.fetch().catch(() => {});
  const existingNames = new Set(
    Array.from(guild.emojis.cache.values()).map((e) => String(e.name || '').toLowerCase())
  );

  for (const icon of iconFiles) {
    const lower = icon.emojiName.toLowerCase();
    if (existingNames.has(lower)) {
      report.skipped.push(icon.emojiName);
      continue;
    }

    try {
      const buf = fs.readFileSync(icon.fullPath);
      const created = await guild.emojis.create({
        attachment: buf,
        name: icon.emojiName,
        reason: `Ticket Bot /setup all — wgrano przez ${actorTag}`,
      });
      existingNames.add(lower);
      report.uploaded.push(created.name);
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

async function ensureCategory(guild, name, overwrites, reason) {
  const existing = guild.channels.cache.find(
    (c) => c.type === ChannelType.GuildCategory && c.name.toLowerCase() === name.toLowerCase()
  );
  if (existing) return { channel: existing, created: false };

  const created = await guild.channels.create({
    name,
    type: ChannelType.GuildCategory,
    permissionOverwrites: overwrites,
    reason,
  });
  return { channel: created, created: true };
}

async function ensureTextChannel(guild, { name, parentId, topic, overwrites, reason }) {
  const existing = guild.channels.cache.find(
    (c) => c.type === ChannelType.GuildText && c.name.toLowerCase() === name.toLowerCase()
  );
  if (existing) {
    if (parentId && existing.parentId !== parentId) {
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
  const recent = await channel.messages.fetch({ limit: 15 }).catch(() => null);
  const existingBotMsgs = recent
    ? Array.from(recent.values()).filter((m) => m.author?.id === botUserId)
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
  if (legitCheckChan.created) channelsCreated.push(`#${legitCheckChan.channel.name}`);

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

module.exports = {
  SRC_ASSETS_DIR,
  normalizeEmojiName,
  listIconFiles,
  uploadServerIconsFromAssets,
  bootstrapFullServer,
};
