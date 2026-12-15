'use strict';

const { PermissionFlagsBits } = require('discord.js');

// Wykrywanie limitu wyłącznie z NAZWY ROLI przypisanej przez administrację (np. "limit 20", "limit 50", "NO LIMIT").
// NIGDY nie odczytujemy limitu z nicku użytkownika (displayName/nickname), aby uniemożliwić jego fałszowanie!
const NO_LIMIT_ROLE_RE = /\b(?:no\s*limit|bez\s*limitu|unlimited)\b/i;
const ROLE_LIMIT_RE = /\blimit\s*[:=-]?\s*(\d{1,6})\b/i;

function isGuildOwner(member) {
  return Boolean(member && member.guild && member.id === member.guild.ownerId);
}

/**
 * Parsuje limit (w groszach) z nazwy pojedynczej roli Discord.
 * Zwraca:
 *  - Infinity dla roli "NO LIMIT" / "Bez limitu"
 *  - liczbę całkowitą w groszach (np. 5000 dla "limit 50")
 *  - null jeśli rola nie jest rolą limitową.
 */
function parseRoleLimitGrosze(roleName) {
  if (typeof roleName !== 'string' || roleName.length === 0) return null;
  if (NO_LIMIT_ROLE_RE.test(roleName)) {
    return Infinity;
  }
  const match = ROLE_LIMIT_RE.exec(roleName);
  if (!match) return null;
  const pln = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(pln) || pln <= 0) return null;
  return pln * 100;
}

/**
 * Zwraca posortowaną listę wszystkich ról limitowych na serwerze:
 * łączy zapisane w bazie ID ról z `/setup all` oraz ewentualne dodatkowe role o nazwach `limit <N>` / `NO LIMIT`.
 * Ignoruje @everyone oraz role zarządzane przez integracje/boty.
 */
function getGuildLimitRoles(guild, guildConfig = null) {
  if (!guild?.roles?.cache) return [];
  const byId = new Map();

  // 1. Zapisane ID ról z bazy (priorytet — działają nawet gdyby admin zmienił ich nazwę)
  const savedMappings = [
    { id: guildConfig?.limit20RoleId, limitGrosze: 2000 },
    { id: guildConfig?.limit50RoleId, limitGrosze: 5000 },
    { id: guildConfig?.limit100RoleId, limitGrosze: 10000 },
    { id: guildConfig?.limit200RoleId, limitGrosze: 20000 },
    { id: guildConfig?.nolimitRoleId, limitGrosze: Infinity },
  ];

  for (const m of savedMappings) {
    if (!m.id) continue;
    const role = guild.roles.cache.get(m.id);
    if (role && role.id !== guild.id && !role.managed) {
      byId.set(role.id, { role, limitGrosze: m.limitGrosze });
    }
  }

  // 2. Auto-wykrywanie pozostałych ról limitowych po nazwie
  for (const role of guild.roles.cache.values()) {
    if (role.id === guild.id || role.managed || byId.has(role.id)) continue;
    const limitGrosze = parseRoleLimitGrosze(role.name);
    if (limitGrosze !== null) {
      byId.set(role.id, { role, limitGrosze });
    }
  }

  const results = Array.from(byId.values());
  results.sort((a, b) => a.limitGrosze - b.limitGrosze);
  return results;
}

/**
 * Zwraca role limitowe uprawnione do widzenia i obsługi ticketa o danej kwocie (limit >= amountGrosze).
 */
function getEligibleLimitRoles(guild, amountGrosze, guildConfig = null) {
  const all = getGuildLimitRoles(guild, guildConfig);
  if (all.length === 0) return { all: [], eligible: [], ineligible: [] };

  const required = typeof amountGrosze === 'number' && amountGrosze > 0 ? amountGrosze : 0;
  const eligible = [];
  const ineligible = [];

  for (const item of all) {
    if (item.limitGrosze >= required) {
      eligible.push(item);
    } else {
      ineligible.push(item);
    }
  }

  return { all, eligible, ineligible };
}

/**
 * Dobiera ID roli limitowej odpowiadającej podanej kwocie PLN dla /newseller.
 * Jeśli przekazano `guild`, automatycznie wykrywa również role limitowe po nazwie (np. [ LIMIT 20/50/100/200/500/1000 ], [ NO LIMIT ]).
 * kwota === 0 -> NO LIMIT; w przeciwnym razie najmniejsza rola z limitem >= kwota (lub NO LIMIT).
 */
function pickLimitRoleIdForAmount(guildConfig, amountPln, guild = null) {
  if (guild) {
    const guildRoles = getGuildLimitRoles(guild, guildConfig);
    if (guildRoles.length > 0) {
      if (amountPln === 0) {
        const noLimit = guildRoles.find((r) => r.limitGrosze === Infinity);
        return noLimit ? noLimit.role.id : guildRoles[guildRoles.length - 1].role.id;
      }
      const targetGrosze = amountPln * 100;
      const match = guildRoles.find((r) => r.limitGrosze >= targetGrosze);
      return match ? match.role.id : guildRoles[guildRoles.length - 1].role.id;
    }
  }
  if (!guildConfig) return null;
  if (amountPln === 0 || amountPln > 200) return guildConfig.nolimitRoleId || null;
  if (amountPln <= 20) return guildConfig.limit20RoleId || guildConfig.limit50RoleId || guildConfig.nolimitRoleId || null;
  if (amountPln <= 50) return guildConfig.limit50RoleId || guildConfig.limit100RoleId || guildConfig.nolimitRoleId || null;
  if (amountPln <= 100) return guildConfig.limit100RoleId || guildConfig.limit200RoleId || guildConfig.nolimitRoleId || null;
  return guildConfig.limit200RoleId || guildConfig.nolimitRoleId || null;
}

function getAllSavedLimitRoleIds(guildConfig, guild = null) {
  const ids = new Set();
  if (guildConfig) {
    for (const id of [
      guildConfig.limit20RoleId,
      guildConfig.limit50RoleId,
      guildConfig.limit100RoleId,
      guildConfig.limit200RoleId,
      guildConfig.nolimitRoleId,
    ]) {
      if (id) ids.add(id);
    }
  }
  if (guild) {
    for (const item of getGuildLimitRoles(guild, guildConfig)) {
      ids.add(item.role.id);
    }
  }
  return Array.from(ids);
}

/**
 * Sprawdza uprawnienia administratora po stronie serwera.
 */
function isAdmin(member, guildConfig) {
  if (!member) return false;
  if (isGuildOwner(member)) return true;
  if (member.permissions?.has(PermissionFlagsBits.Administrator)) return true;
  if (guildConfig?.adminRoleId && member.roles?.cache?.has(guildConfig.adminRoleId)) {
    return true;
  }
  return false;
}

/**
 * Sprawdza uprawnienia Realizatora (Admin lub posiadanie roli Realizator).
 * Jeśli rola Realizatora jest zapisana w konfiguracji (sellerRoleId), jej posiadanie jest wymagane.
 */
function isSeller(member, guildConfig) {
  if (!member) return false;
  if (isAdmin(member, guildConfig)) return true;

  if (guildConfig?.sellerRoleId) {
    return Boolean(member.roles?.cache?.has(guildConfig.sellerRoleId));
  }

  // Fallback wyłącznie przed uruchomieniem /setup all: rola nazwana Realizator / Sprzedawca
  if (member.roles?.cache) {
    for (const role of member.roles.cache.values()) {
      if (role.id === member.guild?.id || role.managed) continue;
      if (/^@?(?:realizator|sprzedawc)/i.test(role.name)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Wyznacza maksymalny limit transakcji (w groszach) dla sprzedawcy:
 * 1. Administratorzy -> null (brak limitu)
 * 2. Jawnie ustawiony limit w bazie SQLite (/limit set @user <pln>) -> pierwszeństwo!
 * 3. Rola "NO LIMIT" -> null (brak limitu)
 * 4. Najwyższy limit z ról Discord użytkownika (np. "limit 50", "limit 200")
 * 5. Domyślny limit serwera (guildConfig.defaultSellerLimitGrosze) lub brak limitu (null).
 */
function resolveSellerLimitGrosze(member, guildConfig, db) {
  if (!member) return 0;
  if (isAdmin(member, guildConfig)) return null;

  const explicit = db.getSellerLimit(member.guild.id, member.id);
  if (explicit !== null) {
    return explicit;
  }

  let highestRoleLimitGrosze = null;
  if (member.roles?.cache) {
    for (const role of member.roles.cache.values()) {
      if (role.id === member.guild?.id || role.managed) continue;
      const parsed = parseRoleLimitGrosze(role.name);
      if (parsed === Infinity) {
        return null; // NO LIMIT
      }
      if (typeof parsed === 'number') {
        if (highestRoleLimitGrosze === null || parsed > highestRoleLimitGrosze) {
          highestRoleLimitGrosze = parsed;
        }
      }
    }
  }

  if (highestRoleLimitGrosze !== null) {
    return highestRoleLimitGrosze;
  }

  if (typeof guildConfig?.defaultSellerLimitGrosze === 'number' && guildConfig.defaultSellerLimitGrosze > 0) {
    return guildConfig.defaultSellerLimitGrosze;
  }

  return null;
}

/**
 * Czy użytkownik może odprzejmować / zakończyć ticket?
 * Wyłącznie aktualny właściciel przejęcia (claimer) lub Administrator.
 */
function canActAsClaimer(member, ticket, guildConfig) {
  if (!member || !ticket) return false;
  if (isAdmin(member, guildConfig)) return true;
  return Boolean(ticket.claimedBy && ticket.claimedBy === member.id && isSeller(member, guildConfig));
}

/**
 * Edycja ustawień ticketa po jego utworzeniu jest całkowicie wyłączona.
 */
function canEditTicket() {
  return false;
}

/**
 * Czy użytkownik może zamknąć ticket?
 * Wyłącznie Administrator lub Realizator (gdy ticket jest przejęty — tylko przejmujący Realizator lub Admin).
 * Osoba bez roli Realizator (w tym autor ticketa) NIE może zamknąć ticketa.
 */
function canCloseTicket(member, ticket, guildConfig) {
  if (!member || !ticket) return false;
  if (isAdmin(member, guildConfig)) return true;
  if (!isSeller(member, guildConfig)) return false;
  if (ticket.claimedBy) {
    return ticket.claimedBy === member.id;
  }
  return true;
}

/**
 * Sprawdza uprawnienia Moderatora (Admin lub posiadanie roli Moderatora / Pomocy).
 */
function isModerator(member, guildConfig) {
  if (!member) return false;
  if (isAdmin(member, guildConfig)) return true;

  if (guildConfig?.supportRoleId) {
    return Boolean(member.roles?.cache?.has(guildConfig.supportRoleId));
  }

  if (member.roles?.cache) {
    for (const role of member.roles.cache.values()) {
      if (role.id === member.guild?.id || role.managed) continue;
      if (/^@?(?:moderator|support|pomoc)/i.test(role.name)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Sprawdza uprawnienia obsługi ticketów pomocy ("Chciałbym otrzymać pomoc."):
 * Administracja + osobna rola Moderatora + Realizatorzy.
 */
function isSupportStaff(member, guildConfig) {
  if (!member) return false;
  return (
    isAdmin(member, guildConfig) ||
    isModerator(member, guildConfig) ||
    isSeller(member, guildConfig)
  );
}

/**
 * Czy użytkownik może odprzejmować ticket pomocy?
 * Wyłącznie aktualny obsługujący (claimer) lub Administrator.
 */
function canActAsSupportClaimer(member, ticket, guildConfig) {
  if (!member || !ticket) return false;
  if (isAdmin(member, guildConfig)) return true;
  return Boolean(ticket.claimedBy && ticket.claimedBy === member.id && isSupportStaff(member, guildConfig));
}

/**
 * Czy użytkownik może zamknąć ticket pomocy?
 * Administrator lub obsługa pomocy (Moderator / Realizator); gdy ticket jest przejęty — tylko przejmujący lub Admin.
 */
function canCloseSupportTicket(member, ticket, guildConfig) {
  if (!member || !ticket) return false;
  if (isAdmin(member, guildConfig)) return true;
  if (!isSupportStaff(member, guildConfig)) return false;
  if (ticket.claimedBy) {
    return ticket.claimedBy === member.id;
  }
  return true;
}

module.exports = {
  isGuildOwner,
  parseRoleLimitGrosze,
  getGuildLimitRoles,
  getEligibleLimitRoles,
  pickLimitRoleIdForAmount,
  getAllSavedLimitRoleIds,
  isAdmin,
  isSeller,
  isModerator,
  isSupportStaff,
  resolveSellerLimitGrosze,
  canActAsClaimer,
  canActAsSupportClaimer,
  canEditTicket,
  canCloseTicket,
  canCloseSupportTicket,
};
