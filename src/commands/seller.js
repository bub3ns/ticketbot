'use strict';

const {
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
} = require('discord.js');
const {
  COLORS,
  SELLER_PAYMENT_METHODS,
  SELLER_PAYMENT_METHOD_MAP,
} = require('../../config/defaults');
const {
  getAllSavedLimitRoleIds,
  isAdmin,
  isSeller,
  resolveSellerLimitGrosze,
} = require('../security/permissions');
const { createEmojiResolver } = require('../services/emojiResolver');
const {
  formatPln,
  sanitizeInlineCode,
  validateSellerPaymentValue,
} = require('../security/sanitize');

const WALLET_METHOD_CHOICES = SELLER_PAYMENT_METHODS.map((m) => ({
  name: m.label,
  value: m.id,
}));

module.exports = {
  data: new SlashCommandBuilder()
    .setName('seller')
    .setDescription('Zarządzanie realizatorami, portfelami krypto, danymi wpłat oraz statystykami')
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName('info')
        .setDescription('Wyświetla profil realizatora (portfele, dane płatności, limit, statystyki)')
        .addUserOption((opt) =>
          opt.setName('uzytkownik').setDescription('Realizator (domyślnie Ty)').setRequired(false)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('portfel-ustaw')
        .setDescription('Dodaje lub zmienia adres portfela krypto / dane do wpłaty realizatora')
        .addStringOption((opt) =>
          opt
            .setName('metoda')
            .setDescription('Wybierz kryptowalutę lub metodę płatności (BTC, LTC, ETH, SOL, BLIK, PayPal...)')
            .setRequired(true)
            .addChoices(...WALLET_METHOD_CHOICES)
        )
        .addStringOption((opt) =>
          opt
            .setName('dane')
            .setDescription('Adres portfela (np. bc1q..., ltc1..., 0x...) lub dane do wpłaty (np. nr BLIK, email)')
            .setMinLength(2)
            .setMaxLength(160)
            .setRequired(true)
        )
        .addUserOption((opt) =>
          opt
            .setName('uzytkownik')
            .setDescription('Inny realizator (opcjonalnie, tylko Administrator)')
            .setRequired(false)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('portfel-usun')
        .setDescription('Usuwa zapisany portfel krypto / dane płatności dla wybranej metody')
        .addStringOption((opt) =>
          opt
            .setName('metoda')
            .setDescription('Metoda do usunięcia')
            .setRequired(true)
            .addChoices(...WALLET_METHOD_CHOICES)
        )
        .addUserOption((opt) =>
          opt
            .setName('uzytkownik')
            .setDescription('Inny realizator (opcjonalnie, tylko Administrator)')
            .setRequired(false)
        )
    )
    .addSubcommand((sub) =>
      sub.setName('list').setDescription('Lista wszystkich zarejestrowanych realizatorów')
    )
    .addSubcommand((sub) =>
      sub
        .setName('stats')
        .setDescription('Statystyki wymian serwera i ranking realizatorów')
        .addUserOption((opt) =>
          opt.setName('uzytkownik').setDescription('Statystyki konkretnego realizatora').setRequired(false)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('remove')
        .setDescription('Usuwa realizatora z bazy i zabiera mu role realizatora/limitowe (Admin)')
        .addUserOption((opt) =>
          opt.setName('uzytkownik').setDescription('Realizator do usunięcia').setRequired(true)
        )
    ),

  async execute(interaction, ctx) {
    const guild = interaction.guild;
    const guildConfig = ctx.db.getOrCreateGuildConfig(guild.id);
    const sub = interaction.options.getSubcommand();
    const em = createEmojiResolver(guild);

    if (sub === 'remove') {
      if (!isAdmin(interaction.member, guildConfig)) {
        return interaction.reply({
          content: '❌ Tylko Administrator może usuwać realizatorów.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const target = interaction.options.getUser('uzytkownik', true);
      const removedDb = ctx.db.removeSeller(guild.id, target.id);

      const member = await guild.members.fetch(target.id).catch(() => null);
      const removedRoles = [];
      if (member) {
        const botMember = guild.members.me || (await guild.members.fetchMe().catch(() => null));
        const roleIds = [guildConfig.sellerRoleId, ...getAllSavedLimitRoleIds(guildConfig, guild)].filter(Boolean);
        for (const roleId of roleIds) {
          if (!member.roles.cache.has(roleId)) continue;
          const role = guild.roles.cache.get(roleId);
          if (role && botMember && role.position < botMember.roles.highest.position) {
            await member.roles.remove(roleId, `/seller remove przez ${interaction.user.tag}`).catch(() => {});
            removedRoles.push(`<@&${roleId}>`);
          }
        }
      }

      ctx.db.logAudit(guild.id, null, interaction.user.id, 'SELLER_REMOVED', {
        targetId: target.id,
        removedDb,
        removedRolesCount: removedRoles.length,
      });

      return interaction.reply({
        content:
          removedDb || removedRoles.length > 0
            ? `${em.uiText('success')} Usunięto <@${target.id}> z listy realizatorów.${
                removedRoles.length > 0 ? `\nOdebrane role: ${removedRoles.join(' ')}` : ''
              }`
            : `ℹ️ <@${target.id}> nie był zarejestrowanym realizatorem.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (!isSeller(interaction.member, guildConfig)) {
      return interaction.reply({
        content: '❌ Tylko Realizatorzy i Administratorzy mają dostęp do tej komendy.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'portfel-ustaw') {
      const methodId = interaction.options.getString('metoda', true);
      const rawValue = interaction.options.getString('dane', true);
      const targetUser = interaction.options.getUser('uzytkownik') || interaction.user;

      if (targetUser.id !== interaction.user.id && !isAdmin(interaction.member, guildConfig)) {
        return interaction.reply({
          content: '❌ Tylko Administrator może ustawiać portfele innego realizatora.',
          flags: MessageFlags.Ephemeral,
        });
      }

      if (targetUser.bot) {
        return interaction.reply({
          content: '❌ Nie można przypisać portfela do bota.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const methodMeta = SELLER_PAYMENT_METHOD_MAP.get(methodId);
      if (!methodMeta) {
        return interaction.reply({
          content: '❌ Wybrana metoda płatności nie jest obsługiwana.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const validation = validateSellerPaymentValue(methodId, rawValue);
      if (!validation.ok) {
        return interaction.reply({
          content: `❌ ${validation.error}`,
          flags: MessageFlags.Ephemeral,
        });
      }

      ctx.db.setSellerWallet(guild.id, targetUser.id, methodId, validation.value, interaction.user.id);
      ctx.db.logAudit(guild.id, null, interaction.user.id, 'SELLER_WALLET_UPDATED', {
        targetId: targetUser.id,
        methodId,
      });

      const embed = new EmbedBuilder()
        .setColor(COLORS.SNOW_BLUE)
        .setTitle('Zapisano dane realizatora')
        .setDescription(
          [
            `> ${em.uiText('exchanger')} **Realizator:** <@${targetUser.id}>`,
            `> ${em.methodText(methodId, '💳')} **${methodMeta.kind === 'wallet' ? 'Portfel' : 'Dane'} (${methodMeta.label}):** \`${sanitizeInlineCode(validation.value, 140)}\``,
            `> ${em.uiText('success')} Dane będą automatycznie wyświetlane klientom po przejęciu ticketa z tą metodą.`,
          ].join('\n')
        )
        .setTimestamp();

      return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    }

    if (sub === 'portfel-usun') {
      const methodId = interaction.options.getString('metoda', true);
      const targetUser = interaction.options.getUser('uzytkownik') || interaction.user;

      if (targetUser.id !== interaction.user.id && !isAdmin(interaction.member, guildConfig)) {
        return interaction.reply({
          content: '❌ Tylko Administrator może usuwać portfele innego realizatora.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const methodMeta = SELLER_PAYMENT_METHOD_MAP.get(methodId);
      const removed = ctx.db.deleteSellerWallet(guild.id, targetUser.id, methodId);

      if (removed) {
        ctx.db.logAudit(guild.id, null, interaction.user.id, 'SELLER_WALLET_REMOVED', {
          targetId: targetUser.id,
          methodId,
        });
      }

      return interaction.reply({
        content: removed
          ? `${em.uiText('success')} Usunięto zapisane dane **${methodMeta?.label || methodId.toUpperCase()}** dla <@${targetUser.id}>.`
          : `ℹ️ <@${targetUser.id}> nie miał zapisanych danych dla **${methodMeta?.label || methodId.toUpperCase()}**.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'info') {
      const targetUser = interaction.options.getUser('uzytkownik') || interaction.user;
      const seller = ctx.db.getSeller(guild.id, targetUser.id);
      const wallets = ctx.db.getSellerWallets(guild.id, targetUser.id);
      const member = await guild.members.fetch(targetUser.id).catch(() => null);
      const effectiveLimit = member ? resolveSellerLimitGrosze(member, guildConfig, ctx.db) : seller?.limitGrosze ?? null;
      const stats = ctx.db.getSellerStats(guild.id, targetUser.id);

      const limitText =
        typeof effectiveLimit === 'number' ? `${formatPln(effectiveLimit)} PLN` : 'NO LIMIT';

      const walletLines = SELLER_PAYMENT_METHODS.filter((m) => Boolean(wallets[m.id])).map(
        (m) => `> ${em.methodText(m.id, '💳')} **${m.shortLabel}:** \`${sanitizeInlineCode(wallets[m.id], 120)}\``
      );

      const descLines = [
        `> ${em.uiText('bot')} **Użytkownik:** <@${targetUser.id}>`,
        `> ${em.uiText('shield')} **Aktywny limit:** \`${limitText}\``,
        `> ${em.uiText('success')} **Zakończone wymiany:** \`${stats.completedCount}\``,
        `> ${em.uiText('ticket')} **Zweryfikowane Legit Checki:** \`${stats.vouchesCount}\``,
        `> ${em.uiText('cart')} **Łączny obrót:** \`${formatPln(stats.completedVolumeGrosze)} PLN\``,
        '',
        `**${em.uiText('exchanger')} Zapisane portfele i dane płatności:**`,
        ...(walletLines.length > 0
          ? walletLines
          : ['> *Brak zapisanych danych. Użyj `/seller portfel-ustaw`, aby dodać portfele krypto lub dane wpłat.*']),
      ];

      const embed = new EmbedBuilder()
        .setColor(COLORS.BRAND_PURPLE)
        .setTitle('Profil Realizatora')
        .setDescription(descLines.join('\n'))
        .setTimestamp();

      return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    }

    if (sub === 'list') {
      const sellers = ctx.db.listSellers(guild.id);
      const desc =
        sellers.length > 0
          ? sellers
              .map((s) => {
                const lim = typeof s.limitGrosze === 'number' ? `LIMIT ${formatPln(s.limitGrosze)} PLN` : 'NO LIMIT';
                const wallets = ctx.db.getSellerWallets(guild.id, s.userId);
                const savedTags = SELLER_PAYMENT_METHODS.filter((m) => Boolean(wallets[m.id])).map((m) => m.shortLabel);
                const ltcLine = wallets.ltc
                  ? `\n> ${em.methodText('ltc', '⚡')} \`${sanitizeInlineCode(wallets.ltc, 90)}\``
                  : '';
                const tagsLine =
                  savedTags.length > 0 ? `\n> ${em.uiText('info')} Zapisane metody: \`${savedTags.join(', ')}\`` : '';
                return `> <@${s.userId}> — \`${lim}\`${ltcLine}${tagsLine}`;
              })
              .join('\n\n')
          : 'Brak zarejestrowanych realizatorów. Użyj `/newseller`, aby dodać pierwszego.';

      const embed = new EmbedBuilder()
        .setColor(COLORS.BRAND_PURPLE)
        .setTitle(`Lista Realizatorów (${sellers.length})`)
        .setDescription(desc)
        .setTimestamp();

      return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    }

    if (sub === 'stats') {
      const target = interaction.options.getUser('uzytkownik');
      if (target) {
        const s = ctx.db.getSellerStats(guild.id, target.id);
        const embed = new EmbedBuilder()
          .setColor(COLORS.BRAND_PURPLE)
          .setTitle('Statystyki Realizatora')
          .setDescription(
            [
              `> ${em.uiText('bot')} **Realizator:** <@${target.id}>`,
              `> ${em.uiText('success')} **Zakończone wymiany:** \`${s.completedCount}\``,
              `> ${em.uiText('ticket')} **Zweryfikowane Legit Checki:** \`${s.vouchesCount}\``,
              `> ${em.uiText('cart')} **Łączny obrót:** \`${formatPln(s.completedVolumeGrosze)} PLN\``,
            ].join('\n')
          )
          .setTimestamp();

        return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
      }

      const guildStats = ctx.db.getGuildStats(guild.id);
      const top = ctx.db.getTopSellers(guild.id);
      const topLines =
        top.length > 0
          ? top
              .map(
                (r, i) =>
                  `**${i + 1}.** <@${r.sellerId}> — \`${r.completedCount}\` wymian (\`${formatPln(r.volumeGrosze)} PLN\`)`
              )
              .join('\n')
          : 'Brak zakończonych wymian.';

      const embed = new EmbedBuilder()
        .setColor(COLORS.BRAND_PURPLE)
        .setTitle('Statystyki Serwera')
        .addFields(
          { name: 'Wszystkie tickety', value: `\`${guildStats.totalTickets}\``, inline: true },
          { name: 'Aktywne teraz', value: `\`${guildStats.activeTickets}\``, inline: true },
          { name: 'Zakończone', value: `\`${guildStats.completedTickets}\``, inline: true },
          { name: 'Legit Checki (+rep)', value: `\`${guildStats.vouchesCount}\``, inline: true },
          {
            name: 'Łączny obrót',
            value: `\`${formatPln(guildStats.completedVolumeGrosze)} PLN\``,
            inline: true,
          },
          { name: 'Top Realizatorzy', value: topLines, inline: false }
        )
        .setTimestamp();

      return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    }

    return undefined;
  },
};
