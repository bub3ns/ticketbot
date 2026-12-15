'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { parentPort } = require('node:worker_threads');
const { buildSafeHtmlTranscript } = require('../services/transcript');

if (!parentPort) {
  throw new Error('taskWorker.js musi być uruchomiony jako Worker Thread.');
}

function handleTask(type, payload) {
  switch (type) {
    case 'health_ping': {
      return {
        pong: true,
        timestamp: Date.now(),
        echo: payload?.echo ?? null,
      };
    }

    case 'build_transcript': {
      const { ticket, messages, guildName } = payload || {};
      const html = buildSafeHtmlTranscript(ticket, Array.isArray(messages) ? messages : [], guildName);
      return { html };
    }

    case 'sha256_file': {
      const filePath = String(payload?.filePath || '');
      const buf = fs.readFileSync(filePath);
      const hash = crypto.createHash('sha256').update(buf).digest('hex');
      return { hash, bytes: buf.length };
    }

    case 'compute_order_metrics': {
      const orders = Array.isArray(payload?.orders) ? payload.orders : [];
      const byStatus = { OPEN: 0, RAFFLING: 0, CLAIMED: 0, COMPLETED: 0, CLOSED: 0 };
      const pairCounts = Object.create(null);
      let completedVolumeGrosze = 0;

      for (const o of orders) {
        if (o && Object.prototype.hasOwnProperty.call(byStatus, o.status)) {
          byStatus[o.status] += 1;
        }
        if (o?.completedAt && typeof o.amountGrosze === 'number') {
          completedVolumeGrosze += o.amountGrosze;
        }
        if (o?.fromMethod && o?.toMethod) {
          const pair = `${o.fromMethod}->${o.toMethod}`;
          pairCounts[pair] = (pairCounts[pair] || 0) + 1;
        }
      }

      const topPairs = Object.entries(pairCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([pair, count]) => ({ pair, count }));

      return {
        total: orders.length,
        byStatus,
        completedVolumeGrosze,
        topPairs,
      };
    }

    default:
      throw new Error(`Nieznany typ zadania workera: ${type}`);
  }
}

parentPort.on('message', (msg) => {
  const { id, type, payload } = msg || {};
  try {
    const result = handleTask(type, payload);
    parentPort.postMessage({ id, ok: true, result });
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
