'use strict';

const { AttachmentBuilder } = require('discord.js');
const { LIMITS, CATEGORY_MAP, METHOD_MAP } = require('../../config/defaults');
const { escapeHtml, formatPln, isSafeHttpUrl } = require('../security/sanitize');

/**
 * Pobiera historię wiadomości z kanału (z limitem MAX_TRANSCRIPT_MESSAGES)
 * i generuje bezpieczny transkrypt HTML z pełnym escapowaniem XSS oraz nagłówkiem CSP.
 */
async function fetchChannelMessages(channel, limit = LIMITS.MAX_TRANSCRIPT_MESSAGES) {
  const collected = [];
  let lastId;

  while (collected.length < limit) {
    const batchSize = Math.min(100, limit - collected.length);
    const batch = await channel.messages.fetch({
      limit: batchSize,
      ...(lastId ? { before: lastId } : {}),
    });

    if (batch.size === 0) break;

    for (const msg of batch.values()) {
      collected.push(msg);
    }

    lastId = batch.last().id;
    if (batch.size < batchSize) break;
  }

  return collected.reverse();
}

function buildSafeHtmlTranscript(ticket, messages, guildName) {
  const category = CATEGORY_MAP.get(ticket.categoryType);
  const fromMethod = ticket.fromMethod ? METHOD_MAP.get(ticket.fromMethod) : null;
  const toMethod = ticket.toMethod ? METHOD_MAP.get(ticket.toMethod) : null;

  const messageRows = messages
    .map((msg) => {
      const authorTag = escapeHtml(msg.author?.tag || msg.author?.username || 'Nieznany');
      const authorId = escapeHtml(msg.author?.id || '0');
      const isBot = msg.author?.bot ? '<span class="badge">APP</span>' : '';
      const time = escapeHtml(new Date(msg.createdTimestamp).toISOString().replace('T', ' ').slice(0, 19) + ' UTC');
      const content = escapeHtml(msg.content || '').replace(/\n/g, '<br>');

      const attachmentsList = Array.isArray(msg.attachments)
        ? msg.attachments
        : Array.from(msg.attachments?.values() || []);
      const attachmentsHtml = attachmentsList
        .filter((att) => isSafeHttpUrl(att.url))
        .map((att) => {
          const safeUrl = escapeHtml(att.url);
          const safeName = escapeHtml(att.name || 'zalacznik');
          return `<div class="att">📎 <a href="${safeUrl}" target="_blank" rel="noopener noreferrer">${safeName}</a></div>`;
        })
        .join('');

      const embedsHtml = (msg.embeds || [])
        .map((emb) => {
          const title = emb.title ? `<div class="emb-title">${escapeHtml(emb.title)}</div>` : '';
          const desc = emb.description
            ? `<div class="emb-desc">${escapeHtml(emb.description).replace(/\n/g, '<br>')}</div>`
            : '';
          return `<div class="embed">${title}${desc}</div>`;
        })
        .join('');

      return `
      <div class="msg">
        <div class="msg-head">
          <span class="author">${authorTag}</span>
          ${isBot}
          <span class="uid">(${authorId})</span>
          <span class="time">${time}</span>
        </div>
        ${content ? `<div class="content">${content}</div>` : ''}
        ${embedsHtml}
        ${attachmentsHtml}
      </div>`;
    })
    .join('\n');

  const isSupport = ticket.categoryType === 'support';
  const metaLines = [
    `<li><strong>Serwer Discord:</strong> ${escapeHtml(guildName || ticket.guildId)}</li>`,
    `<li><strong>${isSupport ? 'Ticket pomocy #' : 'Ticket #'}:</strong> ${escapeHtml(ticket.ticketNumber)} (${escapeHtml(category?.label || ticket.categoryType)})</li>`,
    `<li><strong>${isSupport ? 'Zgłaszający (ID)' : 'Twórca (ID)'}:</strong> ${escapeHtml(ticket.creatorId)}</li>`,
    ticket.claimedBy
      ? `<li><strong>${isSupport ? 'Obsługujący (ID)' : 'Sprzedawca (ID)'}:</strong> ${escapeHtml(ticket.claimedBy)}</li>`
      : '',
    isSupport && ticket.subject
      ? `<li><strong>Temat:</strong> ${escapeHtml(ticket.subject)}</li>`
      : '',
    fromMethod && toMethod
      ? `<li><strong>Wymiana:</strong> ${escapeHtml(fromMethod.label)} → ${escapeHtml(toMethod.label)}</li>`
      : '',
    ticket.amountOriginalCents
      ? `<li><strong>Kwota:</strong> ${escapeHtml(formatPln(ticket.amountOriginalCents))} ${escapeHtml(ticket.currencyCode || 'PLN')}</li>`
      : '',
    ticket.amountGrosze && ticket.currencyCode && ticket.currencyCode !== 'PLN'
      ? `<li><strong>Równowartość PLN:</strong> ~${escapeHtml(formatPln(ticket.amountGrosze))} PLN</li>`
      : '',
    ticket.closeReason ? `<li><strong>Powód zamknięcia:</strong> ${escapeHtml(ticket.closeReason)}</li>` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return `<!DOCTYPE html>
<html lang="pl">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src https://cdn.discordapp.com https://media.discordapp.net;">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Ticket Bot — Transkrypt Ticket #${escapeHtml(ticket.ticketNumber)}</title>
  <style>
    body { background: #14121a; color: #dbdee1; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; margin: 0; padding: 24px; line-height: 1.5; }
    .container { max-width: 960px; margin: 0 auto; background: #1f1c29; border-radius: 12px; padding: 24px; border: 1px solid #3c2f59; }
    h1 { margin-top: 0; color: #ffffff; font-size: 22px; }
    .meta { list-style: none; padding: 12px 16px; background: #14121a; border-radius: 8px; margin-bottom: 20px; font-size: 14px; border: 1px solid #2d2442; }
    .meta li { margin: 4px 0; }
    .msg { padding: 10px 12px; border-bottom: 1px solid #2d2640; }
    .msg:last-child { border-bottom: none; }
    .msg-head { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
    .author { font-weight: 600; color: #f2f3f5; }
    .badge { background: #9b59ff; color: #fff; font-size: 10px; font-weight: 700; padding: 1px 5px; border-radius: 4px; }
    .uid, .time { color: #949ba4; font-size: 12px; }
    .content { margin-top: 4px; word-break: break-word; }
    .embed { margin-top: 6px; background: #14121a; border-left: 4px solid #9b59ff; padding: 8px 12px; border-radius: 4px; font-size: 14px; }
    .emb-title { font-weight: 700; color: #fff; margin-bottom: 4px; }
    .att { margin-top: 6px; font-size: 13px; }
    .att a { color: #c084fc; text-decoration: none; }
  </style>
</head>
<body>
  <div class="container">
    <h1>Ticket Bot — Transkrypt #${escapeHtml(ticket.ticketNumber)}</h1>
    <ul class="meta">${metaLines}</ul>
    <div class="messages">${messageRows || '<p>Brak wiadomości.</p>'}</div>
  </div>
</body>
</html>`;
}

function serializeMessagesForWorker(messages) {
  return messages.map((msg) => ({
    author: {
      tag: msg.author?.tag || null,
      username: msg.author?.username || 'Nieznany',
      id: msg.author?.id || '0',
      bot: Boolean(msg.author?.bot),
    },
    createdTimestamp: msg.createdTimestamp || Date.now(),
    content: msg.content || '',
    attachments: Array.from(msg.attachments?.values() || []).map((att) => ({
      url: att.url,
      name: att.name || 'zalacznik',
    })),
    embeds: (msg.embeds || []).map((emb) => ({
      title: emb.title || null,
      description: emb.description || null,
    })),
  }));
}

async function generateTranscriptAttachment(channel, ticket, { workerPool = null } = {}) {
  const messages = await fetchChannelMessages(channel);
  let html;
  if (workerPool && typeof workerPool.run === 'function') {
    try {
      const res = await workerPool.run('build_transcript', {
        ticket,
        messages: serializeMessagesForWorker(messages),
        guildName: channel.guild?.name || null,
      });
      html = res?.html;
    } catch {
      html = null;
    }
  }
  if (!html) {
    html = buildSafeHtmlTranscript(ticket, messages, channel.guild?.name);
  }
  const buffer = Buffer.from(html, 'utf8');
  const prefix = ticket.categoryType === 'support' ? 'transcript-pomoc' : 'transcript-ticket';
  return new AttachmentBuilder(buffer, {
    name: `${prefix}-${ticket.ticketNumber}.html`,
  });
}

module.exports = {
  buildSafeHtmlTranscript,
  serializeMessagesForWorker,
  generateTranscriptAttachment,
};
