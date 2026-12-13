'use strict';

const LEVELS = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
});

// Wzorzec dopasowujący tokeny Discord, aby nigdy nie wyciekły do logów
const DISCORD_TOKEN_RE = /[A-Za-z0-9_-]{20,32}\.[A-Za-z0-9_-]{4,10}\.[A-Za-z0-9_-]{20,64}/g;

class Logger {
  constructor(level = 'info', secrets = []) {
    this.minLevel = LEVELS[level] ?? LEVELS.info;
    this.secrets = secrets.filter((s) => typeof s === 'string' && s.length > 0);
  }

  redact(input) {
    let text;
    if (input instanceof Error) {
      text = input.stack || input.message || String(input);
    } else if (typeof input === 'string') {
      text = input;
    } else {
      try {
        text = JSON.stringify(input);
      } catch {
        text = String(input);
      }
    }

    for (const secret of this.secrets) {
      if (text.includes(secret)) {
        text = text.split(secret).join('[REDACTED]');
      }
    }
    return text.replace(DISCORD_TOKEN_RE, '[REDACTED_TOKEN]');
  }

  log(level, message, meta) {
    const score = LEVELS[level] ?? LEVELS.info;
    if (score < this.minLevel) return;

    const timestamp = new Date().toISOString();
    const cleanMessage = this.redact(message);
    const metaStr = meta !== undefined ? ` ${this.redact(meta)}` : '';
    const line = `[${timestamp}] [${level.toUpperCase()}] ${cleanMessage}${metaStr}`;

    if (level === 'error') {
      console.error(line);
    } else if (level === 'warn') {
      console.warn(line);
    } else {
      console.log(line);
    }
  }

  debug(msg, meta) { this.log('debug', msg, meta); }
  info(msg, meta) { this.log('info', msg, meta); }
  warn(msg, meta) { this.log('warn', msg, meta); }
  error(msg, meta) { this.log('error', msg, meta); }
}

module.exports = { Logger };
