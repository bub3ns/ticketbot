'use strict';

const path = require('node:path');
require('dotenv').config();

const SNOWFLAKE_RE = /^\d{17,20}$/;

function loadEnv() {
  const token = (process.env.DISCORD_TOKEN || '').trim();
  const clientId = (process.env.CLIENT_ID || '').trim();
  const guildId = (process.env.GUILD_ID || '').trim();
  const dbPathRaw = (process.env.DB_PATH || './data/tickets.db').trim();
  const logLevel = (process.env.LOG_LEVEL || 'info').trim().toLowerCase();

  if (!token || token === 'your_discord_bot_token_here') {
    throw new Error('Brak poprawnego DISCORD_TOKEN w pliku .env.');
  }

  // Podstawowa walidacja struktury tokenu Discord (3 segmenty oddzielone kropką)
  const tokenParts = token.split('.');
  if (tokenParts.length !== 3 || tokenParts.some((p) => p.length < 4)) {
    throw new Error('Nieprawidłowy format DISCORD_TOKEN w pliku .env.');
  }

  if (!SNOWFLAKE_RE.test(clientId)) {
    throw new Error('Brak lub nieprawidłowy CLIENT_ID w pliku .env (wymagany Discord Snowflake).');
  }

  if (guildId && !SNOWFLAKE_RE.test(guildId)) {
    throw new Error('Nieprawidłowy GUILD_ID w pliku .env (wymagany Discord Snowflake lub puste pole).');
  }

  const allowedLevels = new Set(['debug', 'info', 'warn', 'error']);
  const safeLogLevel = allowedLevels.has(logLevel) ? logLevel : 'info';

  // Ochrona przed path traversal: baza danych zawsze znormalizowana ścieżką bezwzględną
  const projectRoot = path.resolve(__dirname, '..', '..');
  const resolvedDbPath = path.resolve(projectRoot, dbPathRaw);
  const relativeDbPath = path.relative(projectRoot, resolvedDbPath);
  if (relativeDbPath.startsWith('..') || path.isAbsolute(relativeDbPath)) {
    throw new Error('DB_PATH musi wskazywać lokalizację wewnątrz katalogu projektu.');
  }

  return Object.freeze({
    token,
    clientId,
    guildId: guildId || null,
    dbPath: resolvedDbPath,
    logLevel: safeLogLevel,
    projectRoot,
  });
}

module.exports = { loadEnv, SNOWFLAKE_RE };
