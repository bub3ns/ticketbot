'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags } = require('discord.js');
const {
  buildSafeChannelName,
  escapeHtml,
  formatPln,
  isSafeHttpUrl,
  parseCurrencyAmount,
  parsePlnAmount,
  safeAllowedMentions,
  sanitizeUserText,
} = require('../src/security/sanitize');
const { RateLimiter, KeyedLock } = require('../src/security/rateLimit');
const { Logger } = require('../src/security/logger');
const {
  calculateExchange,
  calculateReverseExchange,
  getFeeListForSource,
} = require('../src/services/calculator');
const { buildSafeHtmlTranscript } = require('../src/services/transcript');
const {
  buildCalculatorModal,
  buildCalculatorPanelPayload,
  buildCalculatorResultPayload,
  buildCategoryModal,
  buildFeesDetailPayload,
  buildFeesPanelPayload,
  buildTicketPanelPayload,
  buildTicketSummaryComponents,
} = require('../src/services/ui');
const { getEligibleLimitRoles, parseRoleLimitGrosze } = require('../src/security/permissions');
const { TicketService } = require('../src/services/ticketService');

test('parseCurrencyAmount & parsePlnAmount reject injection, NaN, scientific notation, negatives, and out-of-range values', () => {
  assert.equal(parseCurrencyAmount('100').cents, 10000);
  assert.equal(parseCurrencyAmount('21,50').cents, 2150);
  assert.equal(parseCurrencyAmount('$25.5').cents, 2550);
  assert.equal(parseCurrencyAmount('50 EUR').cents, 5000);
  assert.equal(parsePlnAmount('20').grosze, 2000);

  for (const bad of ['', '-50', '0', '1e999', 'NaN', 'Infinity', '20; DROP TABLE tickets', '10.123']) {
    assert.equal(parseCurrencyAmount(bad).ok, false, `Expected "${bad}" to be rejected`);
  }
  const { LIMITS } = require('../config/defaults');
  assert.equal(parsePlnAmount((LIMITS.MIN_AMOUNT_PLN - 0.01).toFixed(2)).ok, false);
  assert.equal(parsePlnAmount(String(LIMITS.MAX_AMOUNT_PLN + 1)).ok, false);
});

test('calculateExchange matches exact fee matrix (BLIK, KOD BLIK), min 3 PLN fee, and USD/EUR conversion', () => {
  // BLIK -> PAYPAL = 2%, min 3 PLN. For 100 PLN: 2% = 2 PLN < 3 PLN -> min 3 PLN -> net 97 PLN
  const c1 = calculateExchange(10000, 'blik', 'paypal', 'PLN');
  assert.equal(c1.ok, true);
  assert.equal(c1.feePercent, 2);
  assert.equal(c1.usedMinFee, true);
  assert.equal(c1.effectiveFeeCents, 300);
  assert.equal(c1.netCents, 9700);

  // BLIK -> CRYPTO = 8%. For 100 PLN: 8% = 8 PLN (> 3 PLN) -> net 92 PLN
  const c2 = calculateExchange(10000, 'blik', 'crypto', 'PLN');
  assert.equal(c2.ok, true);
  assert.equal(c2.usedMinFee, false);
  assert.equal(c2.effectiveFeeCents, 800);
  assert.equal(c2.netCents, 9200);

  // KOD BLIK -> LTC = 11%. For 200 PLN: 22 PLN fee -> net 178 PLN
  const c3 = calculateExchange(20000, 'kod_blik', 'ltc', 'PLN');
  assert.equal(c3.ok, true);
  assert.equal(c3.feePercent, 11);
  assert.equal(c3.effectiveFeeCents, 2200);
  assert.equal(c3.netCents, 17800);

  // USD conversion: 10 USD = 40 PLN -> allowed (>= 10 PLN min)
  const cUsd = calculateExchange(1000, 'blik', 'crypto', 'USD');
  assert.equal(cUsd.ok, true);
  assert.equal(cUsd.amountPlnGrosze, 4000);
  assert.equal(cUsd.effectiveFeeCents, 80); // 8% of $10 = $0.80 (> $0.75 min fee)
  assert.equal(cUsd.netCents, 920);

  // Reject same method, unknown method, prototype pollution, and below 10 PLN
  assert.equal(calculateExchange(10000, 'blik', 'blik', 'PLN').ok, false);
  assert.equal(calculateExchange(10000, '__proto__', 'paypal', 'PLN').ok, false);
  assert.equal(calculateExchange(10000, 'blik', 'constructor', 'PLN').ok, false);
  assert.equal(calculateExchange(500, 'blik', 'paypal', 'PLN').ok, false);
});

test('calculateReverseExchange guarantees forward net >= desiredNet for PLN, USD, EUR', () => {
  for (const [desired, from, to, cur] of [
    [10000, 'blik', 'paypal', 'PLN'],
    [10000, 'kod_blik', 'crypto', 'PLN'],
    [5000, 'psc', 'blik', 'PLN'],
    [2500, 'blik', 'revolut', 'USD'],
    [3000, 'paypal', 'crypto', 'EUR'],
  ]) {
    const rev = calculateReverseExchange(desired, from, to, cur);
    assert.equal(rev.ok, true, `Reverse failed for ${from}->${to} ${cur}`);
    assert.ok(rev.netCents >= desired, `Expected net ${rev.netCents} >= desired ${desired}`);
  }
});

test('getFeeListForSource returns exact BLIK and KOD BLIK pairs from screenshots', () => {
  const blik = getFeeListForSource('blik');
  assert.ok(blik);
  assert.equal(blik.minCommissionPln, 3);
  const blikMap = new Map(blik.pairs.map((p) => [p.to.id, p.feePercent]));
  assert.equal(blikMap.get('paypal'), 2);
  assert.equal(blikMap.get('crypto'), 8);
  assert.equal(blikMap.get('ltc'), 8);
  assert.equal(blikMap.get('skrill'), 2);
  assert.equal(blikMap.get('revolut'), 3);
  assert.equal(blikMap.get('zen'), 3);

  const kod = getFeeListForSource('kod_blik');
  const kodMap = new Map(kod.pairs.map((p) => [p.to.id, p.feePercent]));
  assert.equal(kodMap.get('paypal'), 6);
  assert.equal(kodMap.get('crypto'), 11);
  assert.equal(kodMap.get('revolut'), 6);
});

test('Role-based price access: limit 20 sees <= 20 PLN and NEVER sees 21 PLN, 20.01 PLN, or 10 USD', () => {
  assert.equal(parseRoleLimitGrosze('NO LIMIT'), Infinity);
  assert.equal(parseRoleLimitGrosze('limit 20'), 2000);
  assert.equal(parseRoleLimitGrosze('limit 50'), 5000);
  assert.equal(parseRoleLimitGrosze('Sprzedawca'), null);

  const mockGuild = {
    id: '100000000000000000',
    roles: {
      everyone: { id: '100000000000000000' },
      cache: new Map([
        ['100000000000000000', { id: '100000000000000000', name: '@everyone', managed: false }],
        ['100000000000000001', { id: '100000000000000001', name: 'Ticket Bot', managed: true }],
        ['100000000000000002', { id: '100000000000000002', name: 'Sprzedawca', managed: false }],
        ['100000000000000020', { id: '100000000000000020', name: 'limit 20', managed: false }],
        ['100000000000000050', { id: '100000000000000050', name: 'limit 50', managed: false }],
        ['100000000000000100', { id: '100000000000000100', name: 'limit 100', managed: false }],
        ['100000000000000200', { id: '100000000000000200', name: 'limit 200', managed: false }],
        ['100000000000000999', { id: '100000000000000999', name: 'NO LIMIT', managed: false }],
      ]),
    },
  };

  // 20 PLN -> limit 20 INCLUDED
  const r20 = getEligibleLimitRoles(mockGuild, 2000);
  assert.equal(r20.eligible.some((x) => x.role.name === 'limit 20'), true);

  // 21 PLN -> limit 20 EXCLUDED!
  const r21 = getEligibleLimitRoles(mockGuild, 2100);
  assert.deepEqual(
    r21.eligible.map((x) => x.role.name),
    ['limit 50', 'limit 100', 'limit 200', 'NO LIMIT']
  );
  assert.deepEqual(
    r21.ineligible.map((x) => x.role.name),
    ['limit 20']
  );

  // 20.01 PLN -> limit 20 EXCLUDED!
  const r2001 = getEligibleLimitRoles(mockGuild, 2001);
  assert.equal(r2001.eligible.some((x) => x.role.name === 'limit 20'), false);

  // TicketService overwrites for 21 PLN exclude both limit 20 and generic Sprzedawca
  const svc = new TicketService({ client: { user: { id: '100000000000000001' } } });
  const overwrites = svc.buildChannelOverwrites(
    mockGuild,
    '200000000000000001',
    { sellerRoleId: '100000000000000002', adminRoleId: null },
    2100
  );
  const grantedIds = overwrites.filter((o) => o.allow).map((o) => o.id);
  assert.equal(grantedIds.includes('100000000000000020'), false); // limit 20 DENIED
  assert.equal(grantedIds.includes('100000000000000002'), false); // Sprzedawca NOT bypassing limit
  assert.equal(grantedIds.includes('100000000000000050'), true);  // limit 50 ALLOWED
  assert.equal(grantedIds.includes('100000000000000999'), true);  // NO LIMIT ALLOWED
});

test('Components V2 panels, modals, calculator results, and ticket summaries build valid payloads', () => {
  const ticketPanel = buildTicketPanelPayload({});
  assert.equal(ticketPanel.flags, MessageFlags.IsComponentsV2);
  assert.equal(ticketPanel.components[0].toJSON().type, 17); // Container

  const feesPanel = buildFeesPanelPayload({});
  assert.equal(feesPanel.flags, MessageFlags.IsComponentsV2);

  const feesDetail = buildFeesDetailPayload('blik');
  assert.equal(feesDetail.flags, MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);

  const calcPanel = buildCalculatorPanelPayload({});
  assert.equal(calcPanel.flags, MessageFlags.IsComponentsV2);

  const calcResult = buildCalculatorResultPayload(calculateExchange(10000, 'blik', 'paypal', 'PLN'));
  assert.equal(calcResult.flags, MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);

  const exchangeModal = buildCategoryModal('exchange').toJSON();
  assert.equal(exchangeModal.title, 'Potrzebne informacje.');
  assert.equal(exchangeModal.components.length, 4);
  assert.equal(exchangeModal.components[0].type, 18); // Label (JAKA KWOTA)
  assert.equal(exchangeModal.components[1].component.type, 3); // StringSelect (Z CZEGO)
  assert.equal(exchangeModal.components[2].component.type, 3); // StringSelect (NA CO)
  assert.equal(exchangeModal.components[3].component.type, 3); // StringSelect (WALUTA)

  const revModal = buildCalculatorModal('reverse').toJSON();
  assert.equal(revModal.components.length, 4);

  const summary = buildTicketSummaryComponents(
    {
      id: 1,
      ticketNumber: 1001,
      creatorId: '222222222222222222',
      categoryType: 'exchange',
      fromMethod: 'blik',
      toMethod: 'paypal',
      currencyCode: 'PLN',
      amountOriginalCents: 10000,
      amountGrosze: 10000,
      status: 'OPEN',
    },
    { mentionLine: '<@&100000000000000100> <@222222222222222222>' }
  );
  assert.equal(summary.length, 2); // TextDisplay ping + Container summary
  assert.equal(summary[0].toJSON().type, 10);
  assert.equal(summary[1].toJSON().type, 17);
});

test('sanitizeUserText neutralizes @everyone, @here, role pings, BiDi overrides, and code fences', () => {
  const dirty = 'Hello @everyone and @here <@&123456789012345678> ```evil``` \u202Espoof';
  const clean = sanitizeUserText(dirty, 200);
  assert.equal(clean.includes('@everyone'), false);
  assert.equal(clean.includes('@here'), false);
  assert.equal(clean.includes('<@&123456789012345678>'), false);
  assert.equal(clean.includes('```'), false);
  assert.equal(clean.includes('\u202E'), false);
});

test('isSafeHttpUrl blocks javascript:, data:, and file: URLs', () => {
  assert.equal(isSafeHttpUrl('https://cdn.discordapp.com/banner.png'), true);
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeHttpUrl('file:///C:/Windows/win.ini'), false);
});

test('HTML transcript escapes XSS payloads and includes strict CSP header', () => {
  const ticket = {
    ticketNumber: 2045,
    guildId: '111111111111111111',
    creatorId: '222222222222222222',
    categoryType: 'exchange',
    fromMethod: 'blik',
    toMethod: 'paypal',
    currencyCode: 'PLN',
    amountOriginalCents: 2100,
    amountGrosze: 2100,
    closeReason: '<script>alert("xss")</script>',
  };

  const fakeMessages = [
    {
      author: { tag: '<img src=x onerror=alert(1)>', id: '222222222222222222', bot: false },
      createdTimestamp: Date.now(),
      content: '"><script>fetch("https://evil.test")</script>',
      embeds: [],
      attachments: new Map([
        ['1', { url: 'javascript:alert(1)', name: 'evil.js' }],
        ['2', { url: 'https://cdn.discordapp.com/safe.png', name: '<b>safe</b>.png' }],
      ]),
    },
  ];

  const html = buildSafeHtmlTranscript(ticket, fakeMessages, '<b>Ticket Bot</b>');
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('javascript:alert'), false);
  assert.equal(html.includes('Content-Security-Policy'), true);
  assert.equal(html.includes('&lt;script&gt;'), true);
  assert.equal(html.includes('&lt;img'), true);
});

test('buildSafeChannelName, RateLimiter, KeyedLock, Logger, safeAllowedMentions', async () => {
  assert.equal(buildSafeChannelName(['wymiana', '1001', '21pln']), 'wymiana-1001-21pln');
  assert.equal(buildSafeChannelName(['Pomoc', '../../../etc/passwd']), 'pomoc-etc-passwd');

  const rl = new RateLimiter({ maxBuckets: 3 });
  assert.equal(rl.consume('u1', 2, 1000).allowed, true);
  assert.equal(rl.consume('u1', 2, 1000).allowed, true);
  assert.equal(rl.consume('u1', 2, 1000).allowed, false);

  const lock = new KeyedLock();
  const [r1, r2] = await Promise.all([
    lock.runExclusive('k1', async () => {
      await new Promise((r) => setTimeout(r, 25));
      return 'first';
    }),
    lock.runExclusive('k1', async () => 'second'),
  ]);
  assert.equal(r1.acquired, true);
  assert.equal(r2.acquired, false);

  const fakeToken = 'FAKE11111111111111111111.XXXXXX.YYYYYYYYYYYYYYYYYYYYYYYYYYYYYY';
  const logger = new Logger('error', [fakeToken]);
  assert.equal(logger.redact(`err ${fakeToken}`).includes(fakeToken), false);

  const am = safeAllowedMentions({ users: ['123456789012345678', 'bad'], roles: ['987654321098765432'] });
  assert.deepEqual(am.parse, []);
  assert.deepEqual(am.users, ['123456789012345678']);
  assert.equal(formatPln(5000), '50.00');
  assert.equal(formatPln(2550), '25.50');
  assert.equal(formatPln(520), '5.20');
  assert.equal(formatPln(2100), '21.00');
  assert.equal(escapeHtml('<>"\'&/'), '&lt;&gt;&quot;&#39;&amp;&#x2F;');
});

test('createEmojiResolver resolves custom server emojis by name and reuses them cleanly', () => {
  const { createEmojiResolver } = require('../src/services/emojiResolver');

  const mockGuild = {
    emojis: {
      cache: new Map([
        ['1', { id: '1001', name: 'blik', animated: false, available: true }],
        ['2', { id: '1002', name: 'psc', animated: false, available: true }],
        ['3', { id: '1003', name: 'crypto', animated: false, available: true }],
        ['4', { id: '1004', name: 'cart', animated: false, available: true }],
        ['5', { id: '1005', name: 'ticket', animated: false, available: true }],
        ['6', { id: '1006', name: 'arrow', animated: false, available: true }],
        ['7', { id: '1007', name: 'litecoin', animated: false, available: true }],
        ['8', { id: '1008', name: 'btc', animated: false, available: true }],
        ['9', { id: '1009', name: 'sol', animated: false, available: true }],
        ['10', { id: '1010', name: 'eth', animated: false, available: true }],
        ['11', { id: '1011', name: 'ZEN', animated: false, available: true }],
        ['12', { id: '1012', name: 'pln', animated: false, available: true }],
        ['13', { id: '1013', name: 'eur', animated: false, available: true }],
        ['14', { id: '1014', name: 'timer', animated: false, available: true }],
      ]),
    },
  };

  const em = createEmojiResolver(mockGuild);
  assert.equal(em.methodText('blik'), '<:blik:1001>');
  assert.equal(em.methodText('kod_blik'), '<:blik:1001>');
  assert.equal(em.methodText('psc_no_receipt'), '<:psc:1002>');
  assert.equal(em.methodText('crypto'), '<:crypto:1003>');
  assert.equal(em.methodText('ltc'), '<:litecoin:1007>');
  assert.equal(em.methodText('btc'), '<:btc:1008>');
  assert.equal(em.methodText('sol'), '<:sol:1009>');
  assert.equal(em.methodText('eth'), '<:eth:1010>');
  assert.equal(em.methodText('zen'), '<:ZEN:1011>');
  assert.equal(em.currencyText('PLN'), '<:pln:1012>');
  assert.equal(em.currencyText('EUR'), '<:eur:1013>');
  assert.equal(em.uiText('bell'), '<:timer:1014>');
  assert.deepEqual(em.methodComp('ltc'), { id: '1007', name: 'litecoin', animated: false });

  // Verify separate BTC/SOL/ETH exchange calculation works
  assert.equal(calculateExchange(10000, 'blik', 'btc', 'PLN').ok, true);
  assert.equal(calculateExchange(10000, 'sol', 'blik', 'PLN').ok, true);
  assert.equal(calculateExchange(10000, 'eth', 'ltc', 'EUR').ok, true);

  // Verify fee detail line has NO leading arrow before the source method
  const feeDetail = buildFeesDetailPayload('blik', mockGuild);
  const firstText = feeDetail.components[0].toJSON().components[0].content.split('\n')[0];
  assert.equal(firstText.startsWith('> <:blik:1001> **BLIK** <:arrow:1006>'), true);

  // Verify panel & modal serialize cleanly with custom emoji component objects
  const panel = buildTicketPanelPayload({}, mockGuild);
  assert.equal(panel.components[0].toJSON().type, 17);
  const modal = buildCategoryModal('exchange', mockGuild).toJSON();
  assert.equal(modal.components[1].component.options[0].emoji.id, '1001');
});

test('feeConfig validates prowizje.json safely and blocks invalid fees or prototype pollution', () => {
  const { parseAndValidateFeeJson } = require('../src/services/feeConfig');
  const validated = parseAndValidateFeeJson({
    minimalna_prowizja_pln: 4,
    minimalna_kwota_pln: 15,
    kursy_walut_pln: { PLN: 99, USD: 4.1, EUR: -5 },
    prowizje: {
      blik: { paypal: 2.5, btc: -10, eth: 100, blik: 1, __proto__: 5 },
      __proto__: { paypal: 1 },
    },
  });

  assert.equal(validated.minCommissionPln, 4);
  assert.equal(validated.minAmountPln, 15);
  assert.equal(validated.currencyRatesBps.PLN, 100); // PLN always locked to 1.00
  assert.equal(validated.currencyRatesBps.USD, 410);
  assert.equal(validated.currencyRatesBps.EUR, 430); // negative rejected -> fallback
  assert.equal(validated.matrix.blik.paypal, 2.5);
  assert.equal(validated.matrix.blik.btc, undefined); // negative rejected
  assert.equal(validated.matrix.blik.eth, undefined); // >= 100 rejected
  assert.equal(validated.matrix.blik.blik, undefined); // self-pair rejected
});

test('acquireSingleInstanceLock blocks duplicate instance and cleans up on release', () => {
  const os = require('node:os');
  const path = require('node:path');
  const fs = require('node:fs');
  const { acquireSingleInstanceLock } = require('../src/security/singleInstance');

  const tmpLock = path.join(os.tmpdir(), `ticket-bot-test-${Date.now()}-${process.pid}.lock`);
  const first = acquireSingleInstanceLock(tmpLock);
  assert.equal(first.ok, true);
  assert.equal(fs.existsSync(tmpLock), true);
  first.release();
  assert.equal(fs.existsSync(tmpLock), false);
});

test('feeConfig atomic writers (updateFeePair, removeFeePair, updateFeeLimits) work safely', () => {
  const os = require('node:os');
  const path = require('node:path');
  const fs = require('node:fs');
  const { updateFeePair, removeFeePair, updateFeeLimits } = require('../src/services/feeConfig');

  const tmpFile = path.join(os.tmpdir(), `prowizje-test-${Date.now()}-${process.pid}.json`);
  try {
    const r1 = updateFeePair('blik', 'paypal', 3.5, tmpFile);
    assert.equal(r1.ok, true);
    assert.equal(r1.config.matrix.blik.paypal, 3.5);

    // Reject self-pair and >= 100%
    assert.equal(updateFeePair('blik', 'blik', 2, tmpFile).ok, false);
    assert.equal(updateFeePair('blik', 'paypal', 100, tmpFile).ok, false);
    assert.equal(updateFeePair('blik', 'paypal', -1, tmpFile).ok, false);

    // Update limits & currency rates
    const rLim = updateFeeLimits({ minCommissionPln: 5, usdRate: 4.15 }, tmpFile);
    assert.equal(rLim.ok, true);
    assert.equal(rLim.config.minCommissionPln, 5);
    assert.equal(rLim.config.currencyRatesBps.USD, 415);

    // Remove pair
    const rDel = removeFeePair('blik', 'paypal', tmpFile);
    assert.equal(rDel.ok, true);
    assert.equal(rDel.config.matrix.blik.paypal, undefined);
  } finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});

test('serverSetup listIconFiles discovers all 46 icons in src/assets and normalizes succes -> success', () => {
  const { listIconFiles, normalizeEmojiName } = require('../src/services/serverSetup');
  assert.equal(normalizeEmojiName('succes.png'), 'success');
  assert.equal(normalizeEmojiName('ZEN.png'), 'ZEN');
  assert.equal(normalizeEmojiName('litecoin.png'), 'litecoin');

  const icons = listIconFiles();
  assert.equal(icons.length, 46);
  assert.equal(icons.some((i) => i.emojiName === 'success'), true);
  assert.equal(icons.some((i) => i.emojiName === 'user'), true);
  assert.equal(icons.some((i) => i.emojiName === 'exchanger'), true);
  assert.equal(icons.some((i) => i.emojiName === 'welcome'), true);
  assert.equal(icons.some((i) => i.emojiName === 'members'), true);
  assert.equal(icons.some((i) => i.emojiName === 'heart'), true);
  assert.equal(icons.some((i) => i.emojiName === 'blik'), true);
  assert.equal(icons.some((i) => i.emojiName === 'ZEN'), true);
  assert.equal(icons.some((i) => i.emojiName === 'litecoin'), true);
  assert.equal(icons.some((i) => i.emojiName === '20zl'), true);
  assert.equal(icons.some((i) => i.emojiName === '50zl'), true);
  assert.equal(icons.some((i) => i.emojiName === '100zl'), true);
  assert.equal(icons.some((i) => i.emojiName === '200zl'), true);
  assert.equal(icons.some((i) => i.emojiName === '500zl'), true);
  assert.equal(icons.some((i) => i.emojiName === 'sup_reporter'), true);
  assert.equal(icons.some((i) => i.emojiName === 'sup_topic'), true);
  assert.equal(icons.some((i) => i.emojiName === 'sup_details'), true);
  assert.equal(icons.some((i) => i.emojiName === 'sup_status'), true);
  assert.equal(icons.some((i) => i.emojiName === 'sup_status_loading'), true);
  assert.equal(icons.some((i) => i.emojiName === 'sup_category'), true);
  assert.equal(icons.some((i) => i.emojiName === 'sup_bell'), true);
  assert.equal(icons.some((i) => i.emojiName === 'sup_claim'), true);
  assert.equal(icons.some((i) => i.emojiName === 'sup_add_user'), true);
  assert.equal(icons.some((i) => i.emojiName === 'sup_remove_user'), true);
  assert.equal(icons.some((i) => i.emojiName === 'sup_escalate'), true);
  assert.equal(icons.some((i) => i.emojiName === 'sup_close'), true);
  assert.equal(icons.some((i) => i.emojiName === 'sup_blacklist'), true);
});

test('Ticket channel naming uses <ZMetoda>-<NaMetoda>-<kwota>-<id> and LTC validator + role picker work accurately', () => {
  const { isValidLitecoinAddress } = require('../src/security/sanitize');
  const { pickLimitRoleIdForAmount } = require('../src/security/permissions');
  const { commandsList } = require('../src/commands');

  const svc = new TicketService({ client: { user: { id: '1' } } });
  assert.equal(
    svc.formatTicketChannelName({
      categoryType: 'exchange',
      fromMethod: 'blik',
      toMethod: 'paypal',
      amountOriginalCents: 10000,
      currencyCode: 'PLN',
      ticketNumber: 1,
    }),
    'blik-paypal-100pln-1'
  );
  assert.equal(
    svc.formatTicketChannelName({
      categoryType: 'exchange',
      fromMethod: 'kod_blik',
      toMethod: 'ltc',
      amountOriginalCents: 5000,
      currencyCode: 'EUR',
      ticketNumber: 7,
    }),
    'kod-blik-ltc-50eur-7'
  );
  assert.equal(
    svc.formatTicketChannelName({
      categoryType: 'support',
      ticketNumber: 293,
    }),
    'pomoc-293'
  );

  // Valid Litecoin mainnet addresses (Bech32, Legacy L, P2SH M)
  assert.equal(isValidLitecoinAddress('ltc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh'), true);
  assert.equal(isValidLitecoinAddress('LaMT348PWRnrqeeWArpwQPbuanpXDZGEUz'), true);
  assert.equal(isValidLitecoinAddress('MTf4tP1TCNBn8dNkyxg8TrqnUX3BKehAtQ'), true);
  assert.equal(isValidLitecoinAddress('not-an-address'), false);
  assert.equal(isValidLitecoinAddress('<script>alert(1)</script>'), false);

  // Limit role picking for /newseller
  const cfg = {
    limit20RoleId: '20',
    limit50RoleId: '50',
    limit100RoleId: '100',
    limit200RoleId: '200',
    nolimitRoleId: '999',
  };
  assert.equal(pickLimitRoleIdForAmount(cfg, 20), '20');
  assert.equal(pickLimitRoleIdForAmount(cfg, 21), '50');
  assert.equal(pickLimitRoleIdForAmount(cfg, 50), '50');
  assert.equal(pickLimitRoleIdForAmount(cfg, 100), '100');
  assert.equal(pickLimitRoleIdForAmount(cfg, 200), '200');
  assert.equal(pickLimitRoleIdForAmount(cfg, 250), '999');
  assert.equal(pickLimitRoleIdForAmount(cfg, 0), '999');

  // Verify all 10 organized commands serialize cleanly and are documented in /help within Discord limits
  const { HELP_DOCS, buildOverviewPayload, buildCommandDetailPayload } = require('../src/commands/help');
  assert.equal(commandsList.length, 10);
  const overview = buildOverviewPayload(null);
  assert.equal(overview.flags, MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);

  for (const cmd of commandsList) {
    const name = cmd.data.toJSON().name;
    assert.ok(HELP_DOCS[name], `Missing /help documentation for /${name}`);
    const detail = buildCommandDetailPayload(name, null);
    assert.ok(detail, `Failed building /help detail for /${name}`);
    const totalChars = detail.components[0]
      .toJSON()
      .components.filter((c) => c.type === 10)
      .reduce((sum, c) => sum + c.content.length, 0);
    assert.ok(totalChars < 3900, `/help ${name} exceeds Discord Components V2 character limit (${totalChars})`);
  }
});

test('Strict Realizator RBAC: non-Realizator cannot claim/complete/unclaim/close and nobody can edit ticket settings', () => {
  const { isSeller, canActAsClaimer, canCloseTicket, canEditTicket } = require('../src/security/permissions');

  const guildConfig = { sellerRoleId: '5001', adminRoleId: '9001' };
  const makeMember = (id, roleIds = []) => ({
    id,
    guild: { id: '1000', ownerId: '9999' },
    permissions: { has: () => false },
    roles: { cache: new Map(roleIds.map((r) => [r, { id: r, name: r }])) },
  });

  const buyer = makeMember('111', []);
  const onlyLimitRole = makeMember('222', ['limit50']);
  const realizator1 = makeMember('333', ['5001', 'limit50']);
  const realizator2 = makeMember('444', ['5001', 'limit100']);
  const admin = makeMember('555', ['9001']);

  const openTicket = { creatorId: '111', claimedBy: null };
  const claimedTicket = { creatorId: '111', claimedBy: '333' };

  // Nobody can edit ticket settings after creation
  assert.equal(canEditTicket(buyer, openTicket, guildConfig), false);
  assert.equal(canEditTicket(realizator1, openTicket, guildConfig), false);
  assert.equal(canEditTicket(admin, openTicket, guildConfig), false);

  // Buyer and user without Realizator role are blocked from all management actions
  assert.equal(isSeller(buyer, guildConfig), false);
  assert.equal(isSeller(onlyLimitRole, guildConfig), false);
  assert.equal(canCloseTicket(buyer, openTicket, guildConfig), false);
  assert.equal(canCloseTicket(onlyLimitRole, openTicket, guildConfig), false);
  assert.equal(canActAsClaimer(buyer, claimedTicket, guildConfig), false);

  // Realizator can act properly; second Realizator cannot close/unclaim someone else's claimed ticket
  assert.equal(isSeller(realizator1, guildConfig), true);
  assert.equal(canCloseTicket(realizator1, openTicket, guildConfig), true);
  assert.equal(canActAsClaimer(realizator1, claimedTicket, guildConfig), true);
  assert.equal(canCloseTicket(realizator1, claimedTicket, guildConfig), true);
  assert.equal(canActAsClaimer(realizator2, claimedTicket, guildConfig), false);
  assert.equal(canCloseTicket(realizator2, claimedTicket, guildConfig), false);
  assert.equal(canCloseTicket(admin, claimedTicket, guildConfig), true);

  // Manage dropdown has NO "edit" option
  const summary = buildTicketSummaryComponents({
    id: 1,
    ticketNumber: 1,
    creatorId: '111',
    categoryType: 'exchange',
    fromMethod: 'blik',
    toMethod: 'paypal',
    currencyCode: 'PLN',
    amountOriginalCents: 5000,
    amountGrosze: 5000,
    status: 'OPEN',
  });
  const actionRows = summary[0].toJSON().components.filter((c) => c.type === 1);
  assert.equal(actionRows.length, 1); // Only the clean select menu, no buttons below
  const manageOptions = actionRows[0].components[0].options.map((o) => o.value);
  assert.deepEqual(manageOptions, ['claim', 'complete', 'add_user', 'notify', 'unclaim', 'close']);

  const { buildAddUserModal, buildLegitCheckModal } = require('../src/services/ui');
  const addUserModal = buildAddUserModal(1).toJSON();
  assert.equal(addUserModal.custom_id, 'ticket:modal_add_user:1');
  assert.equal(addUserModal.components[0].type, 18); // Label
  assert.equal(addUserModal.components[0].component.type, 5); // UserSelect

  const lcModal = buildLegitCheckModal().toJSON();
  assert.equal(lcModal.custom_id, 'legit:submit_modal');
});

test('Legit Check formatting, 20 PLN auto-vouch cap, strict pattern matcher, and Select Menu UI', () => {
  const { sanitizeWebhookUsername } = require('../src/security/sanitize');
  const {
    buildLegitCheckInfoPayload,
    buildTrustGuidePayload,
    buildTicketCompletedVouchPayload,
    formatLegitCheckText,
    isAutoVouchAllowed,
    matchesLegitCheckPattern,
  } = require('../src/services/ui');

  const ticketOver20 = {
    id: 42,
    ticketNumber: 7,
    creatorId: '111111111111111111',
    categoryType: 'exchange',
    fromMethod: 'blik',
    toMethod: 'paypal',
    currencyCode: 'PLN',
    amountOriginalCents: 3000,
    amountGrosze: 3000,
    status: 'COMPLETED',
    vouchSent: false,
  };

  const ticketUnder20 = {
    ...ticketOver20,
    id: 43,
    amountOriginalCents: 2000,
    amountGrosze: 2000,
  };

  const expected30 = formatLegitCheckText(ticketOver20, '1397165578648551576');
  assert.equal(expected30, '+rep <@1397165578648551576> wymiana 30.00 PLN BLIK na PAYPAL');

  // Strict pattern matcher: exact match + mobile <@!id> + ALL CAPS / lowercase accepted; any extra/altered text rejected!
  assert.equal(matchesLegitCheckPattern(expected30, expected30), true);
  assert.equal(
    matchesLegitCheckPattern('+rep <@!1397165578648551576> wymiana 30.00 PLN BLIK na PAYPAL', expected30),
    true
  );
  assert.equal(
    matchesLegitCheckPattern('+REP <@1397165578648551576> WYMIANA 30.00 PLN BLIK NA PAYPAL', expected30),
    true
  );
  assert.equal(
    matchesLegitCheckPattern('+rep <@1397165578648551576> wymiana 30.00 pln blik na paypal', expected30),
    true
  );
  // Backticks / code blocks around pattern are STRICTLY rejected
  assert.equal(
    matchesLegitCheckPattern('```+rep <@1397165578648551576> wymiana 30.00 PLN BLIK na PAYPAL```', expected30),
    false
  );
  assert.equal(
    matchesLegitCheckPattern('```\n+rep <@1397165578648551576> wymiana 30.00 PLN BLIK na PAYPAL\n```', expected30),
    false
  );
  assert.equal(
    matchesLegitCheckPattern('`+rep <@1397165578648551576> wymiana 30.00 PLN BLIK na PAYPAL`', expected30),
    false
  );
  assert.equal(matchesLegitCheckPattern(`${expected30} polecam`, expected30), false);
  assert.equal(
    matchesLegitCheckPattern('+rep <@1397165578648551576> wymiana 50.00 PLN BLIK na PAYPAL', expected30),
    false
  );
  assert.equal(matchesLegitCheckPattern('siema legit', expected30), false);

  // 20 PLN auto-vouch limit enforcement
  assert.equal(isAutoVouchAllowed(ticketUnder20), true);
  assert.equal(isAutoVouchAllowed(ticketOver20), false);
  assert.equal(isAutoVouchAllowed({ amountGrosze: 2001 }), false);

  // Webhook username sanitization blocks Discord reserved words and empty names
  assert.equal(sanitizeWebhookUsername('DiscordAdmin').toLowerCase().includes('discord'), false);
  assert.equal(sanitizeWebhookUsername('ClydeBot').toLowerCase().includes('clyde'), false);
  assert.equal(sanitizeWebhookUsername('a'), 'Klient');
  assert.ok(sanitizeWebhookUsername('x'.repeat(60)).length <= 32);

  // Components V2 Legit Check & Completion Select Menu payloads (NO buttons!)
  assert.equal(buildLegitCheckInfoPayload({}, null).flags, MessageFlags.IsComponentsV2);
  assert.equal(buildTrustGuidePayload({}, null, '123').flags, MessageFlags.IsComponentsV2);

  const compOver20 = buildTicketCompletedVouchPayload(ticketOver20, '1397165578648551576', {}, null);
  assert.equal(compOver20.flags, MessageFlags.IsComponentsV2);
  const rowsOver20 = compOver20.components[0].toJSON().components.filter((c) => c.type === 1);
  assert.equal(rowsOver20.length, 1);
  assert.equal(rowsOver20[0].components[0].type, 3); // StringSelectMenu!
  assert.deepEqual(
    rowsOver20[0].components[0].options.map((o) => o.value),
    ['copy_vouch', 'close'] // auto_vouch excluded for > 20 PLN!
  );

  const compUnder20 = buildTicketCompletedVouchPayload(ticketUnder20, '1397165578648551576', {}, null);
  const rowsUnder20 = compUnder20.components[0].toJSON().components.filter((c) => c.type === 1);
  assert.deepEqual(
    rowsUnder20[0].components[0].options.map((o) => o.value),
    ['auto_vouch', 'copy_vouch', 'close'] // auto_vouch included for <= 20 PLN!
  );
});

test('hideChannelFromOtherSellers denies ViewChannel for all limit roles and Realizator, keeping Admin intact', async () => {
  const edited = new Map();
  const mockGuild = {
    id: '1000',
    roles: {
      everyone: { id: '1000' },
      cache: new Map([
        ['1000', { id: '1000', name: '@everyone', managed: false }],
        ['2000', { id: '2000', name: 'Realizator', managed: false }],
        ['2020', { id: '2020', name: 'limit 20', managed: false }],
        ['2050', { id: '2050', name: 'limit 50', managed: false }],
        ['2999', { id: '2999', name: 'NO LIMIT', managed: false }],
        ['9000', { id: '9000', name: 'Admin', managed: false }],
      ]),
    },
  };
  const mockChannel = {
    guild: mockGuild,
    permissionOverwrites: {
      edit: async (id, perms) => {
        edited.set(id, perms);
      },
    },
  };

  const svc = new TicketService({ client: { user: { id: '1' } } });
  await svc.hideChannelFromOtherSellers(mockChannel, {
    sellerRoleId: '2000',
    limit20RoleId: '2020',
    limit50RoleId: '2050',
    nolimitRoleId: '2999',
    adminRoleId: '9000',
  });

  // All Realizator & limit roles are denied ViewChannel
  assert.deepEqual(edited.get('2000'), { ViewChannel: false, SendMessages: false });
  assert.deepEqual(edited.get('2020'), { ViewChannel: false, SendMessages: false });
  assert.deepEqual(edited.get('2050'), { ViewChannel: false, SendMessages: false });
  assert.deepEqual(edited.get('2999'), { ViewChannel: false, SendMessages: false });
  // Admin role is NOT hidden
  assert.equal(edited.has('9000'), false);
});

test('serverSetup matches decorated Polish/emoji channel names and prefers oldest original channel', () => {
  const {
    normalizeDiscordSlug,
    matchesDiscordSlug,
    findExistingChannelBySlug,
  } = require('../src/services/serverSetup');
  const { ChannelType } = require('discord.js');

  assert.equal(normalizeDiscordSlug('｜📩・stwórz・ticket'), 'stworz-ticket');
  assert.equal(normalizeDiscordSlug('｜🧮・oblicz・prowizję'), 'oblicz-prowizje');
  assert.equal(normalizeDiscordSlug('｜✅・legit・check'), 'legit-check');
  assert.equal(normalizeDiscordSlug('× 🛡️ ・ ZAUFANIE'), 'zaufanie');
  assert.equal(matchesDiscordSlug('x 🛡️ ・ ZAUFANIE', 'ZAUFANIE'), true);
  assert.equal(matchesDiscordSlug('｜📋・lista・prowizji', 'lista-prowizji'), true);
  assert.equal(matchesDiscordSlug('chat', 'ticket'), false);

  const mockGuild = {
    channels: {
      cache: new Map([
        ['1581681340326350969', { id: '1581681340326350969', type: ChannelType.GuildText, name: 'legit-check' }],
        ['1581376634341171111', { id: '1581376634341171111', type: ChannelType.GuildText, name: '｜✅・legit・check' }],
      ]),
    },
  };
  const found = findExistingChannelBySlug(mockGuild, ChannelType.GuildText, 'legit-check');
  assert.equal(found?.id, '1581376634341171111');
});

test('LegitCheckCounter formats channel names with →count, preserves slug matching, and counts +rep vouches accurately', async () => {
  const {
    VALID_METHOD_LABELS,
    parseLegitCheckMessage,
    stripCounterSuffix,
    formatLegitCounterChannelName,
    isCountableLegitCheckMessage,
    matchesGeneralLegitCheckFormat,
    LegitCheckCounter,
  } = require('../src/services/legitCounter');
  const { buildLegitCheckInfoPayload } = require('../src/services/ui');
  const { normalizeDiscordSlug, matchesDiscordSlug } = require('../src/services/serverSetup');

  // All 14 methods from user screenshots are registered and valid on BOTH sides (from & to)
  const all14Methods = [
    'BLIK',
    'KOD BLIK',
    'PSC',
    'PSC BEZ PARAGONU',
    'MYPSC',
    'PAYPAL',
    'SKRILL',
    'REVOLUT',
    'ZEN',
    'CRYPTO',
    'LTC',
    'BTC',
    'SOL',
    'ETH',
  ];
  assert.equal(VALID_METHOD_LABELS.size, 14);
  for (let i = 0; i < all14Methods.length; i += 1) {
    const from = all14Methods[i];
    const to = all14Methods[(i + 1) % all14Methods.length];
    const sample = `+rep @nick wymiana 67.00 PLN ${from} na ${to}`;
    assert.equal(matchesGeneralLegitCheckFormat(sample), true, `Expected valid pattern for ${from} -> ${to}`);
    const parsed = parseLegitCheckMessage(sample);
    assert.ok(parsed);
    assert.equal(parsed.fromMethod, from);
    assert.equal(parsed.toMethod, to);
    assert.equal(parsed.amount, 67);
    assert.equal(parsed.currency, 'PLN');
  }

  // Exact user prompt example (with double space after @nick) & variants
  assert.equal(matchesGeneralLegitCheckFormat('+rep @nick  wymiana 67.00 PLN BLIK na LTC'), true);
  assert.equal(matchesGeneralLegitCheckFormat('+rep @bub3ns wymiana 100.00 PLN BLIK na LTC'), true);
  assert.equal(matchesGeneralLegitCheckFormat('+rep <@123456789012345678> wymiana 100 BLIK na LTC'), true);
  assert.equal(matchesGeneralLegitCheckFormat('+rep @seba wymiana 100zł BLIK na PAYPAL'), true);
  assert.equal(matchesGeneralLegitCheckFormat('+rep @Świąteczny seba wymiana 50 zl PSC na SKRILL'), true);
  assert.equal(matchesGeneralLegitCheckFormat('+rep <@123456789012345678> wymiana 20.50 EUR PSC BEZ PARAGONU na REVOLUT'), true);
  assert.equal(matchesGeneralLegitCheckFormat('+rep @seba wymiana 200 PLN KOD BLIK na ZEN'), true);
  assert.equal(matchesGeneralLegitCheckFormat('+rep @seba wymiana 300 PLN MYPSC na CRYPTO'), true);
  assert.equal(matchesGeneralLegitCheckFormat('+rep @seba wymiana 100 USD BTC na SOL'), true);
  assert.equal(matchesGeneralLegitCheckFormat('+rep @seba wymiana 100 EUR ETH na BLIK'), true);
  assert.equal(matchesGeneralLegitCheckFormat('+rep @seba wymiana 50 PLN LTC na KOD BLIK'), true);
  assert.equal(matchesGeneralLegitCheckFormat('+rep @seba wymiana 50 PLN BLIK na MYPSC'), true);
  assert.equal(matchesGeneralLegitCheckFormat('+rep @seba wymiana $50 PAYPAL na PSC BEZ PARAGONU'), true);

  // Strict rejections
  assert.equal(matchesGeneralLegitCheckFormat('ss'), false);
  assert.equal(matchesGeneralLegitCheckFormat('sdjasdsajd'), false);
  assert.equal(matchesGeneralLegitCheckFormat('+rep @nick bez wzoru'), false);
  assert.equal(matchesGeneralLegitCheckFormat('+rep @nick wymiana 100'), false);
  assert.equal(matchesGeneralLegitCheckFormat('+rep @nick wymiana 100 PLN sadsad na asdasd'), false);
  assert.equal(matchesGeneralLegitCheckFormat('+rep @nick wymiana 100 PLN BLIK na BLIK'), false);
  assert.equal(matchesGeneralLegitCheckFormat('+rep @nick wymiana 0 PLN BLIK na LTC'), false);
  assert.equal(matchesGeneralLegitCheckFormat('+rep @nick wymiana 67.00 PLN BLIK na LTC polecam'), false);
  assert.equal(matchesGeneralLegitCheckFormat('`+rep @nick wymiana 67.00 PLN BLIK na LTC`'), false);

  assert.equal(stripCounterSuffix('｜✅・legit・check→207643'), '｜✅・legit・check');
  assert.equal(formatLegitCounterChannelName('｜✅・legit・check', 0), '｜✅・legit・check→0');
  assert.equal(formatLegitCounterChannelName('｜✅・legit・check→14', 15), '｜✅・legit・check→15');
  assert.equal(normalizeDiscordSlug('｜✅・legit・check→207643'), 'legit-check');
  assert.equal(matchesDiscordSlug('｜✅・legit・check→207643', 'legit-check'), true);

  // Valid manual user +rep (strict pattern)
  assert.equal(
    isCountableLegitCheckMessage({
      author: { bot: false },
      webhookId: null,
      content: '+rep <@123456789012345678> wymiana 100.00 PLN BLIK na LTC',
    }),
    true
  );
  // Valid webhook auto-vouch
  assert.equal(
    isCountableLegitCheckMessage({
      author: { bot: true },
      webhookId: '999999999999999999',
      content: '+rep <@123456789012345678> wymiana 15.00 PLN BLIK na PAYPAL',
    }),
    true
  );
  // Non-matching +rep message is NOT counted
  assert.equal(
    isCountableLegitCheckMessage({
      author: { bot: false },
      webhookId: null,
      content: '+rep @nick super wymiana polecam',
    }),
    false
  );
  // Bot sticky panel (not a webhook) -> ignored even if content matched
  assert.equal(
    isCountableLegitCheckMessage({
      author: { bot: true },
      webhookId: null,
      content: '+rep @nick wymiana 67.00 PLN BLIK na LTC',
    }),
    false
  );
  // Random chatter -> ignored
  assert.equal(
    isCountableLegitCheckMessage({
      author: { bot: false },
      webhookId: null,
      content: 'siema jak to dziala',
    }),
    false
  );

  // Sticky legit-check info panel displays the count when provided
  const stickyWithCount = buildLegitCheckInfoPayload({}, null, 42);
  const stickyJson = JSON.stringify(stickyWithCount.components[0].toJSON());
  assert.ok(stickyJson.includes('Łącznie Legit Checków'));
  assert.ok(stickyJson.includes('42'));

  // LegitCheckCounter.syncGuild counts ONLY strict 14-method pattern messages & triggers onCountSynced
  const syncedCounts = [];
  const fakeDb = {
    getOrCreateGuildConfig: () => ({
      legitCheckChannelId: 'ch1',
      legitCheckStickyMessageId: 'sticky1',
    }),
    updateGuildConfig: () => {},
  };
  const fakeMessages = new Map([
    ['m1', { id: 'm1', author: { bot: false }, webhookId: null, content: '+rep @nick  wymiana 67.00 PLN BLIK na LTC' }],
    ['m2', { id: 'm2', author: { bot: true }, webhookId: 'wh1', content: '+rep <@123456789012345678> wymiana 15.00 PLN KOD BLIK na ETH' }],
    ['m3', { id: 'm3', author: { bot: false }, webhookId: null, content: '+rep @nick bez wzoru' }],
    ['m4', { id: 'm4', author: { bot: false }, webhookId: null, content: '+rep @nick wymiana 50 PLN FAKE na BTC' }],
    ['sticky1', { id: 'sticky1', author: { bot: true }, webhookId: null, content: '' }],
  ]);
  fakeMessages.last = () => fakeMessages.get('sticky1');

  const fakeGuild = { id: 'g1' };
  const fakeChannel = {
    id: 'ch1',
    name: '｜✅・legit・check→2',
    guild: fakeGuild,
    isTextBased: () => true,
    messages: { fetch: async () => fakeMessages },
  };
  const counter = new LegitCheckCounter({
    db: fakeDb,
    logger: { warn: () => {}, info: () => {} },
    onCountSynced: async (_ch, count) => {
      syncedCounts.push(count);
    },
  });
  try {
    const count = await counter.syncGuild(fakeGuild, fakeChannel);
    assert.equal(count, 2);
    assert.equal(counter.getCount('g1'), 2);
    assert.deepEqual(syncedCounts, [2]);

    // recordVouch increments count immediately and returns new count
    const nextCount = await counter.recordVouch(fakeChannel, { updateSticky: false });
    assert.equal(nextCount, 3);
    assert.equal(counter.getCount('g1'), 3);

    // Deleting the sticky message itself does NOT trigger a redundant resync
    await counter.handleDeletedMessages(fakeChannel, [{ id: 'sticky1', partial: true }]);
    assert.deepEqual(syncedCounts, [2]);
  } finally {
    counter.shutdown();
  }
});

test('Review system: trigger reason, DM prompt, 1-5 star modal, published card, and DB deduplication', () => {
  const {
    isExchangeCompletedReason,
    formatStars,
    buildReviewPromptDmPayload,
    buildReviewModal,
    buildPublishedReviewPayload,
  } = require('../src/services/ui');
  const { TicketDatabase } = require('../src/db/database');

  assert.equal(isExchangeCompletedReason('Wymiana Zrealizowana'), true);
  assert.equal(isExchangeCompletedReason('  wymiana   zrealizowana '), true);
  assert.equal(isExchangeCompletedReason('Brak odpowiedzi'), false);
  assert.equal(isExchangeCompletedReason('Rezygnacja'), false);
  assert.equal(formatStars(5), '⭐⭐⭐⭐⭐');
  assert.equal(formatStars(3), '⭐⭐⭐☆☆');

  const ticket = {
    id: 42,
    guildId: '1581364923915698242',
    ticketNumber: 7,
    creatorId: '111111111111111111',
    claimedBy: '222222222222222222',
    fromMethod: 'blik',
    toMethod: 'ltc',
    currencyCode: 'PLN',
    amountOriginalCents: 10000,
    closeReason: 'Wymiana Zrealizowana',
  };

  const dmPrompt = buildReviewPromptDmPayload({
    guildName: 'Test Guild',
    ticket,
    exchangerId: '222222222222222222',
    exchangerLabel: 'ExchangerNick',
  });
  assert.equal(dmPrompt.embeds.length, 1);
  assert.equal(dmPrompt.components.length, 1);
  const btnJson = dmPrompt.components[0].toJSON().components[0];
  assert.equal(btnJson.custom_id, 'review:open:1581364923915698242:42');

  const modalJson = buildReviewModal('1581364923915698242', 42).toJSON();
  assert.equal(modalJson.custom_id, 'review:submit:1581364923915698242:42');
  assert.equal(modalJson.components.length, 4);

  const published = buildPublishedReviewPayload({
    ticket,
    authorUser: { id: '111111111111111111', username: 'KlientTest' },
    exchangerUser: { id: '222222222222222222', username: 'ExchangerTest' },
    exchangerId: '222222222222222222',
    speedRating: 5,
    flowRating: 4,
    executionRating: 5,
    comment: 'Super szybka wymiana!',
  });
  const cardStr = JSON.stringify(published.components[0].toJSON());
  assert.ok(cardStr.includes('⭐ Nowa opinia ⭐'));
  assert.equal(cardStr.includes('Ticket #7'), false);
  assert.ok(cardStr.includes('Twórca opinii'));
  assert.ok(cardStr.includes('Nick exchangera'));
  assert.ok(cardStr.includes('Czas realizacji'));
  assert.ok(cardStr.includes('Przebieg transakcji'));
  assert.ok(cardStr.includes('Realizacja wymiany'));
  assert.ok(cardStr.includes('Super szybka wymiana!'));

  // DB storage + duplicate prevention
  const db = new TicketDatabase(':memory:');
  try {
    const updatedCfg = db.updateGuildConfig('1581364923915698242', { reviewsChannelId: '333333333333333333' });
    assert.equal(updatedCfg.reviewsChannelId, '333333333333333333');

    const first = db.createTicketReview({
      guildId: '1581364923915698242',
      ticketId: 42,
      ticketNumber: 7,
      authorId: '111111111111111111',
      exchangerId: '222222222222222222',
      speedRating: 5,
      flowRating: 4,
      executionRating: 5,
      comment: 'Polecam!',
      messageId: '444444444444444444',
      channelId: '333333333333333333',
    });
    assert.ok(first);
    assert.equal(first.speedRating, 5);
    assert.equal(first.comment, 'Polecam!');

    const duplicate = db.createTicketReview({
      guildId: '1581364923915698242',
      ticketId: 42,
      ticketNumber: 7,
      authorId: '111111111111111111',
      exchangerId: '222222222222222222',
      speedRating: 1,
      flowRating: 1,
      executionRating: 1,
    });
    assert.equal(duplicate, null);
  } finally {
    db.close();
  }

  // ReviewsCounter formatting + message detection
  const {
    formatReviewsCounterChannelName,
    isCountableReviewMessage,
  } = require('../src/services/reviewsCounter');

  assert.equal(formatReviewsCounterChannelName('｜⭐・opinie', 0), '｜⭐・opinie→0');
  assert.equal(formatReviewsCounterChannelName('｜⭐・opinie→3', 4), '｜⭐・opinie→4');
  assert.equal(
    isCountableReviewMessage(
      { author: { id: '999', bot: true }, components: published.components },
      '999'
    ),
    true
  );
  assert.equal(
    isCountableReviewMessage(
      { author: { id: '111', bot: false }, content: 'hej', components: [] },
      '999'
    ),
    false
  );
});

test('Welcomer builds clean Components V2 card without images with member count and server name', () => {
  const { buildWelcomeCardPayload } = require('../src/services/ui');
  const payload = buildWelcomeCardPayload({
    user: { id: '555555555555555555', username: 'NowyGracz' },
    guild: { name: 'Moja Wymiana', memberCount: 43 },
  });
  const json = payload.components[0].toJSON();
  const str = JSON.stringify(json);
  assert.ok(str.includes('Witamy'));
  assert.ok(str.includes('<@555555555555555555>'));
  assert.ok(str.includes('Moja Wymiana'));
  assert.ok(str.includes('42'));
  assert.ok(str.includes('Mamy nadzieję'));
  // Explicit memberNumber override works
  const explicitPayload = buildWelcomeCardPayload({
    user: { id: '555555555555555555', username: 'NowyGracz' },
    guild: { name: 'Moja Wymiana', memberCount: 5 },
    memberNumber: 3,
  });
  assert.ok(JSON.stringify(explicitPayload.components[0].toJSON()).includes('**3** członkiem'));
  // Ensure no MediaGallery (type 12) images exist
  assert.equal(json.components.some((c) => c.type === 12), false);
});

test('Support ticket uses Zgłaszający + Oczekuje na moderatora and claims directly without raffle', async () => {
  const { RaffleManager } = require('../src/services/raffle');
  const { TicketDatabase } = require('../src/db/database');

  const supportSummary = buildTicketSummaryComponents({
    id: 10,
    ticketNumber: 5,
    creatorId: '111111111111111111',
    categoryType: 'support',
    subject: 'Problem z kontem',
    details: 'Potrzebuję pomocy moderatora',
    status: 'OPEN',
  });
  const supportJson = JSON.stringify(supportSummary[0].toJSON());
  assert.ok(supportJson.includes('**Zgłaszający:** <@111111111111111111>'));
  assert.equal(supportJson.includes('**Klient:**'), false);
  assert.ok(supportJson.includes('`Oczekuje na moderatora`'));
  assert.equal(supportJson.includes('`Oczekuje na wymieniającego`'), false);
  assert.ok(supportJson.includes('Zarządzaj ticketem...'));
  assert.equal(supportJson.includes('Ticket #5'), false);
  assert.equal(supportJson.includes('Oznacz jako zrealizowane'), false);

  const supportOptions = supportSummary[0]
    .toJSON()
    .components.filter((c) => c.type === 1)[0]
    .components[0].options.map((o) => o.value);
  assert.deepEqual(supportOptions, ['claim', 'add_user', 'notify', 'unclaim', 'close']);

  const exchangeSummary = buildTicketSummaryComponents({
    id: 11,
    ticketNumber: 6,
    creatorId: '111111111111111111',
    categoryType: 'exchange',
    fromMethod: 'blik',
    toMethod: 'paypal',
    currencyCode: 'PLN',
    amountOriginalCents: 5000,
    amountGrosze: 5000,
    status: 'OPEN',
  });
  const exchangeJson = JSON.stringify(exchangeSummary[0].toJSON());
  assert.ok(exchangeJson.includes('Ticket #6 — Wymiana'));
  assert.ok(exchangeJson.includes('**Klient:** <@111111111111111111>'));
  assert.ok(exchangeJson.includes('`Oczekuje na wymieniającego`'));
  assert.ok(exchangeJson.includes('Oznacz jako zrealizowane'));

  // RaffleManager must reject support tickets
  const raffle = new RaffleManager({ db: null, logger: console, onWinnerSelected: null });
  const raffleRes = await raffle.startRaffle({
    channel: null,
    ticket: { id: 10, categoryType: 'support', status: 'OPEN', claimedBy: null, creatorId: '111' },
    initiatorMember: { id: '222' },
    guildConfig: {},
  });
  assert.equal(raffleRes.ok, false);

  // TicketService.handleDirectClaim assigns support ticket immediately without raffle
  const db = new TicketDatabase(':memory:');
  try {
    db.getOrCreateGuildConfig('g1');
    const created = db.createTicket({
      guildId: 'g1',
      ticketNumber: 5,
      channelId: 'ch5',
      creatorId: '111',
      categoryType: 'support',
      subject: 'Pomoc',
      details: 'Opis problemu',
    });

    const sentMessages = [];
    const fakeChannel = {
      guild: {
        id: 'g1',
        roles: { everyone: { id: 'g1' }, cache: new Map() },
        emojis: { cache: new Map() },
      },
      permissionOverwrites: { edit: async () => {} },
      send: async (payload) => {
        sentMessages.push(payload);
        return { id: 'm2' };
      },
    };
    const modMember = {
      id: '222',
      guild: { id: 'g1', ownerId: '999' },
      permissions: { has: () => true },
      roles: { cache: new Map() },
    };
    const svc = new TicketService({
      client: { user: { id: 'bot1' } },
      db,
      logger: { warn: () => {}, error: () => {}, info: () => {} },
      locks: new KeyedLock(),
      raffleManager: raffle,
    });

    const claimRes = await svc.handleDirectClaim(
      { member: modMember, channel: fakeChannel },
      created,
      { sellerRoleId: null, adminRoleId: null }
    );
    assert.equal(claimRes.ok, true);

    const updated = db.getTicketById('g1', created.id);
    assert.equal(updated.status, 'CLAIMED');
    assert.equal(updated.claimedBy, '222');
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].flags, MessageFlags.IsComponentsV2);
    const claimedJson = JSON.stringify(sentMessages[0].components.map((c) => c.toJSON()));
    assert.ok(claimedJson.includes('**Ticket został przejęty przez:** <@222>'));
    assert.equal(claimedJson.includes('przejść do wymiany'), false);
    assert.equal(claimedJson.includes('<@222>.'), false);

    // Support tickets cannot be marked as completed via handleCompleteTransaction
    const compRes = await svc.handleCompleteTransaction(
      { member: modMember, user: { id: '222' }, channel: fakeChannel },
      updated,
      { sellerRoleId: null, adminRoleId: null }
    );
    assert.equal(compRes.ok, false);
  } finally {
    db.close();
  }
});

test('Legit Check channel strictly rejects +rep patterns unless user has a COMPLETED ticket awaiting vouch', async () => {
  const { TicketDatabase } = require('../src/db/database');
  const { TicketService } = require('../src/services/ticketService');
  const { KeyedLock } = require('../src/security/rateLimit');
  const { RaffleManager } = require('../src/services/raffle');

  const db = new TicketDatabase(':memory:');
  try {
    const guildId = '111111111111111111';
    const legitChannelId = '222222222222222222';
    const clientId = '333333333333333333';
    const sellerId = '444444444444444444';

    db.updateGuildConfig(guildId, { legitCheckChannelId: legitChannelId });

    const overwritesDeleted = [];
    const legitChannel = {
      id: legitChannelId,
      isTextBased: () => true,
      permissionOverwrites: {
        cache: new Map([[clientId, {}]]),
        delete: async (uid) => {
          overwritesDeleted.push(uid);
          legitChannel.permissionOverwrites.cache.delete(uid);
        },
      },
      messages: { fetch: async () => new Map() },
      send: async () => ({ id: 'sticky-msg' }),
    };
    const fakeGuild = {
      id: guildId,
      name: 'Test Guild',
      channels: {
        cache: new Map([[legitChannelId, legitChannel]]),
        fetch: async (id) => (id === legitChannelId ? legitChannel : null),
      },
      emojis: { cache: new Map() },
      roles: { everyone: { id: guildId }, cache: new Map() },
    };
    legitChannel.guild = fakeGuild;

    let recordedVouches = 0;
    const svc = new TicketService({
      client: { user: { id: '999999999999999999' }, users: { fetch: async () => null } },
      db,
      logger: { warn: () => {}, error: () => {}, info: () => {} },
      locks: new KeyedLock(),
      raffleManager: new RaffleManager({ db, logger: { warn: () => {}, error: () => {} } }),
      legitCounter: {
        recordVouch: async () => {
          recordedVouches += 1;
        },
      },
    });

    const validPattern = `+rep <@${sellerId}> wymiana 100.00 PLN BLIK na PAYPAL`;

    const makeMsg = (content, authorId = clientId) => {
      const state = { deleted: false, reactions: [], dms: [] };
      return {
        state,
        msg: {
          id: `msg-${Math.random()}`,
          guild: fakeGuild,
          channel: legitChannel,
          channelId: legitChannelId,
          content,
          webhookId: null,
          author: {
            id: authorId,
            bot: false,
            send: async (payload) => state.dms.push(payload),
          },
          delete: async () => {
            state.deleted = true;
          },
          react: async (emoji) => {
            state.reactions.push(emoji);
          },
        },
      };
    };

    // 1. No ticket at all -> even valid +rep pattern MUST be deleted (no reaction, no vouch count)
    const noTicket = makeMsg(validPattern);
    await svc.handleLegitCheckMessage(noTicket.msg);
    assert.equal(noTicket.state.deleted, true);
    assert.equal(noTicket.state.reactions.length, 0);
    assert.equal(recordedVouches, 0);
    assert.deepEqual(overwritesDeleted, [clientId]);

    // 2. Ticket exists but is OPEN (not realized) -> valid +rep pattern MUST be deleted
    const ticket = db.createTicket({
      guildId,
      ticketNumber: 1,
      channelId: '555555555555555555',
      creatorId: clientId,
      categoryType: 'exchange',
      fromMethod: 'blik',
      toMethod: 'paypal',
      currencyCode: 'PLN',
      amountOriginalCents: 10000,
      amountGrosze: 10000,
    });
    const openAttempt = makeMsg(validPattern);
    await svc.handleLegitCheckMessage(openAttempt.msg);
    assert.equal(openAttempt.state.deleted, true);
    assert.equal(openAttempt.state.reactions.length, 0);
    assert.equal(recordedVouches, 0);

    // 3. Ticket is CLAIMED (still not realized) -> valid +rep pattern MUST be deleted
    assert.equal(db.claimTicket(guildId, ticket.id, sellerId), true);
    const claimedAttempt = makeMsg(validPattern);
    await svc.handleLegitCheckMessage(claimedAttempt.msg);
    assert.equal(claimedAttempt.state.deleted, true);
    assert.equal(claimedAttempt.state.reactions.length, 0);
    assert.equal(recordedVouches, 0);
    // DB guard also blocks markVouchSent before COMPLETED
    assert.equal(db.markVouchSent(guildId, ticket.id), false);

    // 4. Ticket is COMPLETED -> exact +rep pattern IS accepted, reacted, counted, and ticket auto-closed
    assert.equal(db.completeTicket(guildId, ticket.id, sellerId), true);
    const completedAttempt = makeMsg(validPattern);
    await svc.handleLegitCheckMessage(completedAttempt.msg);
    assert.equal(completedAttempt.state.deleted, false);
    assert.equal(completedAttempt.state.reactions.length, 1);
    assert.equal(recordedVouches, 1);
    const closedTicket = db.getTicketById(guildId, ticket.id);
    assert.equal(closedTicket.vouchSent, true);
    assert.equal(closedTicket.status, 'CLOSED');

    // 5. After vouch / close -> sending +rep pattern again MUST be deleted
    const repeatAttempt = makeMsg(validPattern);
    await svc.handleLegitCheckMessage(repeatAttempt.msg);
    assert.equal(repeatAttempt.state.deleted, true);
    assert.equal(repeatAttempt.state.reactions.length, 0);
    assert.equal(recordedVouches, 1);
  } finally {
    db.close();
  }
});

test('Dedicated SupportTicketService is fully isolated from Exchange tickets (DB, roles, UI, claim, notify, close)', async () => {
  const { TicketDatabase } = require('../src/db/database');
  const { SupportTicketService } = require('../src/services/supportTicketService');
  const {
    isModerator,
    isSupportStaff,
    canActAsSupportClaimer,
    canCloseSupportTicket,
  } = require('../src/security/permissions');
  const {
    buildSupportSummaryComponents,
    buildSupportCloseReasonModal,
    buildSupportAddUserModal,
  } = require('../src/services/ui');

  // Modals use dedicated support:* custom IDs and support-only copy
  const createModal = buildCategoryModal('support').toJSON();
  assert.equal(createModal.custom_id, 'support:modal_create');
  const closeModal = buildSupportCloseReasonModal(9).toJSON();
  assert.equal(closeModal.custom_id, 'support:modal_close:9');
  assert.equal(JSON.stringify(closeModal).includes('Wymiana zrealizowana'), false);
  const addUserModal = buildSupportAddUserModal(9).toJSON();
  assert.equal(addUserModal.custom_id, 'support:modal_add_user:9');

  // Permissions: Admin + Moderator + Realizator allowed; plain user or limit-only user blocked
  const cfg = {
    sellerRoleId: '5001',
    supportRoleId: '6001',
    adminRoleId: '9001',
    supportLogChannelId: 'log_support',
    logChannelId: 'log_exchange',
  };
  const makeMember = (id, roleIds = []) => ({
    id,
    guild: { id: 'g1', ownerId: '9999' },
    permissions: { has: () => false },
    roles: { cache: new Map(roleIds.map((r) => [r, { id: r, name: r }])) },
  });
  const regularUser = makeMember('111', []);
  const limitOnly = makeMember('112', ['limit50']);
  const moderator = makeMember('222', ['6001']);
  const realizator = makeMember('333', ['5001']);
  const admin = makeMember('444', ['9001']);

  assert.equal(isModerator(moderator, cfg), true);
  assert.equal(isModerator(realizator, cfg), false);
  assert.equal(isSupportStaff(regularUser, cfg), false);
  assert.equal(isSupportStaff(limitOnly, cfg), false);
  assert.equal(isSupportStaff(moderator, cfg), true);
  assert.equal(isSupportStaff(realizator, cfg), true);
  assert.equal(isSupportStaff(admin, cfg), true);

  // Separate DB table, counters, quotas, and stats isolation
  const db = new TicketDatabase(':memory:');
  try {
    db.updateGuildConfig('g1', {
      sellerRoleId: '5001',
      supportRoleId: '6001',
      adminRoleId: '9001',
      supportLogChannelId: 'log_support',
      logChannelId: 'log_exchange',
    });

    const exNum = db.nextTicketNumber('g1');
    const supNum1 = db.nextSupportTicketNumber('g1');
    const supNum2 = db.nextSupportTicketNumber('g1');
    assert.equal(exNum, 1);
    assert.equal(supNum1, 1);
    assert.equal(supNum2, 2);

    const supTicket = db.createSupportTicket({
      guildId: 'g1',
      ticketNumber: supNum1,
      channelId: 'ch_sup_1',
      creatorId: '111',
      subject: 'Problem z przelewem',
      details: 'Potrzebuję pomocy administracji.',
    });
    assert.equal(supTicket.categoryType, 'support');
    assert.equal(db.countOpenSupportTicketsByCreator('g1', '111'), 1);
    // Does NOT consume exchange ticket quota or pollute exchange stats
    assert.equal(db.countOpenTicketsByCreator('g1', '111'), 0);
    assert.equal(db.getGuildStats('g1').totalTickets, 0);
    assert.equal(db.getSupportGuildStats('g1').totalSupport, 1);

    // Summary components use support:manage:<id> and have NO exchange options
    const summary = buildSupportSummaryComponents(supTicket);
    const summaryJson = JSON.stringify(summary[0].toJSON());
    assert.ok(summaryJson.includes('support:manage:'));
    assert.ok(summaryJson.includes('**Zgłaszający:** <@111>'));
    assert.ok(summaryJson.includes('`Oczekuje na moderatora`'));
    assert.equal(summaryJson.includes('Oznacz jako zrealizowane'), false);

    // Channel overwrites include Moderator + Realizator + Admin, NEVER limit roles
    const mockGuild = {
      id: 'g1',
      name: 'Test Server',
      roles: {
        everyone: { id: 'g1' },
        cache: new Map([
          ['g1', { id: 'g1', name: '@everyone', managed: false }],
          ['5001', { id: '5001', name: 'Realizator', managed: false }],
          ['6001', { id: '6001', name: 'Moderator', managed: false }],
          ['9001', { id: '9001', name: 'Admin', managed: false }],
          ['2020', { id: '2020', name: 'limit 20', managed: false }],
        ]),
      },
      emojis: { cache: new Map() },
      channels: { cache: new Map(), fetch: async () => null },
    };

    const svc = new SupportTicketService({
      client: { user: { id: 'bot1' }, users: { fetch: async () => null } },
      db,
      logger: { warn: () => {}, error: () => {}, info: () => {} },
      locks: new KeyedLock(),
    });

    const overwrites = svc.buildSupportChannelOverwrites(mockGuild, '111', cfg);
    const allowedIds = overwrites.filter((o) => o.allow).map((o) => o.id);
    assert.equal(allowedIds.includes('6001'), true); // Moderator
    assert.equal(allowedIds.includes('5001'), true); // Realizator
    assert.equal(allowedIds.includes('9001'), true); // Admin
    assert.equal(allowedIds.includes('2020'), false); // Limit role excluded

    // Claim by Moderator works directly, hides channel from other staff roles, blocks other staff from closing
    const editedOverwrites = new Map();
    const sentMessages = [];
    const fakeChannel = {
      id: 'ch_sup_1',
      guild: mockGuild,
      isTextBased: () => true,
      permissionOverwrites: {
        edit: async (id, perms) => editedOverwrites.set(id, perms),
        delete: async () => {},
      },
      send: async (payload) => {
        sentMessages.push(payload);
        return { id: 'msg_1' };
      },
      messages: { fetch: async () => new Map() },
      delete: async () => {},
    };

    const claimRes = await svc.handleSupportClaim(
      { member: moderator, channel: fakeChannel },
      supTicket,
      cfg
    );
    assert.equal(claimRes.ok, true);
    const claimed = db.getSupportTicketById('g1', supTicket.id);
    assert.equal(claimed.status, 'CLAIMED');
    assert.equal(claimed.claimedBy, '222');
    assert.equal(editedOverwrites.get('6001').ViewChannel, false);
    assert.equal(editedOverwrites.get('5001').ViewChannel, false);
    assert.equal(editedOverwrites.has('9001'), false); // Admin stays visible
    assert.equal(canActAsSupportClaimer(moderator, claimed, cfg), true);
    assert.equal(canActAsSupportClaimer(realizator, claimed, cfg), false);
    assert.equal(canCloseSupportTicket(realizator, claimed, cfg), false);
    assert.equal(canCloseSupportTicket(moderator, claimed, cfg), true);
    assert.equal(canCloseSupportTicket(admin, claimed, cfg), true);

    // Notify uses support wording ("moderatora"), never "wymieniającego"
    const notifyRes = await svc.handleSupportNotify(
      { user: { id: '111' }, member: regularUser, guild: mockGuild, channel: fakeChannel },
      claimed,
      cfg
    );
    assert.equal(notifyRes.ok, true);
    const notifyContent = sentMessages[sentMessages.length - 1].content;
    assert.ok(notifyContent.includes('oczekuje na odpowiedź moderatora'));

    // Close sends log to dedicated supportLogChannelId (not exchange logChannelId)
    const loggedSupport = [];
    mockGuild.channels.cache.set('log_support', {
      id: 'log_support',
      isTextBased: () => true,
      send: async (payload) => loggedSupport.push(payload),
    });

    const closeRes = await svc.handleSupportClose(
      {
        user: { id: '222', tag: 'Mod#0001' },
        member: moderator,
        guild: mockGuild,
        channel: fakeChannel,
      },
      claimed,
      cfg,
      'Wymiana Zrealizowana' // Even if someone types this, support NEVER triggers exchange review!
    );
    assert.equal(closeRes.ok, true);
    assert.equal(db.getSupportTicketById('g1', supTicket.id).status, 'CLOSED');
    assert.equal(loggedSupport.length, 1);
    const logEmbedJson = loggedSupport[0].embeds[0].toJSON();
    assert.ok(logEmbedJson.title.includes('Ticket Pomocy #1'));
    assert.equal(logEmbedJson.fields[0].name, 'Zgłaszający');
    assert.equal(logEmbedJson.fields[2].name, 'Obsługujący');
  } finally {
    db.close();
  }
});

test('Support ticket upgrades: dynamic claim/unclaim menu, issue_type modal, remove user, escalate, close+blacklist, custom icons, 1-ticket limit', async () => {
  const { TicketDatabase } = require('../src/db/database');
  const { SupportTicketService } = require('../src/services/supportTicketService');
  const {
    buildSupportCreateModal,
    buildSupportSummaryComponents,
    buildSupportRemoveUserModal,
    buildSupportCloseBlacklistModal,
  } = require('../src/services/ui');
  const { KeyedLock } = require('../src/security/rateLimit');

  const db = new TicketDatabase(':memory:');
  try {
    const cfg = db.updateGuildConfig('g2', {
      supportRoleId: '6001',
      sellerRoleId: '5001',
      adminRoleId: '9001',
      maxOpenTickets: 3, // Exchange limit is 3, support must still enforce 1!
    });

    const mkMember = (id, roleIds = [], isAdminPerm = false) => ({
      id,
      user: { id, bot: false, tag: `User#${id}` },
      guild: { id: 'g2', ownerId: 'owner1' },
      permissions: { has: () => isAdminPerm },
      roles: { cache: new Map(roleIds.map((r) => [r, { id: r, name: r, managed: false }])) },
    });

    const moderator = mkMember('mod1', ['6001'], false);
    const sellerOnly = mkMember('sel1', ['5001'], false);
    const admin = mkMember('adm1', ['9001'], true);
    const guest = mkMember('gst1', [], false);

    // 1. Modal has issue_type select menu + subject + details
    const createModalJson = JSON.stringify(buildSupportCreateModal().toJSON());
    assert.ok(createModalJson.includes('issue_type'));
    assert.ok(createModalJson.includes('exchange_issue'));
    assert.ok(createModalJson.includes('user_report'));
    assert.ok(JSON.stringify(buildSupportRemoveUserModal(7).toJSON()).includes('support:modal_remove_user:7'));
    assert.ok(JSON.stringify(buildSupportCloseBlacklistModal(7).toJSON()).includes('support:modal_close_blacklist:7'));

    // 2. Dynamic menu hides 'unclaim' before claim, hides 'claim' after claim, uses custom sup_* icons
    const emojiGuild = {
      emojis: {
        cache: new Map([
          ['1', { id: '1', name: 'sup_reporter', animated: false }],
          ['2', { id: '2', name: 'sup_topic', animated: false }],
          ['3', { id: '3', name: 'sup_details', animated: false }],
          ['4', { id: '4', name: 'sup_status', animated: false }],
          ['11', { id: '11', name: 'sup_status_loading', animated: true }],
          ['5', { id: '5', name: 'sup_category', animated: false }],
          ['6', { id: '6', name: 'sup_bell', animated: false }],
          ['7', { id: '7', name: 'sup_remove_user', animated: false }],
          ['8', { id: '8', name: 'sup_escalate', animated: false }],
          ['9', { id: '9', name: 'sup_close', animated: false }],
          ['10', { id: '10', name: 'sup_blacklist', animated: false }],
        ]),
      },
    };

    const openTicket = db.createSupportTicket({
      guildId: 'g2',
      ticketNumber: 1,
      channelId: 'ch_s1',
      creatorId: 'usr1',
      issueType: 'user_report',
      subject: 'Skarga',
      details: 'Opis zgłoszenia testowego',
    });

    const openJson = JSON.stringify(buildSupportSummaryComponents(openTicket, { guild: emojiGuild })[0].toJSON());
    assert.ok(openJson.includes('<:sup_reporter:1>'));
    assert.ok(openJson.includes('<:sup_topic:2>'));
    assert.ok(openJson.includes('<:sup_details:3>'));
    assert.ok(openJson.includes('<a:sup_status_loading:11>'));
    assert.equal(openJson.includes('<:sup_status:4>'), false);
    assert.ok(openJson.includes('<:sup_category:5>'));
    assert.ok(openJson.includes('Zgłoszenie użytkownika / realizatora'));
    assert.ok(openJson.includes('"value":"claim"'));
    assert.equal(openJson.includes('"value":"unclaim"'), false);
    assert.ok(openJson.includes('"value":"remove_user"'));
    assert.ok(openJson.includes('"value":"escalate"'));
    assert.ok(openJson.includes('"value":"close_blacklist"'));

    // After claiming: 'claim' MUST disappear, 'unclaim' MUST appear, status switches from animated spinner to green sup_status!
    db.claimSupportTicket('g2', openTicket.id, 'mod1');
    const claimedTicket = db.getSupportTicketById('g2', openTicket.id);
    const claimedJson = JSON.stringify(buildSupportSummaryComponents(claimedTicket, { guild: emojiGuild })[0].toJSON());
    assert.equal(claimedJson.includes('"value":"claim"'), false);
    assert.ok(claimedJson.includes('"value":"unclaim"'));
    assert.ok(claimedJson.includes('<:sup_status:4>'));
    assert.equal(claimedJson.includes('<a:sup_status_loading:11>'), false);

    // 3. Support service enforces 1 open support ticket per user even when maxOpenTickets=3
    const deletedOverwrites = [];
    const mockGuild = {
      id: 'g2',
      name: 'Test',
      ownerId: 'owner1',
      members: {
        me: { permissions: { has: () => true } },
        fetch: async (id) => {
          if (id === 'adm1') return admin;
          if (id === 'gst1') return guest;
          if (id === 'usr1') return mkMember('usr1', [], false);
          return null;
        },
      },
      roles: {
        everyone: { id: 'g2' },
        cache: new Map([
          ['g2', { id: 'g2', name: '@everyone', managed: false }],
          ['6001', { id: '6001', name: 'Moderator', managed: false }],
          ['5001', { id: '5001', name: 'Realizator', managed: false }],
          ['9001', { id: '9001', name: 'Admin', managed: false }],
        ]),
      },
      emojis: emojiGuild.emojis,
      channels: { cache: new Map(), fetch: async () => null },
    };

    const fakeChannel = {
      id: 'ch_s1',
      guild: mockGuild,
      isTextBased: () => true,
      permissionOverwrites: {
        edit: async () => {},
        delete: async (id) => deletedOverwrites.push(id),
      },
      send: async () => ({ id: 'm1' }),
      messages: { fetch: async () => new Map() },
      delete: async () => {},
    };

    const svc = new SupportTicketService({
      client: { user: { id: 'bot1' }, users: { fetch: async () => null } },
      db,
      logger: { warn: () => {}, error: () => {}, info: () => {} },
      locks: new KeyedLock(),
    });

    const secondAttempt = await svc.createSupportTicketFromModal({
      guild: mockGuild,
      user: { id: 'usr1', tag: 'Usr#1' },
      fields: {
        getStringSelectValues: () => ['general_question'],
        getTextInputValue: (k) => (k === 'subject' ? 'Drugi ticket' : 'Szczegoly drugiego ticketa'),
      },
    });
    assert.equal(secondAttempt.ok, false);
    assert.ok(secondAttempt.error.includes('1/1'));

    // 4. Remove user blocks creator/claimer/admin, succeeds for added guest
    const remCreator = await svc.handleSupportRemoveUser(
      { user: { id: 'mod1' }, member: moderator, guild: mockGuild, channel: fakeChannel },
      claimedTicket,
      cfg,
      { id: 'usr1', bot: false }
    );
    assert.equal(remCreator.ok, false);

    const remAdmin = await svc.handleSupportRemoveUser(
      { user: { id: 'mod1' }, member: moderator, guild: mockGuild, channel: fakeChannel },
      claimedTicket,
      cfg,
      { id: 'adm1', bot: false }
    );
    assert.equal(remAdmin.ok, false);

    const remGuest = await svc.handleSupportRemoveUser(
      { user: { id: 'mod1' }, member: moderator, guild: mockGuild, channel: fakeChannel },
      claimedTicket,
      cfg,
      { id: 'gst1', bot: false }
    );
    assert.equal(remGuest.ok, true);
    assert.ok(deletedOverwrites.includes('gst1'));

    // 5. Escalate clears claimer, sets escalatedAt, and brings back 'claim' option for Admin
    const escRes = await svc.handleSupportEscalate(
      { user: { id: 'mod1' }, member: moderator, guild: mockGuild, channel: fakeChannel },
      claimedTicket,
      cfg
    );
    assert.equal(escRes.ok, true);
    const escalated = db.getSupportTicketById('g2', openTicket.id);
    assert.equal(escalated.claimedBy, null);
    assert.ok(escalated.escalatedAt > 0);
    const escalatedJson = JSON.stringify(buildSupportSummaryComponents(escalated, { guild: emojiGuild })[0].toJSON());
    assert.ok(escalatedJson.includes('Przekazany do Administracji'));
    assert.ok(escalatedJson.includes('"value":"claim"'));

    // 6. Close + Blacklist blocks seller-only, succeeds for Moderator and blacklists creator
    const blDenied = await svc.handleSupportCloseAndBlacklist(
      { user: { id: 'sel1', tag: 'Sel#1' }, member: sellerOnly, guild: mockGuild, channel: fakeChannel },
      escalated,
      cfg,
      'Troll'
    );
    assert.equal(blDenied.ok, false);

    const blOk = await svc.handleSupportCloseAndBlacklist(
      { user: { id: 'mod1', tag: 'Mod#1' }, member: moderator, guild: mockGuild, channel: fakeChannel },
      escalated,
      cfg,
      'Troll-ticket'
    );
    assert.equal(blOk.ok, true);
    assert.equal(db.getSupportTicketById('g2', openTicket.id).status, 'CLOSED');
    const blEntry = db.getBlacklistEntry('g2', 'usr1');
    assert.ok(blEntry);
    assert.equal(blEntry.reason, 'Troll-ticket');
    assert.equal(typeof blEntry.expiresAt, 'number');
    const remainingMs = blEntry.expiresAt - Date.now();
    assert.ok(remainingMs > 9 * 60 * 1000 && remainingMs <= 10 * 60 * 1000 + 2000);

    // Expired blacklist entry auto-clears and returns null
    db.addBlacklist('g2', 'usr_exp', 'Stara blokada', 'mod1', { expiresAt: Date.now() - 1000 });
    assert.equal(db.getBlacklistEntry('g2', 'usr_exp'), null);
    assert.equal(db.listBlacklist('g2').some((r) => r.userId === 'usr_exp'), false);
  } finally {
    db.close();
  }
});

test('Auto-routing routes exchange tickets across all 7 PLN tiers ((0-20)..(1000+) PLN) and support tickets to Pomoc', () => {
  const { ChannelType } = require('discord.js');
  const { TicketService } = require('../src/services/ticketService');
  const { SupportTicketService } = require('../src/services/supportTicketService');
  const { parsePriceTierCategoryName } = require('../src/services/serverSetup');

  assert.deepEqual(parsePriceTierCategoryName('(0-20) PLN'), { min: 0, max: 20 });
  assert.deepEqual(parsePriceTierCategoryName('(20-50) PLN'), { min: 20, max: 50 });
  assert.deepEqual(parsePriceTierCategoryName('(50-100) PLN'), { min: 50, max: 100 });
  assert.deepEqual(parsePriceTierCategoryName('(100-200) PLN'), { min: 100, max: 200 });
  assert.deepEqual(parsePriceTierCategoryName('(200-500) PLN'), { min: 200, max: 500 });
  assert.deepEqual(parsePriceTierCategoryName('(500-1000) PLN'), { min: 500, max: 1000 });
  assert.deepEqual(parsePriceTierCategoryName('(1000+) PLN'), { min: 1000, max: Infinity });
  assert.deepEqual(parsePriceTierCategoryName('$ | Wymiana (0→20)'), { min: 0, max: 20 });
  assert.deepEqual(parsePriceTierCategoryName('$ | Wymiana (200+)'), { min: 200, max: Infinity });
  assert.equal(parsePriceTierCategoryName('× 🎫・TICKET'), null);
  assert.equal(parsePriceTierCategoryName('ADMINISTRACJA'), null);

  const mockGuild = {
    id: '1581364923915698242',
    channels: {
      cache: new Map([
        ['cat_0_20', { id: 'cat_0_20', type: ChannelType.GuildCategory, name: '(0-20) PLN' }],
        ['cat_20_50', { id: 'cat_20_50', type: ChannelType.GuildCategory, name: '(20-50) PLN' }],
        ['cat_50_100', { id: 'cat_50_100', type: ChannelType.GuildCategory, name: '(50-100) PLN' }],
        ['cat_100_200', { id: 'cat_100_200', type: ChannelType.GuildCategory, name: '(100-200) PLN' }],
        ['cat_200_500', { id: 'cat_200_500', type: ChannelType.GuildCategory, name: '(200-500) PLN' }],
        ['cat_500_1000', { id: 'cat_500_1000', type: ChannelType.GuildCategory, name: '(500-1000) PLN' }],
        ['cat_1000_plus', { id: 'cat_1000_plus', type: ChannelType.GuildCategory, name: '(1000+) PLN' }],
        ['cat_pomoc', { id: 'cat_pomoc', type: ChannelType.GuildCategory, name: '❓ | Pomoc' }],
        ['cat_ticket', { id: 'cat_ticket', type: ChannelType.GuildCategory, name: '× 🎫・TICKET' }],
      ]),
    },
  };

  const ticketSvc = new TicketService({
    client: { user: { id: 'bot1' } },
    db: {},
    logger: { warn: () => {}, error: () => {}, info: () => {} },
    locks: {},
    raffleManager: {},
  });
  const supportSvc = new SupportTicketService({
    client: { user: { id: 'bot1' } },
    db: {},
    logger: { warn: () => {}, error: () => {}, info: () => {} },
    locks: {},
  });

  // Even when guildConfig has NO category IDs saved (all null), auto-discovery routes every tier accurately!
  const emptyCfg = {};
  assert.equal(ticketSvc.resolveTargetCategoryId(mockGuild, emptyCfg, 'exchange', 1000), 'cat_0_20');
  assert.equal(ticketSvc.resolveTargetCategoryId(mockGuild, emptyCfg, 'exchange', 2000), 'cat_0_20');
  assert.equal(ticketSvc.resolveTargetCategoryId(mockGuild, emptyCfg, 'exchange', 2001), 'cat_20_50');
  assert.equal(ticketSvc.resolveTargetCategoryId(mockGuild, emptyCfg, 'exchange', 5000), 'cat_20_50');
  assert.equal(ticketSvc.resolveTargetCategoryId(mockGuild, emptyCfg, 'exchange', 5001), 'cat_50_100');
  assert.equal(ticketSvc.resolveTargetCategoryId(mockGuild, emptyCfg, 'exchange', 10000), 'cat_50_100');
  assert.equal(ticketSvc.resolveTargetCategoryId(mockGuild, emptyCfg, 'exchange', 10001), 'cat_100_200');
  assert.equal(ticketSvc.resolveTargetCategoryId(mockGuild, emptyCfg, 'exchange', 20000), 'cat_100_200');
  assert.equal(ticketSvc.resolveTargetCategoryId(mockGuild, emptyCfg, 'exchange', 20001), 'cat_200_500');
  assert.equal(ticketSvc.resolveTargetCategoryId(mockGuild, emptyCfg, 'exchange', 50000), 'cat_200_500');
  assert.equal(ticketSvc.resolveTargetCategoryId(mockGuild, emptyCfg, 'exchange', 50001), 'cat_500_1000');
  assert.equal(ticketSvc.resolveTargetCategoryId(mockGuild, emptyCfg, 'exchange', 100000), 'cat_500_1000');
  assert.equal(ticketSvc.resolveTargetCategoryId(mockGuild, emptyCfg, 'exchange', 100001), 'cat_1000_plus');
  assert.equal(ticketSvc.resolveTargetCategoryId(mockGuild, emptyCfg, 'exchange', 250000), 'cat_1000_plus');
  assert.equal(supportSvc.resolveSupportCategoryId(mockGuild, emptyCfg), 'cat_pomoc');
});

test('LegitCheckCounter updates channel name with →count and persists rename timestamps in DB', async () => {
  const { PermissionFlagsBits } = require('discord.js');
  const { TicketDatabase } = require('../src/db/database');
  const { LegitCheckCounter } = require('../src/services/legitCounter');

  const db = new TicketDatabase(':memory:');
  try {
    const guildId = '111111111111111111';
    const chanId = '222222222222222222';
    db.updateGuildConfig(guildId, { legitCheckChannelId: chanId });

    const renamedTo = [];
    const fakeChannel = {
      id: chanId,
      name: '│✅・legitˑcheck→4',
      isTextBased: () => true,
      setName: async (newName) => {
        fakeChannel.name = newName;
        renamedTo.push(newName);
      },
      messages: {
        fetch: async () => {
          const map = new Map([
            ['m1', { id: 'm1', author: { bot: false }, webhookId: null, content: '+rep <@1449759870462066782> wymiana 150.00 PLN BLIK na PSC' }],
            ['m2', { id: 'm2', author: { bot: false }, webhookId: null, content: '+rep <@1449759870462066782> wymiana 70.00 PLN BLIK na SOL' }],
            ['m3', { id: 'm3', author: { bot: false }, webhookId: null, content: '+rep <@1449759870462066782> wymiana 100.00 PLN BLIK na LTC' }],
            ['m4', { id: 'm4', author: { bot: false }, webhookId: null, content: '+rep <@1449759870462066782> wymiana 30.00 PLN BLIK na LTC' }],
            ['m5', { id: 'm5', author: { bot: false }, webhookId: null, content: '+rep <@1397165578648551576> wymiana 67.00 PLN BLIK na LTC' }],
            ['m6', { id: 'm6', author: { bot: false }, webhookId: null, content: 'random invalid msg' }],
          ]);
          map.last = () => map.get('m6');
          return map;
        },
      },
    };
    const fakeGuild = {
      id: guildId,
      channels: {
        cache: new Map([[chanId, fakeChannel]]),
        fetch: async () => fakeChannel,
      },
      members: {
        me: {
          permissionsIn: () => ({ has: (bit) => bit === PermissionFlagsBits.ManageChannels }),
        },
      },
    };
    fakeChannel.guild = fakeGuild;

    const counter = new LegitCheckCounter({
      db,
      logger: { warn: () => {}, info: () => {} },
    });
    try {
      const count = await counter.syncGuild(fakeGuild, fakeChannel, { updateSticky: false });
      assert.equal(count, 5);
      await counter.applyRename(fakeGuild, chanId);
      assert.deepEqual(renamedTo, ['│✅・legitˑcheck→5']);
      assert.equal(fakeChannel.name, '│✅・legitˑcheck→5');

      // Persisted rename timestamps survive restart
      const persisted = JSON.parse(db.getMeta(`legit_rename_ts:${guildId}`));
      assert.equal(Array.isArray(persisted), true);
      assert.equal(persisted.length, 1);
    } finally {
      counter.shutdown();
    }
  } finally {
    db.close();
  }
});

test('EphemeralReplyTracker deletes panel confirmation immediately on ticket close and auto-cleans before token expiry', async () => {
  const { EphemeralReplyTracker } = require('../src/services/ephemeralTracker');
  const tracker = new EphemeralReplyTracker({ autoCleanupMs: 50 });

  let deletedCount = 0;
  tracker.track('support:10', {
    deleteReply: async () => {
      deletedCount += 1;
    },
  });

  const ok = await tracker.dismiss('support:10');
  assert.equal(ok, true);
  assert.equal(deletedCount, 1);

  // Second dismiss is a safe no-op
  assert.equal(await tracker.dismiss('support:10'), false);

  // Fallback to editReply if deleteReply fails with non-expiry error
  let editedPayload = null;
  tracker.track('support:11', {
    deleteReply: async () => {
      throw new Error('Cannot delete');
    },
    editReply: async (payload) => {
      editedPayload = payload;
    },
  });
  const okFallback = await tracker.dismiss('support:11');
  assert.equal(okFallback, true);
  assert.ok(editedPayload?.content?.includes('zamknięty'));

  // Auto-cleanup timer fires automatically
  let autoDeleted = 0;
  tracker.track('exchange:20', {
    deleteReply: async () => {
      autoDeleted += 1;
    },
  });
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(autoDeleted, 1);

  tracker.clearAll();
});

test('Review DM prompt is sent on handleCompleteTransaction, deduplicated, and allowed for COMPLETED tickets', async () => {
  const { TicketDatabase } = require('../src/db/database');
  const { TicketService } = require('../src/services/ticketService');
  const { KeyedLock } = require('../src/security/rateLimit');
  const { RaffleManager } = require('../src/services/raffle');
  const { isTicketEligibleForReview } = require('../src/services/ui');

  assert.equal(isTicketEligibleForReview({ categoryType: 'exchange', status: 'OPEN', completedAt: null }), false);
  assert.equal(isTicketEligibleForReview({ categoryType: 'exchange', status: 'CLAIMED', completedAt: null }), false);
  assert.equal(isTicketEligibleForReview({ categoryType: 'exchange', status: 'COMPLETED', completedAt: 123 }), true);
  assert.equal(
    isTicketEligibleForReview({
      categoryType: 'exchange',
      status: 'CLOSED',
      completedAt: 123,
      closeReason: 'Legit Check wystawiony ręcznie na #legit-check',
    }),
    true
  );
  assert.equal(
    isTicketEligibleForReview({
      categoryType: 'exchange',
      status: 'CLOSED',
      completedAt: null,
      closeReason: 'Wymiana Zrealizowana',
    }),
    true
  );
  assert.equal(
    isTicketEligibleForReview({
      categoryType: 'support',
      status: 'CLOSED',
      completedAt: 123,
      closeReason: 'Wymiana Zrealizowana',
    }),
    false
  );

  const db = new TicketDatabase(':memory:');
  try {
    const guildId = '111111111111111111';
    const clientId = '333333333333333333';
    const sellerId = '444444444444444444';
    const sellerRoleId = '888888888888888888';
    const cfg = db.updateGuildConfig(guildId, { sellerRoleId });

    const ticket = db.createTicket({
      guildId,
      ticketNumber: 1,
      channelId: '555555555555555555',
      creatorId: clientId,
      categoryType: 'exchange',
      fromMethod: 'blik',
      toMethod: 'ltc',
      currencyCode: 'PLN',
      amountOriginalCents: 10000,
      amountGrosze: 10000,
    });
    assert.equal(db.claimTicket(guildId, ticket.id, sellerId), true);
    const claimed = db.getTicketById(guildId, ticket.id);

    const sentDms = [];
    const fakeGuild = {
      id: guildId,
      name: 'Hanza Exchange',
      ownerId: '999999999999999999',
      channels: { cache: new Map(), fetch: async () => null },
      emojis: { cache: new Map() },
      roles: { everyone: { id: guildId }, cache: new Map() },
    };
    const fakeChannel = {
      id: '555555555555555555',
      guild: fakeGuild,
      messages: { fetch: async () => null },
      send: async () => ({ id: 'msg1' }),
    };
    const svc = new TicketService({
      client: {
        user: { id: '999999999999999999' },
        users: {
          fetch: async (uid) => {
            if (uid === clientId) {
              return {
                id: clientId,
                username: 'Client',
                send: async (payload) => {
                  sentDms.push(payload);
                  return { id: 'dm1' };
                },
              };
            }
            return { id: uid, username: 'Exchanger', globalName: 'Exchanger' };
          },
        },
      },
      db,
      logger: { warn: () => {}, error: () => {}, info: () => {} },
      locks: new KeyedLock(),
      raffleManager: new RaffleManager({ db, logger: { warn: () => {}, error: () => {} } }),
    });

    const sellerMember = {
      id: sellerId,
      guild: fakeGuild,
      permissions: { has: () => false },
      roles: { cache: new Map([[sellerRoleId, { id: sellerRoleId, name: 'Realizator' }]]) },
    };

    const res = await svc.handleCompleteTransaction(
      {
        guild: fakeGuild,
        channel: fakeChannel,
        member: sellerMember,
        user: { id: sellerId, username: 'Exchanger', globalName: 'Exchanger' },
      },
      claimed,
      cfg
    );
    assert.equal(res.ok, true);
    assert.equal(sentDms.length, 1);
    const btnId = sentDms[0].components[0].toJSON().components[0].custom_id;
    assert.equal(btnId, `review:open:${guildId}:${ticket.id}`);

    // Calling sendReviewPromptToClient again for the same ticket is deduplicated (no 2nd DM)
    const updated = db.getTicketById(guildId, ticket.id);
    const second = await svc.sendReviewPromptToClient(fakeGuild, updated);
    assert.equal(second.ok, false);
    assert.equal(second.reason, 'already_sent');
    assert.equal(sentDms.length, 1);
  } finally {
    db.close();
  }
});

test('Auto-vouch (Wystaw automatycznie) adds :success: reaction to the webhook message on #legit-check', async () => {
  const { PermissionFlagsBits } = require('discord.js');
  const { TicketDatabase } = require('../src/db/database');
  const { TicketService } = require('../src/services/ticketService');
  const { KeyedLock } = require('../src/security/rateLimit');
  const { RaffleManager } = require('../src/services/raffle');

  const db = new TicketDatabase(':memory:');
  try {
    const guildId = '111111111111111111';
    const legitChannelId = '222222222222222222';
    const clientId = '333333333333333333';
    const sellerId = '444444444444444444';
    const cfg = db.updateGuildConfig(guildId, { legitCheckChannelId: legitChannelId });

    const ticket = db.createTicket({
      guildId,
      ticketNumber: 1,
      channelId: '555555555555555555',
      creatorId: clientId,
      categoryType: 'exchange',
      fromMethod: 'blik',
      toMethod: 'ltc',
      currencyCode: 'PLN',
      amountOriginalCents: 1500,
      amountGrosze: 1500,
    });
    assert.equal(db.claimTicket(guildId, ticket.id, sellerId), true);
    assert.equal(db.completeTicket(guildId, ticket.id, sellerId), true);
    const completed = db.getTicketById(guildId, ticket.id);

    const reactions = [];
    const legitChannel = {
      id: legitChannelId,
      isTextBased: () => true,
      fetchWebhooks: async () => [
        {
          owner: { id: '999999999999999999' },
          send: async () => ({
            id: 'wh-msg-1',
            react: async (emoji) => reactions.push(emoji),
          }),
        },
      ],
      messages: { fetch: async () => new Map() },
      send: async () => ({ id: 'sticky-2' }),
      permissionOverwrites: { cache: new Map(), delete: async () => {} },
    };
    const fakeGuild = {
      id: guildId,
      name: 'Hanza Exchange',
      channels: {
        cache: new Map([[legitChannelId, legitChannel]]),
        fetch: async (id) => (id === legitChannelId ? legitChannel : null),
      },
      members: {
        me: {
          permissionsIn: () => ({ has: (bit) => bit === PermissionFlagsBits.ManageWebhooks }),
        },
      },
      emojis: {
        cache: new Map([['1581722583483682868', { id: '1581722583483682868', name: 'success', animated: false }]]),
      },
      roles: { everyone: { id: guildId }, cache: new Map() },
    };
    legitChannel.guild = fakeGuild;

    const svc = new TicketService({
      client: { user: { id: '999999999999999999' }, users: { fetch: async () => null } },
      db,
      logger: { warn: () => {}, error: () => {}, info: () => {} },
      locks: new KeyedLock(),
      raffleManager: new RaffleManager({ db, logger: { warn: () => {}, error: () => {} } }),
      legitCounter: { recordVouch: async () => 8 },
    });

    const res = await svc.handleAutoVouch(
      {
        guild: fakeGuild,
        user: {
          id: clientId,
          username: 'Klient',
          globalName: 'Klient',
          displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png',
        },
        member: { displayName: 'Klient' },
        message: { edit: async () => {} },
      },
      completed,
      cfg
    );

    assert.equal(res.ok, true);
    assert.deepEqual(reactions, ['1581722583483682868']);
  } finally {
    db.close();
  }
});

test('WorkerPool runs parallel tasks and offloads HTML transcripts safely on worker threads', async () => {
  const { WorkerPool } = require('../src/services/workerPool');
  const { generateTranscriptAttachment } = require('../src/services/transcript');

  const pool = new WorkerPool({ size: 2 });
  try {
    const [p1, p2, metrics] = await Promise.all([
      pool.ping(),
      pool.ping(),
      pool.run('compute_order_metrics', {
        orders: [
          { status: 'OPEN', fromMethod: 'blik', toMethod: 'ltc', amountGrosze: 5000, completedAt: null },
          { status: 'CLOSED', fromMethod: 'blik', toMethod: 'ltc', amountGrosze: 10000, completedAt: Date.now() },
        ],
      }),
    ]);

    assert.equal(p1.ok, true);
    assert.equal(p2.ok, true);
    assert.equal(metrics.total, 2);
    assert.equal(metrics.completedVolumeGrosze, 10000);
    assert.equal(metrics.topPairs[0].pair, 'blik->ltc');

    // Offload HTML transcript generation to worker thread with XSS payload
    const fakeMessages = new Map([
      [
        'm1',
        {
          id: 'm1',
          author: { id: '111', username: '<b>Evil</b>', tag: '<b>Evil</b>#0001', bot: false },
          createdTimestamp: Date.now(),
          content: '<script>alert("xss")</script> hello',
          attachments: new Map(),
          embeds: [],
        },
      ],
    ]);
    fakeMessages.last = () => fakeMessages.get('m1');
    const fakeChannel = {
      guild: { name: 'Hanza Exchange' },
      messages: { fetch: async () => fakeMessages },
    };
    const att = await generateTranscriptAttachment(
      fakeChannel,
      {
        ticketNumber: 99,
        guildId: '111',
        creatorId: '222',
        categoryType: 'exchange',
        fromMethod: 'blik',
        toMethod: 'ltc',
        currencyCode: 'PLN',
        amountOriginalCents: 10000,
        amountGrosze: 10000,
      },
      { workerPool: pool }
    );
    const html = att.attachment.toString('utf8');
    assert.ok(html.includes('Content-Security-Policy'));
    assert.equal(html.includes('<script>alert("xss")</script>'), false);
    assert.ok(html.includes('&lt;script&gt;'));

    const stats = pool.getStats();
    assert.equal(stats.poolSize, 2);
    assert.equal(stats.aliveWorkers, 2);
    assert.ok(stats.completedTasks >= 4);
  } finally {
    await pool.shutdown();
  }
});

test('Safety Checks evaluate transaction risk, build alerts, and audit guild + SQLite + WorkerPool', async () => {
  const { ChannelType, PermissionFlagsBits } = require('discord.js');
  const { TicketDatabase } = require('../src/db/database');
  const { WorkerPool } = require('../src/services/workerPool');
  const {
    evaluateTicketSafety,
    buildTicketSafetyAlertPayload,
    runGuildSafetyAudit,
  } = require('../src/services/safetyChecks');

  const db = new TicketDatabase(':memory:');
  const pool = new WorkerPool({ size: 2 });
  try {
    const guildId = '111111111111111111';
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    // 1. Trusted old user + small exchange -> LOW risk
    const low = evaluateTicketSafety({
      db,
      guildId,
      user: { id: '222', createdTimestamp: now - 365 * dayMs },
      amountPlnGrosze: 5000,
      fromMethod: 'blik',
      toMethod: 'ltc',
      now,
    });
    assert.equal(low.riskLevel, 'LOW');
    assert.equal(low.warnings.length, 0);

    // 2. Brand new account (< 7 days) + high amount (1500 PLN) + psc_no_receipt -> HIGH risk
    const high = evaluateTicketSafety({
      db,
      guildId,
      user: { id: '333', createdTimestamp: now - 2 * dayMs },
      amountPlnGrosze: 150000,
      fromMethod: 'psc_no_receipt',
      toMethod: 'ltc',
      now,
    });
    assert.equal(high.riskLevel, 'HIGH');
    assert.ok(high.warnings.some((w) => w.code === 'NEW_ACCOUNT_CRITICAL'));
    assert.ok(high.warnings.some((w) => w.code === 'HIGH_VALUE_EXCHANGE'));
    assert.ok(high.warnings.some((w) => w.code === 'PSC_NO_RECEIPT'));

    const alertPayload = buildTicketSafetyAlertPayload(high, null);
    const alertJson = JSON.stringify(alertPayload.components[0].toJSON());
    assert.ok(alertJson.includes('Safety Check'));
    assert.ok(alertJson.includes('WYSOKIE RYZYKO'));

    // 3. System audit checks SQLite integrity and live WorkerPool ping
    const fakeGuild = {
      id: guildId,
      roles: { everyone: { id: guildId }, cache: new Map() },
      channels: {
        cache: new Map([
          ['c1', { id: 'c1', type: ChannelType.GuildCategory, name: '(0-20) PLN' }],
          ['c2', { id: 'c2', type: ChannelType.GuildCategory, name: '(20-50) PLN' }],
          ['c3', { id: 'c3', type: ChannelType.GuildCategory, name: '(50-100) PLN' }],
          ['c4', { id: 'c4', type: ChannelType.GuildCategory, name: '(100-200) PLN' }],
          ['c5', { id: 'c5', type: ChannelType.GuildCategory, name: '(200-500) PLN' }],
          ['c6', { id: 'c6', type: ChannelType.GuildCategory, name: '(500-1000) PLN' }],
          ['c7', { id: 'c7', type: ChannelType.GuildCategory, name: '(1000+) PLN' }],
          ['c8', { id: 'c8', type: ChannelType.GuildCategory, name: '❓ | Pomoc' }],
        ]),
        fetch: async () => null,
      },
      members: {
        me: {
          permissions: { has: () => true },
          permissionsIn: () => ({ has: () => true }),
        },
      },
    };
    const audit = await runGuildSafetyAudit({
      guild: fakeGuild,
      db,
      workerPool: pool,
      client: { ws: { ping: 42 } },
    });
    const dbCheck = audit.checks.find((c) => c.name.includes('SQLite'));
    const poolCheck = audit.checks.find((c) => c.name.includes('Worker Threads'));
    const tiersCheck = audit.checks.find((c) => c.name.includes('7 progów'));
    assert.equal(dbCheck?.status, 'PASS');
    assert.equal(poolCheck?.status, 'PASS');
    assert.equal(tiersCheck?.status, 'PASS');
  } finally {
    await pool.shutdown();
    db.close();
  }
});

test('Orders DB queries, status filters, summary stats, and slash command registry (10 commands)', () => {
  const { TicketDatabase } = require('../src/db/database');
  const { commandsList, commandsMap } = require('../src/commands');
  const { formatOrderCode } = require('../src/commands/orders');

  assert.equal(commandsList.length, 10);
  assert.equal(commandsMap.has('orders'), true);
  assert.equal(commandsMap.has('safetycheck'), true);
  assert.equal(formatOrderCode(5), 'ORD-0005');

  const db = new TicketDatabase(':memory:');
  try {
    const g1 = '111111111111111111';
    const t1 = db.createTicket({
      guildId: g1,
      ticketNumber: db.nextTicketNumber(g1),
      channelId: 'ch1',
      creatorId: 'u1',
      categoryType: 'exchange',
      fromMethod: 'blik',
      toMethod: 'ltc',
      currencyCode: 'PLN',
      amountOriginalCents: 5000,
      amountGrosze: 5000,
    });
    const t2 = db.createTicket({
      guildId: g1,
      ticketNumber: db.nextTicketNumber(g1),
      channelId: 'ch2',
      creatorId: 'u2',
      categoryType: 'exchange',
      fromMethod: 'blik',
      toMethod: 'sol',
      currencyCode: 'PLN',
      amountOriginalCents: 12000,
      amountGrosze: 12000,
    });
    db.claimTicket(g1, t2.id, 'seller1');
    db.completeTicket(g1, t2.id, 'seller1');

    const queue = db.listOrders(g1, { status: 'QUEUE' });
    assert.equal(queue.total, 1);
    assert.equal(queue.items[0].id, t1.id);

    const bySeller = db.listOrders(g1, { claimerId: 'seller1' });
    assert.equal(bySeller.total, 1);
    assert.equal(bySeller.items[0].id, t2.id);

    const byNum = db.getOrderByNumber(g1, 2);
    assert.equal(byNum?.id, t2.id);

    const summary = db.getOrdersSummary(g1);
    assert.equal(summary.totalOrders, 2);
    assert.equal(summary.openCount, 1);
    assert.equal(summary.completedCount, 1);
    assert.equal(summary.pendingVouchCount, 1);
    assert.equal(summary.completedVolumeGrosze, 12000);
  } finally {
    db.close();
  }
});

test('Seller wallets DB, crypto validators, snowy-blue claimed ticket card, and src/branding assets', () => {
  const fs = require('node:fs');
  const { COLORS } = require('../config/defaults');
  const { TicketDatabase } = require('../src/db/database');
  const {
    isValidBitcoinAddress,
    isValidEthereumAddress,
    isValidSolanaAddress,
    validateSellerPaymentValue,
  } = require('../src/security/sanitize');
  const {
    buildTicketClaimedPayload,
    buildTicketPanelPayload,
    DEFAULT_AVATAR_PATH,
    DEFAULT_BANNER_PATH,
  } = require('../src/services/ui');

  // 1. Branding files live in src/branding (not root assets/)
  assert.ok(DEFAULT_BANNER_PATH.includes('branding'));
  assert.ok(DEFAULT_AVATAR_PATH.includes('branding'));
  assert.equal(fs.existsSync(DEFAULT_BANNER_PATH), true);
  assert.equal(fs.existsSync(DEFAULT_AVATAR_PATH), true);
  const panel = buildTicketPanelPayload({}, null);
  assert.equal(panel.files.length, 1);

  // 2. Validators
  assert.equal(isValidBitcoinAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'), true);
  assert.equal(isValidBitcoinAddress('not-a-btc-address'), false);
  assert.equal(isValidEthereumAddress('0x71C7656EC7ab88b098defB751B7401B5f6d8976F'), true);
  assert.equal(isValidEthereumAddress('0x1234'), false);
  assert.equal(isValidSolanaAddress('7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU'), true);
  assert.equal(isValidSolanaAddress('short'), false);
  assert.equal(validateSellerPaymentValue('btc', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4').ok, true);
  assert.equal(validateSellerPaymentValue('btc', 'ltc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh').ok, false);
  assert.equal(validateSellerPaymentValue('blik', '+48 500 123 456').ok, true);
  assert.equal(validateSellerPaymentValue('blik', '@everyone hack').ok, false);

  // 3. DB wallet storage & LTC sync with /newseller
  const db = new TicketDatabase(':memory:');
  try {
    const g1 = '111111111111111111';
    const sellerId = '222222222222222222';
    db.upsertSeller(g1, sellerId, {
      ltcAddress: 'ltc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh',
      limitGrosze: 50000,
      addedBy: '999999999999999999',
    });

    const initialWallets = db.getSellerWallets(g1, sellerId);
    assert.equal(initialWallets.ltc, 'ltc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh');
    assert.equal(initialWallets.btc, undefined);

    // 4. Claimed ticket card: BTC -> LTC when seller ONLY has LTC -> missing Bitcoin wallet warning + snowy-blue accent
    const btcTicket = {
      creatorId: '333333333333333333',
      categoryType: 'exchange',
      fromMethod: 'btc',
      toMethod: 'ltc',
    };
    const missingBtcPayload = buildTicketClaimedPayload({
      ticket: btcTicket,
      winnerId: sellerId,
      sellerWallets: initialWallets,
    });
    const missingJson = JSON.stringify(missingBtcPayload.components.map((c) => c.toJSON()));
    const containerJson = missingBtcPayload.components[1].toJSON();
    assert.equal(containerJson.accent_color, COLORS.SNOW_BLUE);
    assert.equal(COLORS.SNOW_BLUE, 0xa5d8ff);
    assert.ok(missingJson.includes('nie ma dodanego portfela'));
    assert.ok(missingJson.includes('Bitcoin (BTC)'));
    assert.equal(missingJson.includes('Realizator poda'), false);

    // 5. After adding BTC wallet via /seller portfel-ustaw -> shows the BTC wallet address
    db.setSellerWallet(g1, sellerId, 'btc', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', sellerId);
    const updatedWallets = db.getSellerWallets(g1, sellerId);
    const withBtcPayload = buildTicketClaimedPayload({
      ticket: btcTicket,
      winnerId: sellerId,
      sellerWallets: updatedWallets,
    });
    const withBtcJson = JSON.stringify(withBtcPayload.components.map((c) => c.toJSON()));
    assert.ok(withBtcJson.includes('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'));
    assert.ok(!withBtcJson.includes('nie ma dodanego portfela'));

    // 6. Code-based method (KOD BLIK -> PSC) doesn't warn about missing wallet
    const kodBlikPayload = buildTicketClaimedPayload({
      ticket: { creatorId: '333333333333333333', categoryType: 'exchange', fromMethod: 'kod_blik', toMethod: 'psc' },
      winnerId: sellerId,
      sellerWallets: updatedWallets,
    });
    const kodBlikJson = JSON.stringify(kodBlikPayload.components.map((c) => c.toJSON()));
    assert.ok(kodBlikJson.includes('nie wymaga adresu portfela'));

    // 7. Delete wallet & remove seller cleanup
    assert.equal(db.deleteSellerWallet(g1, sellerId, 'btc'), true);
    assert.equal(db.getSellerWallets(g1, sellerId).btc, undefined);
    assert.equal(db.removeSeller(g1, sellerId), true);
    assert.deepEqual(db.getSellerWallets(g1, sellerId), {});
  } finally {
    db.close();
  }
});

test('Fixed Realizator and Customer role IDs default in guild config and Customer role is auto-granted on completed exchange', async () => {
  const { PermissionFlagsBits } = require('discord.js');
  const { FIXED_ROLES } = require('../config/defaults');
  const { TicketDatabase } = require('../src/db/database');
  const { TicketService } = require('../src/services/ticketService');

  assert.equal(FIXED_ROLES.SELLER_ROLE_ID, '1581373881451806931');
  assert.equal(FIXED_ROLES.CUSTOMER_ROLE_ID, '1581759883488002138');

  const db = new TicketDatabase(':memory:');
  try {
    const cfg = db.getOrCreateGuildConfig('1581364923915698242');
    assert.equal(cfg.sellerRoleId, '1581373881451806931');
    assert.equal(cfg.customerRoleId, '1581759883488002138');

    const addedRoles = [];
    const clientMember = {
      id: '333333333333333333',
      roles: {
        cache: new Map(),
        add: async (roleId) => {
          addedRoles.push(roleId);
        },
      },
    };
    const mockGuild = {
      id: '1581364923915698242',
      roles: {
        cache: new Map([
          [
            FIXED_ROLES.CUSTOMER_ROLE_ID,
            { id: FIXED_ROLES.CUSTOMER_ROLE_ID, managed: false, position: 5 },
          ],
        ]),
      },
      members: {
        me: {
          permissions: { has: (bit) => bit === PermissionFlagsBits.ManageRoles },
          roles: { highest: { position: 20 } },
        },
        cache: new Map([[clientMember.id, clientMember]]),
      },
    };

    const svc = new TicketService({ db });
    const granted = await svc.grantCustomerRole(mockGuild, cfg, clientMember.id);
    assert.equal(granted, true);
    assert.deepEqual(addedRoles, ['1581759883488002138']);

    // Auto-wykrywanie ról limitowych w /newseller nawet bez zapisanych limit*_role_id w bazie
    const { pickLimitRoleIdForAmount, getAllSavedLimitRoleIds } = require('../src/security/permissions');
    const guildWithLimits = {
      id: 'g1',
      roles: {
        cache: new Map([
          ['r20', { id: 'r20', name: '[ LIMIT 20 ]', managed: false }],
          ['r100', { id: 'r100', name: '[ LIMIT 100 ]', managed: false }],
          ['r500', { id: 'r500', name: '[ LIMIT 500 ]', managed: false }],
          ['rnl', { id: 'rnl', name: '[ NO LIMIT ]', managed: false }],
        ]),
      },
    };
    assert.equal(pickLimitRoleIdForAmount({}, 100, guildWithLimits), 'r100');
    assert.equal(pickLimitRoleIdForAmount({}, 500, guildWithLimits), 'r500');
    assert.equal(pickLimitRoleIdForAmount({}, 0, guildWithLimits), 'rnl');
    assert.equal(getAllSavedLimitRoleIds({}, guildWithLimits).length, 4);
  } finally {
    db.close();
  }
});
