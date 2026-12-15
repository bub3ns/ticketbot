'use strict';

const {
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} = require('discord.js');
const { COLORS } = require('../../config/defaults');
const {
  getAllSavedLimitRoleIds,
  isAdmin,
  pickLimitRoleIdForAmount,
} = require('../security/permissions');
const { createEmojiResolver } = require('../services/emojiResolver');
const { formatAmount2, isValidLitecoinAddress, sanitizeInlineCode } = require('../security/sanitize');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('newseller')
    .setDescription('Dodaje lub aktualizuje realizatora (adres LTC, limit PLN i automatyczne role)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setDMPermission(false)
    .addUserOption((opt) =>
      opt.setName('uzytkownik').setDescription('Użytkownik, który zostanie realizatorem').setRequired(true)
    )
    .addStringOption((opt) =>
      opt
        .setName('adres_litecoin')
        .setDescription('Adres portfela Litecoin (ltc1..., L..., M...)')
        .setMinLength(26)
        .setMaxLength(90)
        .setRequired(true)
    )
    .addIntegerOption((opt) =>
      opt
        .setName('kwota')
        .setDescription('Limit realizatora w PLN (np. 20, 50, 100, 200 lub 0 = NO LIMIT)')
        .setMinValue(0)
        .setMaxValue(100000)
        .setRequired(true)
    ),

  async execute(interaction, ctx) {
    const guild = interaction.guild;
    const guildConfig = ctx.db.getOrCreateGuildConfig(guild.id);
    if (!isAdmin(interaction.member, guildConfig)) {
      return interaction.reply({
        content: '❌ Tylko Administrator może używać `/newseller`.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const targetUser = interaction.options.getUser('uzytkownik', true);
    const rawLtc = interaction.options.getString('adres_litecoin', true).trim();
    const amountPln = interaction.options.getInteger('kwota', true);

    if (targetUser.bot) {
      return interaction.reply({
        content: '❌ Nie można nadać uprawnień realizatora botowi.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (!isValidLitecoinAddress(rawLtc)) {
      return interaction.reply({
        content:
          '❌ Nieprawidłowy adres Litecoin. Podaj poprawny adres mainnet (zaczynający się od `ltc1...`, `L...`, `M...` lub `3...`).',
        flags: MessageFlags.Ephemeral,
      });
    }

    const targetMember = await guild.members.fetch(targetUser.id).catch(() => null);
    if (!targetMember) {
      return interaction.reply({
        content: '❌ Wybrany użytkownik nie znajduje się na tym serwerze.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const botMember = guild.members.me || (await guild.members.fetchMe().catch(() => null));
    if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles)) {
      return interaction.reply({
        content: '❌ Bot nie ma uprawnienia **Zarządzanie rolami (Manage Roles)**, aby nadać role realizatorowi.',
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const limitGrosze = amountPln === 0 ? null : amountPln * 100;
    const saved = ctx.db.upsertSeller(guild.id, targetUser.id, {
      ltcAddress: rawLtc,
      limitGrosze,
      addedBy: interaction.user.id,
    });

    // Dobierz zapisane ID ról z /setup all
    const rolesToAdd = [];
    if (guildConfig.sellerRoleId && guild.roles.cache.has(guildConfig.sellerRoleId)) {
      rolesToAdd.push(guildConfig.sellerRoleId);
    }

    const targetLimitRoleId = pickLimitRoleIdForAmount(guildConfig, amountPln, guild);
    if (targetLimitRoleId && guild.roles.cache.has(targetLimitRoleId)) {
      rolesToAdd.push(targetLimitRoleId);
    }

    // Usuń ewentualne stare, inne role limitowe (np. przy zmianie z limit 20 na limit 100)
    const allSavedLimitIds = getAllSavedLimitRoleIds(guildConfig, guild);
    const rolesToRemove = allSavedLimitIds.filter(
      (id) => id !== targetLimitRoleId && targetMember.roles.cache.has(id)
    );

    const assignedRoleMentions = [];
    const roleWarnings = [];

    for (const roleId of rolesToRemove) {
      const role = guild.roles.cache.get(roleId);
      if (role && role.position < botMember.roles.highest.position) {
        await targetMember.roles.remove(roleId, `/newseller aktualizacja limitu przez ${interaction.user.tag}`).catch(() => {});
      }
    }

    for (const roleId of rolesToAdd) {
      const role = guild.roles.cache.get(roleId);
      if (!role) continue;
      if (role.position >= botMember.roles.highest.position) {
        roleWarnings.push(`Rola <@&${role.id}> jest wyżej niż rola bota — przesuń rolę \`Ticket Bot\` na samą górę!`);
        continue;
      }
      try {
        await targetMember.roles.add(roleId, `/newseller przez ${interaction.user.tag}`);
        assignedRoleMentions.push(`<@&${roleId}>`);
      } catch (err) {
        roleWarnings.push(`Nie udało się nadać <@&${roleId}> (${err.message})`);
      }
    }

    if (rolesToAdd.length === 0) {
      roleWarnings.push('Nie znaleziono zapisanych ID ról — uruchom raz `/setup all`, aby bot zapisał ID ról.');
    }

    ctx.db.logAudit(guild.id, null, interaction.user.id, 'SELLER_REGISTERED', {
      targetId: targetUser.id,
      limitGrosze,
      assignedRoles: rolesToAdd,
    });

    const em = createEmojiResolver(guild);
    const limitLabel = amountPln === 0 ? 'NO LIMIT' : `${formatAmount2(amountPln)} PLN`;

    const lines = [
      `> ${em.uiText('bot')} **Realizator:** <@${targetUser.id}>`,
      `> ${em.methodText('ltc', '⚡')} **Adres LTC:** \`${sanitizeInlineCode(saved.ltcAddress, 90)}\``,
      `> ${em.uiText('shield')} **Limit:** \`${limitLabel}\``,
      `> ${em.uiText('success')} **Nadane role:** ${assignedRoleMentions.length > 0 ? assignedRoleMentions.join(' ') : '`Brak`'}`,
    ];

    if (roleWarnings.length > 0) {
      lines.push('', `⚠️ **Uwagi:**\n• ${roleWarnings.join('\n• ')}`);
    }

    const embed = new EmbedBuilder()
      .setColor(roleWarnings.length > 0 ? COLORS.WARN_YELLOW : COLORS.SUCCESS_GREEN)
      .setTitle('Zapisano Realizatora')
      .setDescription(lines.join('\n'))
      .setTimestamp();

    return interaction.editReply({ embeds: [embed] });
  },
};
