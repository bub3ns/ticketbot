'use strict';

const { REST, Routes } = require('discord.js');
const { loadEnv } = require('./config/env');
const { Logger } = require('./security/logger');
const { commandsList } = require('./commands');

async function deployCommands(env, logger) {
  const rest = new REST({ version: '10' }).setToken(env.token);
  const body = commandsList.map((cmd) => cmd.data.toJSON());

  if (env.guildId) {
    logger.info(`Rejestruję ${body.length} komend slash dla serwera ${env.guildId}...`);
    await rest.put(Routes.applicationGuildCommands(env.clientId, env.guildId), { body });
    logger.info('Pomyślnie zarejestrowano komendy serwerowe.');
  } else {
    logger.info(`Rejestruję ${body.length} komend slash globalnie...`);
    await rest.put(Routes.applicationCommands(env.clientId), { body });
    logger.info('Pomyślnie zarejestrowano komendy globalne.');
  }
}

if (require.main === module) {
  const env = loadEnv();
  const logger = new Logger(env.logLevel, [env.token]);
  deployCommands(env, logger).catch((err) => {
    logger.error('Błąd podczas rejestracji komend slash:', err);
    process.exitCode = 1;
  });
}

module.exports = { deployCommands };
