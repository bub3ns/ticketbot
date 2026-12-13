'use strict';

const {
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
} = require('discord.js');
const { COLORS } = require('../../config/defaults');
const {
  getAllSavedLimitRoleIds,
  isAdmin,
  isSeller,
  resolveSellerLimitGrosze,
} = require('../security/permissions');
const { createEmojiResolver } = require('../services/emojiResolver');
const { formatPln, sanitizeInlineCode } = require('../security/sanitize');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('seller')
    .setDescription('Zarządzanie realizatorami, adresami LTC oraz statystykami')
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName('info')
        .setDescription('Wyświetla profil realizatora (adres LTC, limit, statystyki)')
        .addUserOption((opt) =>
          opt.setName('uzytkownik').setDescription('Realizator (domyślnie Ty)').setRequired(false)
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
        const roleIds = [guildConfig.sellerRoleId, ...getAllSavedLimitRoleIds(guildConfig)].filter(Boolean);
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

    if (sub === 'info') {
      const targetUser = interaction.options.getUser('uzytkownik') || interaction.user;
      const seller = ctx.db.getSeller(guild.id, targetUser.id);
      const member = await guild.members.fetch(targetUser.id).catch(() => null);
      const effectiveLimit = member ? resolveSellerLimitGrosze(member, guildConfig, ctx.db) : seller?.limitGrosze ?? null;
      const stats = ctx.db.getSellerStats(guild.id, targetUser.id);

      const limitText =
        typeof effectiveLimit === 'number' ? `${formatPln(effectiveLimit)} PLN` : 'NO LIMIT';

      const embed = new EmbedBuilder()
        .setColor(COLORS.BRAND_PURPLE)
        .setTitle('Profil Realizatora')
        .setDescription(
          [
            `> ${em.uiText('bot')} **Użytkownik:** <@${targetUser.id}>`,
            `> ${em.methodText('ltc', '⚡')} **Adres LTC:** ${seller ? `\`${sanitizeInlineCode(seller.ltcAddress, 90)}\`` : '`Nie zarejestrowano (/newseller)`'}`,
            `> ${em.uiText('shield')} **Aktywny limit:** \`${limitText}\``,
            `> ${em.uiText('success')} **Zakończone wymiany:** \`${stats.completedCount}\``,
            `> ${em.uiText('ticket')} **Zweryfikowane Legit Checki:** \`${stats.vouchesCount}\``,
            `> ${em.uiText('cart')} **Łączny obrót:** \`${formatPln(stats.completedVolumeGrosze)} PLN\``,
          ].join('\n')
        )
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
                return `> <@${s.userId}> — \`${lim}\`\n> ${em.methodText('ltc', '⚡')} \`${sanitizeInlineCode(s.ltcAddress, 90)}\``;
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
