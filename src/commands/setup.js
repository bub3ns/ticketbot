'use strict';

const {
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} = require('discord.js');
const { COLORS, LIMITS } = require('../../config/defaults');
const { getGuildLimitRoles, isAdmin } = require('../security/permissions');
const {
  bootstrapFullServer,
  findCategoryByPriceRange,
  findExistingChannelBySlug,
  refreshExistingPanels,
  uploadServerIconsFromAssets,
} = require('../services/serverSetup');
const { formatPln, isSafeHttpUrl, sanitizeUserText } = require('../security/sanitize');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Konfiguracja systemu Ticket Bot (wyłącznie Administrator)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName('all')
        .setDescription('Buduje cały serwer od zera: ikony z src/assets, role (z zapisem ID), kanały i panele')
        .addBooleanOption((opt) =>
          opt
            .setName('odswiez_panele')
            .setDescription('Czy zastąpić istniejące panele bota nowymi (domyślnie: nie)')
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('icons')
        .setDescription('Wgrywa na serwer brakujące (lub podmienia istniejące) ikony emoji z folderu src/assets')
        .addBooleanOption((opt) =>
          opt
            .setName('nadpisz')
            .setDescription('Czy zastąpić już istniejące emoji nowszymi plikami z src/assets (domyślnie: nie)')
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('panels')
        .setDescription('Odświeża panele bota na istniejących kanałach BEZ tworzenia nowych kanałów i kategorii')
    )
    .addSubcommand((sub) =>
      sub
        .setName('configure')
        .setDescription('Ręcznie ustaw role, kategorie, logi i parametry bezpieczeństwa')
        .addRoleOption((opt) =>
          opt.setName('rola_realizatora').setDescription('Główna rola realizatora (Realizator)')
        )
        .addRoleOption((opt) =>
          opt.setName('rola_customera').setDescription('Rola klienta (Customer) nadawana po zakończonej wymianie')
        )
        .addRoleOption((opt) =>
          opt.setName('rola_admina').setDescription('Dodatkowa rola administratora bota')
        )
        .addRoleOption((opt) =>
          opt.setName('rola_moderatora').setDescription('Osobna rola Moderatora obsługująca tickety pomocy')
        )
        .addRoleOption((opt) => opt.setName('rola_limit_20').setDescription('Rola limit 20'))
        .addRoleOption((opt) => opt.setName('rola_limit_50').setDescription('Rola limit 50'))
        .addRoleOption((opt) => opt.setName('rola_limit_100').setDescription('Rola limit 100'))
        .addRoleOption((opt) => opt.setName('rola_limit_200').setDescription('Rola limit 200'))
        .addRoleOption((opt) => opt.setName('rola_no_limit').setDescription('Rola NO LIMIT'))
        .addChannelOption((opt) =>
          opt
            .setName('kategoria_wymiana_0_20')
            .setDescription('Kategoria dla wymian (0 -> 20 PLN)')
            .addChannelTypes(ChannelType.GuildCategory)
        )
        .addChannelOption((opt) =>
          opt
            .setName('kategoria_wymiana_20_50')
            .setDescription('Kategoria dla wymian (20 -> 50 PLN)')
            .addChannelTypes(ChannelType.GuildCategory)
        )
        .addChannelOption((opt) =>
          opt
            .setName('kategoria_wymiana_50_100')
            .setDescription('Kategoria dla wymian (50 -> 100 PLN)')
            .addChannelTypes(ChannelType.GuildCategory)
        )
        .addChannelOption((opt) =>
          opt
            .setName('kategoria_wymiana_100_200')
            .setDescription('Kategoria dla wymian (100 -> 200 PLN)')
            .addChannelTypes(ChannelType.GuildCategory)
        )
        .addChannelOption((opt) =>
          opt
            .setName('kategoria_wymiana_200_plus')
            .setDescription('Kategoria dla wymian (200+ PLN)')
            .addChannelTypes(ChannelType.GuildCategory)
        )
        .addChannelOption((opt) =>
          opt
            .setName('kategoria_pomoc')
            .setDescription('Kategoria dla ticketów Pomoc')
            .addChannelTypes(ChannelType.GuildCategory)
        )
        .addChannelOption((opt) =>
          opt
            .setName('kanal_logow')
            .setDescription('Kanał na transkrypty HTML i logi transakcji')
            .addChannelTypes(ChannelType.GuildText)
        )
        .addChannelOption((opt) =>
          opt
            .setName('kanal_logow_pomocy')
            .setDescription('Opcjonalny osobny kanał logów i transkryptów dla ticketów pomocy')
            .addChannelTypes(ChannelType.GuildText)
        )
        .addChannelOption((opt) =>
          opt
            .setName('kanal_legit_check')
            .setDescription('Kanał #legit-check do automatycznych opinii (+rep) przez webhook')
            .addChannelTypes(ChannelType.GuildText)
        )
        .addChannelOption((opt) =>
          opt
            .setName('kanal_opinii')
            .setDescription('Kanał #opinie do publikowania ocen z gwiazdkami (1–5 ⭐) po zamknięciu ticketa')
            .addChannelTypes(ChannelType.GuildText)
        )
        .addChannelOption((opt) =>
          opt
            .setName('kanal_powitalni')
            .setDescription('Kanał #powitalnia dla automatycznych wiadomości powitalnych nowych członków')
            .addChannelTypes(ChannelType.GuildText)
        )
        .addIntegerOption((opt) =>
          opt
            .setName('czas_losowania')
            .setDescription(`Czas losowania przejęcia w sekundach (${LIMITS.MIN_RAFFLE_SECONDS}-${LIMITS.MAX_RAFFLE_SECONDS})`)
            .setMinValue(LIMITS.MIN_RAFFLE_SECONDS)
            .setMaxValue(LIMITS.MAX_RAFFLE_SECONDS)
        )
        .addIntegerOption((opt) =>
          opt
            .setName('max_otwartych')
            .setDescription('Maksymalna liczba otwartych ticketów na użytkownika (1-5)')
            .setMinValue(1)
            .setMaxValue(5)
        )
        .addStringOption((opt) =>
          opt
            .setName('url_banera')
            .setDescription('Własny link HTTPS do banera panelu (lub wpisz "default" aby użyć lokalnego)')
            .setMaxLength(500)
        )
        .addBooleanOption((opt) =>
          opt
            .setName('blokuj_po_przejeciu')
            .setDescription('Wycisz innych realizatorów na kanale po przejęciu ticketa')
        )
        .addBooleanOption((opt) =>
          opt
            .setName('transkrypt_dm')
            .setDescription('Wysyłaj klientowi transkrypt HTML na DM przy zamknięciu')
        )
    )
    .addSubcommand((sub) =>
      sub.setName('view').setDescription('Wyświetla aktualną konfigurację serwera i zapisane ID ról')
    ),

  async execute(interaction, ctx) {
    const current = ctx.db.getOrCreateGuildConfig(interaction.guildId);
    if (!isAdmin(interaction.member, current)) {
      return interaction.reply({
        content: '❌ Tylko Administrator może zarządzać konfiguracją bota.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const sub = interaction.options.getSubcommand();

    if (sub === 'view') {
      return interaction.reply({
        embeds: [buildConfigEmbed(current, interaction.guild)],
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'icons') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const replaceExisting = interaction.options.getBoolean('nadpisz') || false;
      const lock = await ctx.locks.runExclusive(`setup:${interaction.guildId}`, async () =>
        uploadServerIconsFromAssets(interaction.guild, interaction.user.tag, undefined, { replaceExisting })
      );
      if (!lock.acquired) {
        return interaction.editReply({ content: '⏳ Na tym serwerze trwa już konfiguracja `/setup`.' });
      }
      const icons = lock.result;
      if (icons.missingPermission) {
        return interaction.editReply({
          content:
            '❌ Bot nie ma uprawnienia **Zarządzanie wyrażeniami (Manage Expressions)**, aby wgrać emoji na serwer. Nadaj je roli `Ticket Bot` i spróbuj ponownie.',
        });
      }
      const lines = [
        '✅ Synchronizacja ikon z `src/assets` zakończona!',
        `• **Wgrano nowe (${icons.uploaded.length}):** ${icons.uploaded.length > 0 ? icons.uploaded.map((n) => `\`:${n}:\``).join(', ') : 'brak'}`,
      ];
      if (icons.replaced.length > 0) {
        lines.push(`• **Podmieniono istniejące (${icons.replaced.length}):** ${icons.replaced.map((n) => `\`:${n}:\``).join(', ')}`);
      }
      lines.push(`• **Pominięto (już istniały): ${icons.skipped.length}**`);
      if (icons.failed.length > 0) {
        lines.push(`• **Błędy (${icons.failed.length}):** ${icons.failed.slice(0, 5).join(', ')}`);
      }
      return interaction.editReply({ content: lines.join('\n') });
    }

    if (sub === 'panels') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const lock = await ctx.locks.runExclusive(`setup:${interaction.guildId}`, async () =>
        refreshExistingPanels({
          guild: interaction.guild,
          client: ctx.client,
          db: ctx.db,
          actorUser: interaction.user,
        })
      );
      if (!lock.acquired) {
        return interaction.editReply({ content: '⏳ Na tym serwerze trwa już konfiguracja `/setup`.' });
      }
      const { refreshed, missing, failed = [] } = lock.result;
      await ctx.legitCounter?.syncGuild(interaction.guild);
      await ctx.reviewsCounter?.syncGuild(interaction.guild);
      const lines = [
        '✅ **Odświeżono panele na istniejących kanałach (bez tworzenia żadnych nowych kanałów)!**',
        `• **Zaktualizowane panele (${refreshed.length}):** ${refreshed.length > 0 ? refreshed.join(', ') : 'brak'}`,
      ];
      if (failed.length > 0) {
        lines.push(`• **Błędy uprawnień (${failed.length}):** ${failed.join(', ')}`);
      }
      if (missing.length > 0) {
        lines.push(`• **Nie znaleziono kanałów:** ${missing.join(', ')} *(możesz wysłać ręcznie przez \`/panel\`)*`);
      }
      return interaction.editReply({ content: lines.join('\n') });
    }

    if (sub === 'all') {
      const guild = interaction.guild;
      const botMember = guild.members.me || (await guild.members.fetchMe().catch(() => null));
      if (
        !botMember?.permissions.has(PermissionFlagsBits.ManageChannels) ||
        !botMember?.permissions.has(PermissionFlagsBits.ManageRoles)
      ) {
        return interaction.reply({
          content:
            '❌ Bot potrzebuje uprawnień **Zarządzanie kanałami**, **Zarządzanie rolami** (oraz **Zarządzanie wyrażeniami** do wgrywania ikon), aby uruchomić `/setup all`.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const replacePanels = Boolean(interaction.options.getBoolean('odswiez_panele'));
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const lock = await ctx.locks.runExclusive(`setup:${guild.id}`, async () =>
        bootstrapFullServer({
          guild,
          client: ctx.client,
          db: ctx.db,
          actorUser: interaction.user,
          replacePanels,
        })
      );

      if (!lock.acquired) {
        return interaction.editReply({ content: '⏳ Na tym serwerze trwa już konfiguracja `/setup`.' });
      }

      const res = lock.result;
      await ctx.legitCounter?.syncGuild(guild);
      await ctx.reviewsCounter?.syncGuild(guild);
      const lines = ['✅ **Pełna konfiguracja serwera (`/setup all`) zakończona!**'];

      if (res.icons.missingPermission) {
        lines.push(
          '⚠️ **Ikony:** pominięto (brak uprawnienia `Zarządzanie wyrażeniami / Manage Expressions` dla roli `Ticket Bot`). Nadaj je i wpisz `/setup icons`.'
        );
      } else {
        lines.push(
          `🎨 **Ikony z \`src/assets\`:** wgrano **${res.icons.uploaded.length}**, już istniało **${res.icons.skipped.length}**${
            res.icons.failed.length > 0 ? `, błędy: **${res.icons.failed.length}**` : ''
          }`
        );
      }

      lines.push(
        `🛡️ **Role (ID zapisane w bazie):** utworzono **${res.rolesCreated.length}** (${res.rolesCreated.join(', ') || 'brak nowych'}), wykryto **${res.rolesExisting.length}**`
      );
      lines.push(
        `📁 **Kategorie i kanały:** utworzono **${res.channelsCreated.length}**${
          res.channelsCreated.length > 0 ? ` (${res.channelsCreated.join(', ')})` : ' (wszystkie już istniały)'
        }`
      );
      lines.push(
        `📋 **Panele:** ${res.panelsDeployed.length > 0 ? res.panelsDeployed.join(', ') : 'panele były już wysłane (użyj `odswiez_panele:True` aby je odświeżyć)'}`
      );

      return interaction.editReply({
        content: lines.join('\n'),
        embeds: [buildConfigEmbed(res.updatedConfig, guild)],
      });
    }

    // sub === 'configure'
    const patch = {};
    const roleFields = [
      ['rola_realizatora', 'sellerRoleId'],
      ['rola_customera', 'customerRoleId'],
      ['rola_admina', 'adminRoleId'],
      ['rola_moderatora', 'supportRoleId'],
      ['rola_limit_20', 'limit20RoleId'],
      ['rola_limit_50', 'limit50RoleId'],
      ['rola_limit_100', 'limit100RoleId'],
      ['rola_limit_200', 'limit200RoleId'],
      ['rola_no_limit', 'nolimitRoleId'],
    ];

    for (const [optName, configKey] of roleFields) {
      const role = interaction.options.getRole(optName);
      if (role) {
        if (role.id === interaction.guildId) {
          return interaction.reply({
            content: '❌ Nie można ustawić roli `@everyone` jako roli realizatora, limitowej ani admina!',
            flags: MessageFlags.Ephemeral,
          });
        }
        patch[configKey] = role.id;
      }
    }

    const tier1 = interaction.options.getChannel('kategoria_wymiana_0_20');
    const tier2 = interaction.options.getChannel('kategoria_wymiana_20_50');
    const tier3 = interaction.options.getChannel('kategoria_wymiana_50_100');
    const tier4 = interaction.options.getChannel('kategoria_wymiana_100_200');
    const tier5 = interaction.options.getChannel('kategoria_wymiana_200_plus');
    const otherCat = interaction.options.getChannel('kategoria_pomoc');
    const logChannel = interaction.options.getChannel('kanal_logow');
    const supportLogChannel = interaction.options.getChannel('kanal_logow_pomocy');
    const legitCheckChannel = interaction.options.getChannel('kanal_legit_check');
    const reviewsChannel = interaction.options.getChannel('kanal_opinii');
    const welcomeChannel = interaction.options.getChannel('kanal_powitalni');
    const raffleSeconds = interaction.options.getInteger('czas_losowania');
    const maxOpen = interaction.options.getInteger('max_otwartych');
    const bannerUrl = interaction.options.getString('url_banera');
    const lockOnClaim = interaction.options.getBoolean('blokuj_po_przejeciu');
    const dmTranscripts = interaction.options.getBoolean('transkrypt_dm');

    if (tier1) {
      patch.buyTier1CategoryId = tier1.id;
      if (!current.defaultCategoryId) patch.defaultCategoryId = tier1.id;
    }
    if (tier2) patch.buyTier2CategoryId = tier2.id;
    if (tier3) patch.buyTier3CategoryId = tier3.id;
    if (tier4) patch.buyTier4CategoryId = tier4.id;
    if (tier5) patch.buyTier5CategoryId = tier5.id;
    if (otherCat) patch.otherCategoryId = otherCat.id;
    if (logChannel) patch.logChannelId = logChannel.id;
    if (supportLogChannel) patch.supportLogChannelId = supportLogChannel.id;
    if (legitCheckChannel) patch.legitCheckChannelId = legitCheckChannel.id;
    if (reviewsChannel) patch.reviewsChannelId = reviewsChannel.id;
    if (welcomeChannel) patch.welcomeChannelId = welcomeChannel.id;
    if (raffleSeconds !== null) patch.raffleSeconds = raffleSeconds;
    if (maxOpen !== null) patch.maxOpenTickets = maxOpen;
    if (bannerUrl !== null) {
      if (bannerUrl.trim().toLowerCase() === 'default') {
        patch.panelBannerUrl = null;
      } else if (!isSafeHttpUrl(bannerUrl)) {
        return interaction.reply({
          content: '❌ Nieprawidłowy URL banera (wymagany poprawny adres `https://`).',
          flags: MessageFlags.Ephemeral,
        });
      } else {
        patch.panelBannerUrl = sanitizeUserText(bannerUrl.trim(), 500);
      }
    }
    if (lockOnClaim !== null) patch.lockOnClaim = lockOnClaim ? 1 : 0;
    if (dmTranscripts !== null) patch.dmTranscripts = dmTranscripts ? 1 : 0;

    const updated = ctx.db.updateGuildConfig(interaction.guildId, patch);
    ctx.db.logAudit(interaction.guildId, null, interaction.user.id, 'CONFIG_UPDATED', patch);
    if (legitCheckChannel) {
      ctx.legitCounter?.syncGuild(interaction.guild, legitCheckChannel).catch(() => {});
    }
    if (reviewsChannel) {
      ctx.reviewsCounter?.syncGuild(interaction.guild, reviewsChannel).catch(() => {});
    }

    return interaction.reply({
      content: '✅ Zaktualizowano konfigurację serwera.',
      embeds: [buildConfigEmbed(updated, interaction.guild)],
      flags: MessageFlags.Ephemeral,
    });
  },
};

function buildConfigEmbed(cfg, guild) {
  const fmtRole = (id) => (id ? `<@&${id}>` : '`Brak`');
  const fmtChan = (id) => (id ? `<#${id}>` : '`Brak`');
  const fmtTier = (id, min, max) => {
    if (id) return `<#${id}>`;
    const auto = findCategoryByPriceRange(guild, min, max);
    return auto ? `<#${auto.id}> *(auto)*` : '`Brak`';
  };
  const fmtSupportCat = (id) => {
    if (id) return `<#${id}>`;
    const auto = findExistingChannelBySlug(guild, ChannelType.GuildCategory, 'pomoc');
    return auto ? `<#${auto.id}> *(auto)*` : '`Brak`';
  };

  const limitRoles = getGuildLimitRoles(guild, cfg);
  const limitRolesText =
    limitRoles.length > 0
      ? limitRoles
          .map(
            (r) =>
              `<@&${r.role.id}> (${r.limitGrosze === Infinity ? 'NO LIMIT' : `do ${formatPln(r.limitGrosze)} PLN`})`
          )
          .join(' • ')
      : '`Brak (uruchom /setup all)`';

  return new EmbedBuilder()
    .setColor(COLORS.BRAND_PURPLE)
    .setTitle('⚙️ Konfiguracja — Ticket Bot')
    .addFields(
      { name: 'Rola Realizatora', value: fmtRole(cfg.sellerRoleId), inline: true },
      { name: 'Rola Customera', value: fmtRole(cfg.customerRoleId), inline: true },
      { name: 'Rola Moderatora (Pomoc)', value: fmtRole(cfg.supportRoleId), inline: true },
      { name: 'Kanał Logów', value: fmtChan(cfg.logChannelId), inline: true },
      {
        name: 'Kanał Logów Pomocy',
        value: cfg.supportLogChannelId ? fmtChan(cfg.supportLogChannelId) : '`Jak Kanał Logów`',
        inline: true,
      },
      { name: 'Kanał Legit Check', value: fmtChan(cfg.legitCheckChannelId), inline: true },
      { name: 'Kanał Opinii (⭐)', value: fmtChan(cfg.reviewsChannelId), inline: true },
      { name: 'Kanał Powitalni (👋)', value: fmtChan(cfg.welcomeChannelId), inline: true },
      { name: '🔐 Zapisane role limitowe (dostęp wg kwoty & /newseller)', value: limitRolesText, inline: false },
      { name: 'Wymiana (0-20 PLN)', value: fmtTier(cfg.buyTier1CategoryId, 0, 20), inline: true },
      { name: 'Wymiana (20-50 PLN)', value: fmtTier(cfg.buyTier2CategoryId, 20, 50), inline: true },
      { name: 'Wymiana (50-100 PLN)', value: fmtTier(cfg.buyTier3CategoryId, 50, 100), inline: true },
      { name: 'Wymiana (100-200 PLN)', value: fmtTier(cfg.buyTier4CategoryId, 100, 200), inline: true },
      { name: 'Wymiana (200-500 PLN)', value: fmtTier(cfg.buyTier5CategoryId, 200, 500), inline: true },
      { name: 'Wymiana (500-1000 PLN)', value: fmtTier(cfg.buyTier6CategoryId, 500, 1000), inline: true },
      { name: 'Wymiana (1000+ PLN)', value: fmtTier(cfg.buyTier7CategoryId, 1000, Infinity), inline: true },
      { name: 'Pomoc', value: fmtSupportCat(cfg.otherCategoryId), inline: true },
      { name: 'Losowanie / Max otwartych', value: `\`${cfg.raffleSeconds}s\` / \`${cfg.maxOpenTickets}\``, inline: true },
      { name: 'Blokuj po przejęciu / DM', value: `${cfg.lockOnClaim ? '`Tak`' : '`Nie`'} / ${cfg.dmTranscripts ? '`Tak`' : '`Nie`'}`, inline: true }
    )
    .setTimestamp();
}
