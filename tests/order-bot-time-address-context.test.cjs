/**
 * MEEHOA Order Bot — Contextual Delivery Time, House-Number-with-H Address,
 * Gemini Evidence Grounding, Confirmation Blocking & Mock OPS E2E Tests.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const OWNER_ID = 5252724920;
const WEBHOOK_SECRET = 'test_webhook_secret_ctx';

async function loadModules() {
  const [coreMod, workerMod, geminiMod, d1Mod] = await Promise.all([
    import(pathToFileURL(path.join(ROOT, 'order-bot/core.mjs')).href),
    import(pathToFileURL(path.join(ROOT, 'order-bot/cloudflare/worker.mjs')).href),
    import(pathToFileURL(path.join(ROOT, 'order-bot/cloudflare/gemini.mjs')).href),
    import(pathToFileURL(path.join(ROOT, 'order-bot/cloudflare/d1-store.mjs')).href)
  ]);
  return { coreMod, workerMod, geminiMod, d1Mod };
}

function createMockD1() {
  const sqlite = new DatabaseSync(':memory:');
  const schema = fs.readFileSync(path.join(ROOT, 'order-bot/cloudflare/schema.sql'), 'utf8');
  sqlite.exec(schema);
  const makeStmt = (sql, args = []) => ({
    bind: (...a) => makeStmt(sql, a),
    first: async () => sqlite.prepare(sql).get(...args) || null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args), success: true, meta: { changes: 0 } }),
    run: async () => {
      const info = sqlite.prepare(sql).run(...args);
      return { success: true, meta: { changes: Number(info.changes || 0) } };
    }
  });
  return { prepare: sql => makeStmt(sql) };
}

function createMockR2() {
  const objects = new Map();
  return {
    objects,
    async put(key, buffer, options = {}) {
      objects.set(key, {
        key,
        body: buffer,
        httpMetadata: options.httpMetadata || { contentType: 'image/jpeg' },
        async arrayBuffer() {
          if (buffer instanceof ArrayBuffer) return buffer;
          if (ArrayBuffer.isView(buffer)) return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
          return buffer;
        }
      });
      return { key };
    },
    async get(key) {
      return objects.get(key) || null;
    },
    async delete(key) {
      objects.delete(key);
    }
  };
}

function makeWebhookReq(body) {
  return new Request('https://meehoa-order-bot-test.workers.dev/webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': WEBHOOK_SECRET
    },
    body: JSON.stringify(body)
  });
}

function makeSseResponse(obj) {
  const payload = JSON.stringify({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(obj) }] } }]
  });
  return new Response(`data: ${payload}\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' }
  });
}

function createBotHarness({ geminiFetcher = null, nowIso = '2026-12-02T08:00:00+07:00', opsRules = null, deliveryContext = false, readBack = 'matching' } = {}) {
  const db = createMockD1();
  const r2 = createMockR2();
  const sentMessages = [];
  const callbackAnswers = [];
  const opsCalls = [];
  const geminiCalls = [];
  let orderSeq = 1;
  const storedOrders = new Map();

  const env = {
    DB: db,
    MEDIA_R2: r2,
    BOT_TOKEN: 'test-bot-token',
    OPS_TOKEN: 'test-ops-token',
    OPS_API_URL: 'https://mock-ops.example.test/api-core',
    TELEGRAM_SECRET_TOKEN: WEBHOOK_SECRET,
    ALLOWED_USER_IDS: String(OWNER_ID),
    GEMINI_API_KEY: 'test-gemini-key',
    GEMINI_MODEL: 'gemini-4-hydrogen',
    GEMINI_OPTIONS: { maxRetries: 0, baseDelayMs: 0 },
    NOW_ISO: nowIso,
    ...(deliveryContext ? { DELIVERY_CONTEXT_AI_PRIMARY: 'true' } : {}),
    GEMINI_FETCHER: async (url, opts = {}) => {
      geminiCalls.push({ url: String(url), body: JSON.parse(opts.body || '{}') });
      if (geminiFetcher) return geminiFetcher(url, opts);
      return makeSseResponse({});
    },
    TELEGRAM_FETCHER: async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('/getFile')) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: 'photos/sample.jpg', file_size: 16 } }), { status: 200 });
      }
      if (u.includes('/file/bot')) {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]), { status: 200 });
      }
      if (u.includes('/sendMessage')) {
        sentMessages.push(JSON.parse(opts.body || '{}'));
        return new Response(JSON.stringify({ ok: true, result: { message_id: sentMessages.length } }), { status: 200 });
      }
      if (u.includes('/answerCallbackQuery')) {
        callbackAnswers.push(JSON.parse(opts.body || '{}'));
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }
      if (u.includes('/editMessageReplyMarkup')) {
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    },
    OPS_SERVICE: {
      fetch: async (req, init) => {
        const body = init?.body ? JSON.parse(init.body) : await req.json();
        opsCalls.push(body);
        if (body.name === 'getOrderRules') {
          return new Response(JSON.stringify({
            ok: true,
            rules: opsRules || null,
            caller: { username: 'cmui', role: 'ADMIN', canAssignDefaultSale: true }
          }), { status: 200 });
        }
        if (body.name === 'createOrder') {
          const id = `MEE-TEST-${String(orderSeq++).padStart(4, '0')}`;
          const o = body.payload?.order || {};
          const flowerTotal = Number(o.flowerTotal ?? o.flower_total) || 0;
          const cardFee = o.card ? Math.max(1, Number(o.cardQty ?? o.card_qty) || 1) * 10000 : 0;
          const bannerFee = o.banner ? Math.max(1, Number(o.bannerQty ?? o.banner_qty) || 1) * 35000 : 0;
          const charmFee = Number(o.charmFee ?? o.charm_fee) || 0;
          const paperFee = Number(o.paperFee ?? o.paper_fee) || 0;
          const vat = Number(o.vat) || 0;
          const totalDue = flowerTotal + cardFee + bannerFee + charmFee + paperFee + vat;
          const paid = o.payment === 'Đã thanh toán đủ tiền hoa (Full)' ? flowerTotal : 0;
          const debt = Math.max(0, totalDue - paid);
          storedOrders.set(id, { id, date: readBack === 'matching' ? o.date : readBack });
          return new Response(JSON.stringify({
            ok: true,
            orderId: id,
            order: {
              id,
              customer: o.customer,
              phone: o.phone,
              date: o.date,
              time: o.time,
              shipping: o.shipping,
              address: o.address,
              flower: o.flower,
              flowerTotal,
              totalDue,
              orderSource: o.orderSource,
              payment: o.payment || 'Chưa thanh toán',
              paid,
              debt,
              sale: 'C Mụi',
              saleUsername: 'cmui'
            }
          }), { status: 200 });
        }
        if (body.name === 'getOrder') {
          const order = storedOrders.get(body.payload?.orderId);
          return readBack === 'unavailable' ? new Response('{}', { status: 503 })
            : new Response(JSON.stringify({ ok: Boolean(order), order }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: false, message: 'Unsupported' }), { status: 400 });
      }
    }
  };

  return { db, r2, env, sentMessages, callbackAnswers, opsCalls, geminiCalls };
}

function getButtonCallbacks(replyObj) {
  const rows = replyObj?.reply_markup?.inline_keyboard || [];
  return rows.flat();
}

// ---------------------------------------------------------------------------
// 1. Exact reported 2-line bug case: core + photo+caption + text + past-time warning
// ---------------------------------------------------------------------------

test('1. Exact 2-line case ("10H sáng 2/12/2026.\\n13H-14H Hưng Phú phường 9 quận 8, HCM") yields time 10:00, date 2026-12-02, full address with 13H-14H across core, photo+caption, and text flows', async () => {
  const { coreMod, workerMod, d1Mod } = await loadModules();
  const twoLineInput = '10H sáng 2/12/2026.\n13H-14H Hưng Phú phường 9 quận 8, HCM';
  const refMorning = new Date('2026-12-02T08:00:00+07:00');

  // A. Core parser direct check
  const parsed = coreMod.extractNaturalMessage(twoLineInput, {}, refMorning);
  assert.equal(parsed.fields.time, '10:00');
  assert.equal(parsed.fields.date, '2026-12-02');
  assert.equal(parsed.fields.address, '13H-14H Hưng Phú phường 9 quận 8, HCM');
  assert.equal(parsed.uncertainFields.time, undefined);
  assert.equal(parsed.analysis.hasHouseNumberH, true);

  // B. Full order via Telegram photo+caption with mock Gemini & mock OPS (morning: not past yet)
  const fullOrderCaption = [
    'Khách: Chị Lan',
    'Hoa: Bó hồng pastel',
    'Giá: 500k',
    '10H sáng 2/12/2026.',
    '13H-14H Hưng Phú phường 9 quận 8, HCM',
    'Nguồn: Zalo'
  ].join('\n');

  const hPhoto = createBotHarness({
    nowIso: '2026-12-02T08:00:00+07:00',
    geminiFetcher: async () => makeSseResponse({
      customer: 'Lan',
      flower: 'Bó hồng pastel',
      flowerTotal: 500000,
      date: '2026-12-02',
      time: '10:00',
      address: '13H-14H Hưng Phú phường 9 quận 8, HCM',
      shipping: 'Shop book ship',
      orderSource: 'Zalo',
      timeStatus: 'exact',
      evidence: {
        date: '2/12/2026',
        time: '10H sáng',
        address: '13H-14H Hưng Phú phường 9 quận 8, HCM'
      }
    })
  });

  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 1001,
    message: {
      message_id: 1001,
      date: 1796173200,
      chat: { id: OWNER_ID, type: 'private' },
      from: { id: OWNER_ID },
      photo: [{ file_id: 'f_sample_1', file_unique_id: 'u_sample_1' }],
      caption: fullOrderCaption
    }
  }), hPhoto.env);

  // Gemini must have been invoked to review the whole message due to 13H-14H + 10H context
  assert.equal(hPhoto.geminiCalls.length, 1);
  let drafts = await d1Mod.loadDrafts(hPhoto.db, OWNER_ID);
  let draft = drafts[drafts.__active];
  assert.equal(draft.fields.time, '10:00');
  assert.equal(draft.fields.date, '2026-12-02');
  assert.equal(draft.fields.address, '13H-14H Hưng Phú phường 9 quận 8, HCM');
  assert.equal(draft.fields.shipping, 'Shop book ship');
  assert.equal(draft.uncertainFields?.time, undefined);

  const photoReply = hPhoto.sentMessages[hPhoto.sentMessages.length - 1];
  assert.ok(photoReply.text.includes('10:00 · 02/12/2026 · Shop book ship'));
  assert.ok(photoReply.text.includes('13H-14H Hưng Phú phường 9 quận 8, HCM'));
  assert.ok(!photoReply.text.includes('đã qua'), 'No past warning at 08:00 for 10:00');
  assert.ok(getButtonCallbacks(photoReply).some(b => b.text === 'Tạo đơn'), 'Ready button should appear');

  // Confirm via /confirm -> mock OPS receives 10:00, 2026-12-02, full address
  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 1002,
    message: { message_id: 1002, date: 1796173210, chat: { id: OWNER_ID, type: 'private' }, from: { id: OWNER_ID }, text: '/confirm' }
  }), hPhoto.env);

  const createCall = hPhoto.opsCalls.find(c => c.name === 'createOrder');
  assert.ok(createCall, 'createOrder should execute on mock OPS');
  assert.equal(createCall.payload.order.time, '10:00');
  assert.equal(createCall.payload.order.date, '2026-12-02');
  assert.equal(createCall.payload.order.address, '13H-14H Hưng Phú phường 9 quận 8, HCM');

  // C. Text-only message flow at 12:48+07:00 (10:00 has already passed -> clear warning on draft)
  const hText = createBotHarness({
    nowIso: '2026-12-02T12:48:00+07:00',
    geminiFetcher: async () => makeSseResponse({
      date: '2026-12-02',
      time: '10:00',
      address: '13H-14H Hưng Phú phường 9 quận 8, HCM',
      timeStatus: 'exact',
      evidence: {
        date: '2/12/2026',
        time: '10H sáng',
        address: '13H-14H Hưng Phú phường 9 quận 8, HCM'
      }
    })
  });

  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 1010,
    message: { message_id: 1010, date: 1796190480, chat: { id: OWNER_ID, type: 'private' }, from: { id: OWNER_ID }, text: '/new' }
  }), hText.env);

  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 1011,
    message: { message_id: 1011, date: 1796190490, chat: { id: OWNER_ID, type: 'private' }, from: { id: OWNER_ID }, text: twoLineInput }
  }), hText.env);

  drafts = await d1Mod.loadDrafts(hText.db, OWNER_ID);
  draft = drafts[drafts.__active];
  assert.equal(draft.fields.time, '10:00');
  assert.equal(draft.fields.date, '2026-12-02');
  assert.equal(draft.fields.address, '13H-14H Hưng Phú phường 9 quận 8, HCM');

  const textReply = hText.sentMessages[hText.sentMessages.length - 1];
  assert.ok(textReply.text.includes('10:00 · 02/12/2026'));
  assert.ok(textReply.text.includes('13H-14H Hưng Phú phường 9 quận 8, HCM'));
  assert.ok(textReply.text.includes('Giờ nhận 10:00 ngày 02/12/2026 đã qua'), 'Past delivery time warning must be shown clearly on draft');
});

// ---------------------------------------------------------------------------
// 2. True delivery time windows vs house number with H
// ---------------------------------------------------------------------------

test('2. "Giao từ 13h đến 14h" is recognized as a delivery time window, asks which hour to lock in, and blocks both /confirm and inline confirm button', async () => {
  const { coreMod, workerMod, d1Mod } = await loadModules();

  const smart = coreMod.parseSmartTime('Giao từ 13h đến 14h');
  assert.equal(smart.isUncertain, true);
  assert.equal(smart.isTimeWindow, true);
  assert.deepEqual(smart.timeWindow, { start: '13:00', end: '14:00', raw: 'Giao từ 13h đến 14h' });

  // Combined case: real time window AND house-number-H address in same message
  const combined = coreMod.extractNaturalMessage(
    'Giao từ 13h đến 14h tại 13H-14H Hưng Phú phường 9 quận 8, HCM',
    {},
    new Date('2026-12-02T08:00:00+07:00')
  );
  assert.equal(combined.fields.time, undefined);
  assert.equal(combined.fields.address, '13H-14H Hưng Phú phường 9 quận 8, HCM');
  assert.equal(combined.analysis.hasTimeWindow, true);
  assert.ok(combined.uncertainFields.time.includes('13:00–14:00'));

  // Full Telegram flow even if Gemini tries to guess 13:00 from the window
  const h = createBotHarness({
    nowIso: '2026-12-02T08:00:00+07:00',
    geminiFetcher: async () => makeSseResponse({
      customer: 'Hùng',
      flower: 'Bó hướng dương',
      flowerTotal: 450000,
      date: '2026-12-05',
      time: '13:00',
      shipping: 'Ghé lấy',
      orderSource: 'Zalo',
      evidence: {
        time: 'Giao từ 13h đến 14h'
      }
    })
  });

  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 2001,
    message: {
      message_id: 2001,
      date: 1796173200,
      chat: { id: OWNER_ID, type: 'private' },
      from: { id: OWNER_ID },
      photo: [{ file_id: 'f_win', file_unique_id: 'u_win' }],
      caption: 'Khách: Hùng\nHoa: Bó hướng dương\nGiá: 450k\nNgày: 05/12/2026\nGiao từ 13h đến 14h\nGhé lấy\nNguồn: Zalo'
    }
  }), h.env);

  const drafts = await d1Mod.loadDrafts(h.db, OWNER_ID);
  const draft = drafts[drafts.__active];
  assert.equal(draft.fields.time, undefined, 'Must NOT pick 13:00 from a time window');
  assert.ok(draft.uncertainFields.time, 'Must flag uncertain time window');

  const summaryMsg = h.sentMessages[h.sentMessages.length - 1];
  assert.ok(summaryMsg.text.includes('13:00–14:00'));
  assert.ok(summaryMsg.text.includes('chốt mốc giờ nào'));
  assert.equal(getButtonCallbacks(summaryMsg).some(b => b.text === 'Tạo đơn'), false, 'Confirm button must be hidden');

  // Block /confirm command
  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 2002,
    message: { message_id: 2002, date: 1796173210, chat: { id: OWNER_ID, type: 'private' }, from: { id: OWNER_ID }, text: '/confirm' }
  }), h.env);
  assert.equal(h.opsCalls.filter(c => c.name === 'createOrder').length, 0);

  // Block inline confirm callback (ob:cf:<draftId>:<version>)
  const version = coreMod.getDraftVersion(draft);
  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 2003,
    callback_query: {
      id: 'cb_win_cf',
      from: { id: OWNER_ID },
      message: { message_id: 1, chat: { id: OWNER_ID, type: 'private' } },
      data: workerMod.encodeCallbackData('cf', draft.id, version)
    }
  }), h.env);
  assert.equal(h.opsCalls.filter(c => c.name === 'createOrder').length, 0, 'Inline confirm button must also be blocked');
});

// ---------------------------------------------------------------------------
// 3. Conflicting delivery times block both confirmation paths
// ---------------------------------------------------------------------------

test('3. Two conflicting delivery times make bot ask back and block both /confirm and inline confirm button', async () => {
  const { coreMod, workerMod, d1Mod } = await loadModules();

  const h = createBotHarness({
    nowIso: '2026-12-02T08:00:00+07:00',
    geminiFetcher: async () => makeSseResponse({
      time: '10:00',
      timeStatus: 'conflict',
      evidence: {
        time: '10h sáng 05/12/2026 ... Giao lúc 15h'
      }
    })
  });

  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 3001,
    message: {
      message_id: 3001,
      date: 1796173200,
      chat: { id: OWNER_ID, type: 'private' },
      from: { id: OWNER_ID },
      photo: [{ file_id: 'f_conf', file_unique_id: 'u_conf' }],
      caption: 'Khách: Minh\nHoa: Bó tulip trắng\nGiá: 600k\n10h sáng 05/12/2026\nGiao lúc 15h\nGhé lấy\nNguồn: Page/IG'
    }
  }), h.env);

  const drafts = await d1Mod.loadDrafts(h.db, OWNER_ID);
  const draft = drafts[drafts.__active];
  assert.equal(draft.fields.time, undefined);
  assert.ok(draft.uncertainFields.time);
  assert.ok(draft.uncertainFields.time.includes('10:00'));
  assert.ok(draft.uncertainFields.time.includes('15:00'));

  const reply = h.sentMessages[h.sentMessages.length - 1];
  assert.ok(reply.text.includes('chốt giờ nhận nào'));
  assert.equal(getButtonCallbacks(reply).some(b => b.text === 'Tạo đơn'), false);

  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 3002,
    message: { message_id: 3002, date: 1796173210, chat: { id: OWNER_ID, type: 'private' }, from: { id: OWNER_ID }, text: '/confirm' }
  }), h.env);
  assert.equal(h.opsCalls.filter(c => c.name === 'createOrder').length, 0);

  const version = coreMod.getDraftVersion(draft);
  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 3003,
    callback_query: {
      id: 'cb_conf_cf',
      from: { id: OWNER_ID },
      message: { message_id: 1, chat: { id: OWNER_ID, type: 'private' } },
      data: workerMod.encodeCallbackData('cf', draft.id, version)
    }
  }), h.env);
  assert.equal(h.opsCalls.filter(c => c.name === 'createOrder').length, 0);
});

// ---------------------------------------------------------------------------
// 4. Gemini full-context disambiguation & grounded evidence verification
// ---------------------------------------------------------------------------

test('4. Gemini reviews full message even when all fields are already filled, overrides wrong pre-filled time/address with grounded evidence, and rejects fabricated or house-number evidence', async () => {
  const { coreMod, workerMod } = await loadModules();
  const text = 'Khách: Thảo\nHoa: Bó hồng\nGiá: 500k\n10H sáng 2/12/2026.\n13H-14H Hưng Phú phường 9 quận 8, HCM\nGhé lấy\nNguồn: Zalo';

  // Simulate a stale/legacy pre-filled structured parse (all fields filled, zero stillMissing, but wrong 13:00 & truncated address)
  const wrongStructured = {
    draft: {
      id: 'd-stale',
      fields: {
        customer: 'Thảo',
        phone: '0909123456',
        flower: 'Bó hồng',
        flowerTotal: '500000',
        date: '2026-12-02',
        time: '13:00',
        shipping: 'Shop book ship',
        orderSource: 'Zalo',
        address: 'Hưng Phú phường 9 quận 8, HCM'
      },
      uncertainFields: {}
    },
    changes: [
      { field: 'time', value: '13:00' },
      { field: 'address', value: 'Hưng Phú phường 9 quận 8, HCM' }
    ],
    warnings: []
  };

  // A. Valid grounded evidence overrides pre-filled 13:00 -> 10:00 and restores 13H-14H in address
  const hGood = createBotHarness({
    geminiFetcher: async () => makeSseResponse({
      date: '2026-12-02',
      time: '10:00',
      address: '13H-14H Hưng Phú phường 9 quận 8, HCM',
      timeStatus: 'exact',
      evidence: {
        date: '2/12/2026',
        time: '10H sáng',
        address: '13H-14H Hưng Phú phường 9 quận 8, HCM'
      }
    })
  });
  const resGood = await workerMod.mergeAiFallback(
    wrongStructured.draft,
    text,
    wrongStructured,
    hGood.env,
    coreMod.DEFAULT_OPS_ORDER_RULES,
    OWNER_ID,
    { referenceDate: new Date('2026-12-02T08:00:00+07:00') }
  );
  assert.equal(hGood.geminiCalls.length, 1, 'Gemini must run even when stillMissing is empty');
  assert.equal(resGood.draft.fields.time, '10:00');
  assert.equal(resGood.draft.fields.address, '13H-14H Hưng Phú phường 9 quận 8, HCM');

  // B. Fabricated quote (not in message) and house-number cited as time MUST be rejected
  const hFake = createBotHarness({
    geminiFetcher: async () => makeSseResponse({
      time: '15:00',
      address: 'Hưng Phú phường 9 quận 8, HCM',
      evidence: {
        time: 'Giao lúc 15h chiều',
        address: 'Hưng Phú phường 9 quận 8, HCM'
      }
    })
  });
  const resFake = await workerMod.mergeAiFallback(
    wrongStructured.draft,
    text,
    wrongStructured,
    hFake.env,
    coreMod.DEFAULT_OPS_ORDER_RULES,
    OWNER_ID,
    { referenceDate: new Date('2026-12-02T08:00:00+07:00') }
  );
  assert.equal(resFake.draft.fields.time, '13:00', 'Ungrounded time must NOT override');

  const hHouseAsTime = createBotHarness({
    geminiFetcher: async () => makeSseResponse({
      time: '13:00',
      evidence: {
        time: '13H-14H'
      }
    })
  });
  const resHouse = await workerMod.mergeAiFallback(
    { id: 'd-blank-time', fields: { date: '2026-12-02', address: '13H-14H Hưng Phú phường 9 quận 8, HCM' }, uncertainFields: {} },
    '13H-14H Hưng Phú phường 9 quận 8, HCM',
    { draft: { id: 'd-blank-time', fields: { address: '13H-14H Hưng Phú phường 9 quận 8, HCM' }, uncertainFields: {} }, changes: [{ field: 'address', value: '13H-14H Hưng Phú phường 9 quận 8, HCM' }], warnings: [] },
    hHouseAsTime.env,
    coreMod.DEFAULT_OPS_ORDER_RULES,
    OWNER_ID,
    { referenceDate: new Date('2026-12-02T08:00:00+07:00') }
  );
  assert.equal(resHouse.draft.fields.time, undefined, 'House-number-H span must NEVER be accepted as delivery time');
});

// ---------------------------------------------------------------------------
// 5. Follow-up "đổi giờ nhận sang 11h" updates active draft & clears warning
// ---------------------------------------------------------------------------

test('5. "đổi giờ nhận sang 11h" updates active draft, resolves time uncertainty/past warning, and submits 11:00 to mock OPS', async () => {
  const { workerMod, d1Mod } = await loadModules();
  const h = createBotHarness({
    nowIso: '2026-12-02T10:30:00+07:00',
    geminiFetcher: async () => makeSseResponse({
      customer: 'Nhi',
      flower: 'Bó hồng kem',
      flowerTotal: 550000,
      date: '2026-12-02',
      time: '10:00',
      address: '13H-14H Hưng Phú phường 9 quận 8, HCM',
      shipping: 'Shop book ship',
      orderSource: 'Zalo',
      evidence: {
        date: '2/12/2026',
        time: '10H sáng',
        address: '13H-14H Hưng Phú phường 9 quận 8, HCM'
      }
    })
  });

  // Step 1: initial photo+caption with past time 10:00 (current time is 10:30)
  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 5001,
    message: {
      message_id: 5001,
      date: 1796182200,
      chat: { id: OWNER_ID, type: 'private' },
      from: { id: OWNER_ID },
      photo: [{ file_id: 'f_5', file_unique_id: 'u_5' }],
      caption: 'Khách: Nhi\nHoa: Bó hồng kem\nGiá: 550k\n10H sáng 2/12/2026.\n13H-14H Hưng Phú phường 9 quận 8, HCM\nNguồn: Zalo'
    }
  }), h.env);

  let drafts = await d1Mod.loadDrafts(h.db, OWNER_ID);
  const firstDraftId = drafts.__active;
  assert.equal(drafts[firstDraftId].fields.time, '10:00');
  assert.ok(h.sentMessages[h.sentMessages.length - 1].text.includes('đã qua'), 'Past warning shown for 10:00 at 10:30');

  // Step 2: user sends "đổi giờ nhận sang 11h"
  const geminiCallsBeforeEdit = h.geminiCalls.length;
  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 5002,
    message: {
      message_id: 5002,
      date: 1796182210,
      chat: { id: OWNER_ID, type: 'private' },
      from: { id: OWNER_ID },
      text: 'đổi giờ nhận sang 11h'
    }
  }), h.env);

  assert.equal(h.geminiCalls.length, geminiCallsBeforeEdit, 'Clean structured edit must not require Gemini call');
  drafts = await d1Mod.loadDrafts(h.db, OWNER_ID);
  assert.equal(drafts.__active, firstDraftId, 'Must update the exact same active draft');
  assert.equal(drafts[firstDraftId].fields.time, '11:00');
  assert.equal(drafts[firstDraftId].uncertainFields.time, undefined);

  const editReply = h.sentMessages[h.sentMessages.length - 1];
  assert.ok(editReply.text.includes('11:00 · 02/12/2026'));
  assert.ok(!editReply.text.includes('đã qua'), 'Past warning must disappear once time is updated to 11:00');

  // Confirm via inline button -> creates 1 order on mock OPS with 11:00
  const cfBtn = getButtonCallbacks(editReply).find(b => b.text === 'Tạo đơn');
  assert.ok(cfBtn, 'Confirm inline button should be available');
  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 5003,
    callback_query: {
      id: 'cb_edit_cf',
      from: { id: OWNER_ID },
      message: { message_id: 2, chat: { id: OWNER_ID, type: 'private' } },
      data: cfBtn.callback_data
    }
  }), h.env);

  const creates = h.opsCalls.filter(c => c.name === 'createOrder');
  assert.equal(creates.length, 1);
  assert.equal(creates[0].payload.order.time, '11:00');
  assert.equal(creates[0].payload.order.address, '13H-14H Hưng Phú phường 9 quận 8, HCM');
});

// ---------------------------------------------------------------------------
// 6. Gemini error / timeout keeps draft & blocks order creation when time is unclear
// ---------------------------------------------------------------------------

test('6. When Gemini fails (503 or timeout), draft is preserved and unclear delivery time still blocks order creation on both paths', async () => {
  const { coreMod, workerMod, d1Mod } = await loadModules();

  for (const mode of ['503', 'timeout']) {
    const h = createBotHarness({
      nowIso: '2026-12-02T08:00:00+07:00',
      geminiFetcher: async () => {
        if (mode === '503') {
          return new Response(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'Overload' } }), { status: 503 });
        }
        const err = new Error('The operation was aborted.');
        err.name = 'AbortError';
        throw err;
      }
    });

    await workerMod.handleTelegramWebhook(makeWebhookReq({
      update_id: mode === '503' ? 6001 : 6101,
      message: {
        message_id: 6001,
        date: 1796173200,
        chat: { id: OWNER_ID, type: 'private' },
        from: { id: OWNER_ID },
        photo: [{ file_id: `f_${mode}`, file_unique_id: `u_${mode}` }],
        caption: 'Khách: Bình\nHoa: Bó cúc mẫu đơn\nGiá: 700k\nNgày: 05/12/2026\nGiao từ 13h đến 14h\nGhé lấy\nNguồn: Zalo'
      }
    }), h.env);

    const drafts = await d1Mod.loadDrafts(h.db, OWNER_ID);
    const draft = drafts[drafts.__active];
    assert.ok(draft, `Draft must remain saved on Gemini ${mode}`);
    assert.equal(draft.fields.customer, 'Bình');
    assert.equal(draft.fields.time, undefined);
    assert.ok(draft.uncertainFields.time);
    assert.ok(draft.pendingAiText);

    await workerMod.handleTelegramWebhook(makeWebhookReq({
      update_id: mode === '503' ? 6002 : 6102,
      message: { message_id: 6002, date: 1796173210, chat: { id: OWNER_ID, type: 'private' }, from: { id: OWNER_ID }, text: '/confirm' }
    }), h.env);
    assert.equal(h.opsCalls.filter(c => c.name === 'createOrder').length, 0);

    const version = coreMod.getDraftVersion(draft);
    await workerMod.handleTelegramWebhook(makeWebhookReq({
      update_id: mode === '503' ? 6003 : 6103,
      callback_query: {
        id: `cb_${mode}`,
        from: { id: OWNER_ID },
        message: { message_id: 1, chat: { id: OWNER_ID, type: 'private' } },
        data: workerMod.encodeCallbackData('cf', draft.id, version)
      }
    }), h.env);
    assert.equal(h.opsCalls.filter(c => c.name === 'createOrder').length, 0);
  }
});

// ---------------------------------------------------------------------------
// 7. Preserved payment/bill/anti-duplicate rules across photo+caption and text
// ---------------------------------------------------------------------------

test('7. Full Paid still requires bill photo, rejects duplicate /confirm with same requestId, and works cleanly across text & photo flows', async () => {
  const { workerMod, d1Mod } = await loadModules();
  const h = createBotHarness({
    nowIso: '2026-12-02T08:00:00+07:00',
    geminiFetcher: async () => makeSseResponse({
      date: '2026-12-02',
      time: '10:00',
      address: '13H-14H Hưng Phú phường 9 quận 8, HCM',
      timeStatus: 'exact',
      evidence: {
        date: '2/12/2026',
        time: '10H sáng',
        address: '13H-14H Hưng Phú phường 9 quận 8, HCM'
      }
    })
  });

  // Photo+caption with Full Paid (no bill yet) -> must block confirm
  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 7001,
    message: {
      message_id: 7001,
      date: 1796173200,
      chat: { id: OWNER_ID, type: 'private' },
      from: { id: OWNER_ID },
      photo: [{ file_id: 'f_fp_sample', file_unique_id: 'u_fp_sample' }],
      caption: 'Khách: Vy\nHoa: Bó hồng\nFullpaid 530k (hoa 500k, ship 30k)\n10H sáng 2/12/2026.\n13H-14H Hưng Phú phường 9 quận 8, HCM\nNguồn: Zalo'
    }
  }), h.env);

  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 7002,
    message: { message_id: 7002, date: 1796173210, chat: { id: OWNER_ID, type: 'private' }, from: { id: OWNER_ID }, text: '/confirm' }
  }), h.env);
  assert.equal(h.opsCalls.filter(c => c.name === 'createOrder').length, 0, 'Full Paid without bill must stay blocked');

  // Attach bill photo -> confirm succeeds once; second /confirm does NOT create duplicate
  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 7003,
    message: {
      message_id: 7003,
      date: 1796173220,
      chat: { id: OWNER_ID, type: 'private' },
      from: { id: OWNER_ID },
      photo: [{ file_id: 'f_fp_bill', file_unique_id: 'u_fp_bill' }],
      caption: 'bill ck'
    }
  }), h.env);

  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 7004,
    message: { message_id: 7004, date: 1796173230, chat: { id: OWNER_ID, type: 'private' }, from: { id: OWNER_ID }, text: '/confirm' }
  }), h.env);
  await workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: 7005,
    message: { message_id: 7005, date: 1796173240, chat: { id: OWNER_ID, type: 'private' }, from: { id: OWNER_ID }, text: '/confirm' }
  }), h.env);

  const creates = h.opsCalls.filter(c => c.name === 'createOrder');
  assert.equal(creates.length, 1, 'Repeat /confirm must never create duplicate OPS orders');
  const drafts = await d1Mod.loadDrafts(h.db, OWNER_ID);
  const submitted = drafts[drafts.__active];
  assert.equal(submitted.status, 'submitted');
  assert.equal(submitted.fields.time, '10:00');
  assert.equal(submitted.fields.address, '13H-14H Hưng Phú phường 9 quận 8, HCM');
});

const incidentRef = new Date('2026-12-11T11:53:15+07:00');
const fakeAddr = '14/5 Đường Mẫu, Bình Thạnh';

test('delivery context rejects house-number evidence and bogus year; preserves explicitly selected date', async () => {
  const { chooseDeliveryDate } = await import('../order-bot/cloudflare/delivery-context.mjs');
  const check = extra => chooseDeliveryDate({ referenceDate: incidentRef, ...extra });
  assert.deepEqual(check({ text: fakeAddr, aiDate: '2027-05-14', aiQuote: '14/5' }), { uncertain: true });
  assert.deepEqual(check({ text: 'Giao 11/12 lúc 15h\nĐịa chỉ: ' + fakeAddr, aiDate: '2027-12-11', aiQuote: '11/12' }), { uncertain: true });
  assert.equal(check({ text: 'Giao 11/12 lúc 15h\nĐịa chỉ: ' + fakeAddr, aiDate: '2026-12-11', aiQuote: '11/12' }).date, '2026-12-11');
  assert.equal(check({ text: '11/12', previousUncertain: true }).date, '2026-12-11');
  assert.equal(check({ text: 'Ngày nhận:11/12/2026', aiDate: '2027-12-11', aiQuote: '11/12/2026' }).date, '2026-12-11');
  assert.equal(check({ text: 'Địa chỉ: ' + fakeAddr, previousDate: '2026-12-11', aiDate: '2027-05-14', aiQuote: '14/5' }).date, '2026-12-11');
  assert.deepEqual(check({ text: 'Ngày nhận: 11/12/2026 hoặc 12/12/2026' }), { uncertain: true });
  assert.deepEqual(check({ text: 'Ngày nhận: 30/02/2027' }), { uncertain: true });
  assert.deepEqual(check({ text: 'Ngày nhận: 10/12' }), { uncertain: true });
  assert.equal(check({ text: 'Ngày nhận: 04/01/2027' }).date, '2027-01-04');
  assert.equal(check({ text: 'Giao 11/12 lúc 15h, ' + fakeAddr, aiDate: '2026-12-11', aiQuote: '11/12' }).date, '2026-12-11');
  assert.equal(chooseDeliveryDate({ text: 'Ngày nhận: 1/1', referenceDate: new Date('2027-01-01T00:15:00+07:00') }).date, '2027-01-01');
});

for (const readBack of ['matching', '2027-12-11', 'unavailable']) {
  test('one draft and one create; OPS readback ' + readBack, async () => {
    const { workerMod, d1Mod } = await loadModules();
    const h = createBotHarness({ deliveryContext: true, readBack, nowIso: incidentRef.toISOString(),
      geminiFetcher: () => makeSseResponse({
        date: '2027-12-11', time: '15:00', address: fakeAddr,
        evidence: { date: '11/12/2026', time: '15h', address: fakeAddr }
      })
    });
    const send = (seq, text) => workerMod.handleTelegramWebhook(makeWebhookReq({
      update_id: seq,
      message: { message_id: seq, date: 1796964800 + seq, chat: { id: OWNER_ID, type: 'private' }, from: { id: OWNER_ID }, text }
    }), h.env);
    const source = [
      'tên khách: Khách Mẫu', 'sđt: 0901234567', 'hoa: Bó hồng mẫu', 'ngày nhận: 11/12/2026',
      'giờ: 15h', 'giao nhận: Shop book ship', 'địa chỉ: ' + fakeAddr,
      'giá: 400k', 'nguồn: Facebook'
    ].join('\n');
    await send(900, '/new');
    h.sentMessages.length = 0;
    await send(901, source);
    assert.equal(h.geminiCalls.length, 1);
    assert.equal(h.sentMessages.length, 1);
    let drafts = await d1Mod.loadDrafts(h.db, OWNER_ID);
    let draft = drafts[drafts.__active];
    assert.equal(draft.fields.date, '2026-12-11');
    assert.equal(draft.fields.address, fakeAddr);
    assert.equal(h.opsCalls.filter(c => c.name === 'createOrder').length, 0);
    const confirm = getButtonCallbacks(h.sentMessages[0]).find(b => b.text === 'Tạo đơn');
    assert.ok(confirm);
    await workerMod.handleTelegramWebhook(makeWebhookReq({
      update_id: 902,
      callback_query: { id: 'test-902', from: { id: OWNER_ID },
        message: { message_id: 1, chat: { id: OWNER_ID, type: 'private' } },
        data: confirm.callback_data }
    }), h.env);
    const calls = h.opsCalls.filter(c => ['createOrder', 'getOrder'].includes(c.name));
    assert.deepEqual(calls.map(c => c.name), ['createOrder', 'getOrder']);
    assert.equal(calls[0].payload.order.order_date, '2026-12-11');
    assert.equal(calls[1].payload.orderId, 'MEE-TEST-0001');
    const reply = h.sentMessages.at(-1).text;
    assert.equal(reply.includes('TẠO ĐƠN THÀNH CÔNG'), readBack === 'matching');
    if (readBack !== 'matching') {
      assert.match(reply, /MEE-TEST-0001/);
      assert.match(reply, /không tạo lại đơn/);
    }
    await send(903, '/confirm');
    assert.equal(h.opsCalls.filter(c => c.name === 'createOrder').length, 1);
    drafts = await d1Mod.loadDrafts(h.db, OWNER_ID);
    draft = drafts[drafts.__active];
    assert.equal(draft.deliveryDateCheck, readBack === 'matching' ? 'matched' : readBack === 'unavailable' ? 'unverified' : 'mismatch');
  });
}

test('photo caption without a date asks once and cannot create; bare owner correction survives AI', async () => {
  const { workerMod, d1Mod } = await loadModules();
  const h = createBotHarness({ deliveryContext: true, nowIso: incidentRef.toISOString(),
    geminiFetcher: () => makeSseResponse({ date: '2027-05-14', evidence: { date: '14/5' } }) });
  const send = (seq, fields) => workerMod.handleTelegramWebhook(makeWebhookReq({
    update_id: seq, message: { message_id: seq, date: 1796964800 + seq,
      chat: { id: OWNER_ID, type: 'private' }, from: { id: OWNER_ID }, ...fields }
  }), h.env);
  await send(910, { photo: [{ file_id: 'fixture-photo', file_unique_id: 'fixture-u' }], caption:
    ['Khách: Lan Mẫu', 'Hoa: Bó hồng', 'Giá: 400k', 'Giờ: 15h', 'Địa chỉ: ' + fakeAddr, 'Nguồn: Facebook'].join('\n')
  });
  assert.equal(h.geminiCalls.length, 1);
  assert.equal(h.sentMessages.length, 1);
  assert.match(h.sentMessages[0].text, /Ngày nhận chưa rõ/);
  assert.ok(!getButtonCallbacks(h.sentMessages[0]).some(b => b.text === 'Tạo đơn'));
  await send(911, { text: '/confirm' });
  assert.equal(h.opsCalls.filter(c => c.name === 'createOrder').length, 0);
  await send(912, { text: '11/12' });
  await send(913, { text: 'Địa chỉ: ' + fakeAddr });
  const drafts = await d1Mod.loadDrafts(h.db, OWNER_ID);
  assert.equal(drafts[drafts.__active].fields.date, '2026-12-11');
  assert.equal(drafts[drafts.__active].fields.address, fakeAddr);
  await send(914, { text: '/confirm' });
  const create = h.opsCalls.filter(c => c.name === 'createOrder');
  assert.equal(create.length, 1);
  assert.equal(create[0].payload.order.date, '2026-12-11');
});

for (const aiMode of ['empty', 'unavailable']) {
  test('standalone card preserves the amended draft and shipping choices with AI ' + aiMode, async () => {
    const { workerMod, d1Mod } = await loadModules();
    const h = createBotHarness({ deliveryContext: true, nowIso: '2026-12-13T10:00:00+07:00',
      geminiFetcher: () => aiMode === 'empty' ? makeSseResponse({}) : new Response('', { status: 503 }) });
    let seq = 6000;
    const send = async payload => {
      seq++;
      await workerMod.handleTelegramWebhook(makeWebhookReq({ update_id: seq,
        message: { message_id: seq, date: 1797130800 + seq, from: { id: OWNER_ID },
          chat: { id: OWNER_ID, type: 'private' }, ...payload } }), h.env);
      const drafts = await d1Mod.loadDrafts(h.db, OWNER_ID);
      return drafts[drafts.__active];
    };
    const initial = await send({ photo: [{ file_id: 'qa-card-photo', file_unique_id: 'qa-unique' }],
      caption: 'Khách: Khách QA\nHoa: Bó hồng QA\nGiá: 400k\nNgày nhận: 13/12/2026\nGiờ: 13h\nGiao nhận: Ghé lấy\nNguồn: Zalo' });
    assert.equal(initial.sampleRefs.length, 1);
    await send({ text: 'Ngày nhận: 14/12/2026' });
    const addr = '14/5 Đường Mẫu, Bình Thạnh';
    const label = 'Nhận tại shop / Địa chỉ nhận: ' + addr;
    const before = await send({ text: label });
    assert.equal(before.fields.shipping, 'Shop book ship');
    assert.equal(before.fields.address, addr);
    assert.equal(before.fields.date, '2026-12-14');
    const content = 'From: Người Gửi QA\nBó hoa mẫu chúc bạn hôm nay thật vui.\nTo: Người Nhận QA';
    const calls = h.geminiCalls.length;
    const replies = h.sentMessages.length;
    const after = await send({ text: 'Thiệp:\n' + content });
    assert.equal(h.geminiCalls.length, calls);
    assert.equal(h.sentMessages.length, replies + 1);
    assert.equal(initial.id, after.id);
    assert.deepEqual(after.fields, { ...before.fields, cardText: content });
    assert.deepEqual(after.sampleRefs, before.sampleRefs);
    assert.deepEqual(after.draftBillRefs, before.draftBillRefs);
    assert.equal(getButtonCallbacks(h.sentMessages.at(-1)).filter(b => b.text === 'Tạo đơn').length, 1);
    const pickup = await send({ text: 'Giao nhận: Ghé lấy\n' + label });
    assert.equal(pickup.fields.shipping, 'Ghé lấy');
    const conflict = await send({ text: 'Giao nhận: Ghé lấy\nGiao nhận: Shop book ship\n' + label });
    assert.equal(conflict.fields.shipping, 'Ghé lấy');
    assert.ok(conflict.uncertainFields.shipping);
    assert.equal(getButtonCallbacks(h.sentMessages.at(-1)).some(b => b.text === 'Tạo đơn'), false);
    assert.equal(h.sentMessages.at(-1).text.split(conflict.uncertainFields.shipping).length, 2);
    await send({ text: '/confirm' });
    assert.equal(h.opsCalls.filter(c => c.name === 'createOrder').length, 0);
    const resolved = await send({ text: 'Giao nhận: Shop book ship' });
    assert.equal(resolved.uncertainFields.shipping, undefined);
    assert.equal(resolved.fields.shipping, 'Shop book ship');
    await send({ text: '/confirm' });
    const writes = h.opsCalls.filter(c => c.name === 'createOrder');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].payload.order.order_date, '2026-12-14');
    assert.equal(writes[0].payload.order.card_text, content);
    assert.equal(h.opsCalls.filter(c => c.name === 'getOrder').length, 1);
  });
}

test('C9 regression: one create button, one saved order and matching OPS readback', async () => {
  const { workerMod, d1Mod } = await loadModules();
  const h = createBotHarness({ deliveryContext: true, nowIso: '2026-12-13T16:00:00+07:00' });
  const actor = { id: OWNER_ID };
  const chat = { id: OWNER_ID, type: 'private' };
  const send = (id, text) => workerMod.handleTelegramWebhook(makeWebhookReq({ update_id: id,
    message: { message_id: id, chat, from: actor, text } }), h.env);
  await send(10, '/new');
  await send(11, 'Tên khách: QA MEEHOA BUTTON C9\nHoa: Bó hồng QA\nGiá: 400k\nNgày nhận: 23/12/2026\nGiờ: 15h\nGiao nhận: Shop book ship\nĐịa chỉ: 14/5 Đường Mẫu, Bình Thạnh\nNguồn: Facebook');
  const buttons = getButtonCallbacks(h.sentMessages.at(-1)).filter(b => b.text === 'Tạo đơn');
  assert.equal(buttons.length, 1);
  const click = makeWebhookReq({ update_id: 12, callback_query: { id: 'qa-c9', from: actor,
    message: { message_id: 11, chat }, data: buttons[0].callback_data } });
  await workerMod.handleTelegramWebhook(click, h.env);
  const drafts = await d1Mod.loadDrafts(h.db, OWNER_ID);
  assert.equal(drafts[drafts.__active].deliveryDateCheck, 'matched');
  const calls = h.opsCalls.filter(c => ['createOrder', 'getOrder'].includes(c.name));
  assert.deepEqual(calls.map(c => c.name), ['createOrder', 'getOrder']);
  assert.equal(calls[0].payload.order.order_date, '2026-12-23');
  assert.equal(calls[0].payload.order.order_time, '15:00');
  assert.equal(calls[0].payload.order.address, '14/5 Đường Mẫu, Bình Thạnh');
});

for (const aiMode of ['result', 'empty', 'unavailable']) {
  test('full order with embedded paid multiline card (#fbe075 pattern) separates card before AI, keeps customer/date/280k+10k and warns on past hour with AI ' + aiMode, async () => {
    const { workerMod, d1Mod, coreMod } = await loadModules();
    const fakeCustomer = 'QA KHÁCH 2352';
    const fakeAddress = '125 Đường Mẫu QA, Quận 1';
    const cardBody = 'From QA A\nBó hoa mẫu này là lời chúc thử hôm nay. Chúc mọi việc tốt đẹp!\nTo QA B';
    const fullMessage = [
      'Mẫu: Bó ly nhuộm 1 bông',
      '',
      'Bankfull 280k',
      '',
      'Page',
      '',
      `• ${fakeCustomer}`,
      '',
      '• 0900000000',
      '',
      '• Ngày & giờ nhận: 13/12',
      '',
      '• 13h',
      '',
      `• Nhận tại shop / Địa chỉ nhận: ${fakeAddress}`,
      '',
      '• Lấy Thiệp (+10k):',
      '',
      '',
      cardBody
    ].join('\n');

    const geminiFetcher = () => {
      if (aiMode === 'unavailable') return new Response('', { status: 503 });
      if (aiMode === 'empty') return makeSseResponse({});
      return makeSseResponse({
        flower: 'Bó ly nhuộm 1 bông',
        customer: 'From QA A',
        phone: '0900000000',
        date: '13/12',
        time: '13:00',
        shipping: 'Ghé lấy',
        address: fakeAddress,
        flowerTotal: 280000,
        orderSource: 'Page/IG',
        evidence: {
          customer: 'From QA A',
          date: 'Ngày & giờ nhận: 13/12',
          time: '13h',
          address: fakeAddress
        }
      });
    };

    const h = createBotHarness({ deliveryContext: true, nowIso: '2026-12-13T16:00:00+07:00', geminiFetcher });
    const actor = { id: OWNER_ID };
    const chat = { id: OWNER_ID, type: 'private' };
    const send = (id, text) => workerMod.handleTelegramWebhook(makeWebhookReq({
      update_id: id,
      message: { message_id: id, date: 1797150000 + id, chat, from: actor, text }
    }), h.env);

    await send(20, '/new');
    await send(21, fullMessage);

    assert.equal(h.geminiCalls.length, 1);
    const aiPromptPayload = JSON.stringify(h.geminiCalls[0].body);
    assert.equal(aiPromptPayload.includes('From QA A'), false, 'Card From line must be stripped before Gemini');
    assert.equal(aiPromptPayload.includes('lời chúc thử hôm nay'), false, 'Card wish must be stripped before Gemini');
    assert.equal(aiPromptPayload.includes('To QA B'), false, 'Card To line must be stripped before Gemini');

    const drafts = await d1Mod.loadDrafts(h.db, OWNER_ID);
    const activeIds = Object.keys(drafts).filter(k => !k.startsWith('__'));
    assert.equal(activeIds.length, 1, 'Exactly one draft must be stored');
    const draft = drafts[drafts.__active];
    assert.equal(draft.fields.customer, fakeCustomer);
    assert.equal(draft.fields.phone, '0900000000');
    assert.equal(draft.fields.flower, 'Bó ly nhuộm 1 bông');
    assert.equal(draft.fields.orderSource, 'Page/IG');
    assert.equal(draft.fields.date, '2026-12-13');
    assert.equal(draft.fields.time, '13:00');
    assert.equal(draft.fields.shipping, 'Shop book ship');
    assert.equal(draft.fields.address, fakeAddress);
    assert.equal(draft.fields.flowerTotal, '280000');
    assert.equal(draft.fields.paymentState, 'bankfull');
    assert.equal(draft.fields.reportedPaidAmount, 280000);
    assert.equal(draft.fields.card, true);
    assert.equal(draft.fields.cardQty, 1);
    assert.equal(draft.fields.cardText, cardBody);
    assert.equal(coreMod.computeDraftTotal(draft.fields), 290000);

    const previewMsg = h.sentMessages.at(-1);
    assert.match(previewMsg.text, /Giờ nhận 13:00 ngày 13\/12\/2026 đã qua/);
    assert.match(previewMsg.text, /Thiệp \(1\):<\/b> From QA A/);
    assert.match(previewMsg.text, /\(\+10\.000 đ\)/);
    assert.equal(previewMsg.text.split('+10.000 đ').length, 2, 'Card fee must be charged once');
    assert.match(previewMsg.text, /Tổng đơn:<\/b> 290\.000 đ/);
    const confirmBtns = getButtonCallbacks(previewMsg).filter(b => b.text === 'Tạo đơn');
    assert.equal(confirmBtns.length, 1);

    await workerMod.handleTelegramWebhook(makeWebhookReq({
      update_id: 22,
      callback_query: { id: 'qa-fbe075', from: actor, message: { message_id: 21, chat }, data: confirmBtns[0].callback_data }
    }), h.env);

    const calls = h.opsCalls.filter(c => ['createOrder', 'getOrder'].includes(c.name));
    assert.deepEqual(calls.map(c => c.name), ['createOrder', 'getOrder']);
    const saved = calls[0].payload.order;
    assert.equal(saved.customer, fakeCustomer);
    assert.equal(saved.order_date, '2026-12-13');
    assert.equal(saved.order_time, '13:00');
    assert.equal(saved.shipping, 'Shop book ship');
    assert.equal(saved.address, fakeAddress);
    assert.equal(saved.flower_total, 280000);
    assert.equal(saved.payment, 'Đã thanh toán đủ tiền hoa (Full)');
    assert.equal(saved.card, true);
    assert.equal(saved.card_qty, 1);
    assert.equal(saved.card_text, cardBody);

    const finalDrafts = await d1Mod.loadDrafts(h.db, OWNER_ID);
    assert.equal(finalDrafts[finalDrafts.__active].deliveryDateCheck, 'matched');
    const confirmReply = h.sentMessages.at(-1).text;
    assert.match(confirmReply, /TẠO ĐƠN THÀNH CÔNG/);
    assert.match(confirmReply, /280\.000 đ \(Tổng: 290\.000 đ\)/);
    assert.match(confirmReply, /Đã thu:<\/b> 280\.000 đ · <b>Còn thu:<\/b> 10\.000 đ/);
  });

  test('two-line date/time with explicit year preserves exact year across AI ' + aiMode, async () => {
    const { workerMod, d1Mod } = await loadModules();
    const geminiFetcher = () => {
      if (aiMode === 'unavailable') return new Response('', { status: 503 });
      if (aiMode === 'empty') return makeSseResponse({});
      return makeSseResponse({
        date: '2026-12-20',
        time: '15:00',
        evidence: { date: 'Ngày & giờ nhận: 20/12/2027', time: '15h' }
      });
    };
    const h = createBotHarness({ deliveryContext: true, nowIso: '2026-12-13T16:00:00+07:00', geminiFetcher });
    const actor = { id: OWNER_ID };
    const chat = { id: OWNER_ID, type: 'private' };
    const send = (id, text) => workerMod.handleTelegramWebhook(makeWebhookReq({
      update_id: id,
      message: { message_id: id, date: 1797151000 + id, chat, from: actor, text }
    }), h.env);

    await send(30, '/new');
    await send(31, [
      'Mẫu: Bó hồng mẫu QA',
      'Giá: 400k',
      'Page',
      '• QA KHÁCH YEAR',
      '• 0900000000',
      '• Ngày & giờ nhận:',
      '• 20/12/2027',
      '• 15h',
      '• Nhận tại shop / Địa chỉ nhận: 14/5 Đường Mẫu, Bình Thạnh'
    ].join('\n'));

    const drafts = await d1Mod.loadDrafts(h.db, OWNER_ID);
    const draft = drafts[drafts.__active];
    assert.equal(draft.fields.date, '2027-12-20');
    assert.equal(draft.fields.time, '15:00');
    assert.equal(draft.fields.customer, 'QA KHÁCH YEAR');
    assert.equal(draft.fields.address, '14/5 Đường Mẫu, Bình Thạnh');

    const btn = getButtonCallbacks(h.sentMessages.at(-1)).find(b => b.text === 'Tạo đơn');
    assert.ok(btn);
    await workerMod.handleTelegramWebhook(makeWebhookReq({
      update_id: 32,
      callback_query: { id: 'qa-year', from: actor, message: { message_id: 31, chat }, data: btn.callback_data }
    }), h.env);
    const finalDrafts = await d1Mod.loadDrafts(h.db, OWNER_ID);
    assert.equal(finalDrafts[finalDrafts.__active].deliveryDateCheck, 'matched');
    assert.equal(h.opsCalls.find(c => c.name === 'createOrder').payload.order.order_date, '2027-12-20');
  });

  test('separate paid card after photo, date edit, shipping edit preserves photo, 280k+10k and AI ' + aiMode, async () => {
    const { workerMod, d1Mod } = await loadModules();
    const geminiFetcher = () => {
      if (aiMode === 'unavailable') return new Response('', { status: 503 });
      if (aiMode === 'empty') return makeSseResponse({});
      return makeSseResponse({
        flower: 'Bó ly nhuộm 1 bông',
        customer: 'QA KHÁCH SEPARATE',
        phone: '0900000000',
        date: '13/12',
        time: '13:00',
        address: '14/5 Đường Mẫu, Bình Thạnh',
        flowerTotal: 280000,
        orderSource: 'Page/IG',
        evidence: { date: 'Ngày & giờ nhận: 13/12', time: '13h', address: '14/5 Đường Mẫu, Bình Thạnh' }
      });
    };
    const h = createBotHarness({ deliveryContext: true, nowIso: '2026-12-13T16:00:00+07:00', geminiFetcher });
    let seq = 7000;
    const send = async payload => {
      seq++;
      await workerMod.handleTelegramWebhook(makeWebhookReq({
        update_id: seq,
        message: { message_id: seq, date: 1797152000 + seq, from: { id: OWNER_ID }, chat: { id: OWNER_ID, type: 'private' }, ...payload }
      }), h.env);
      const drafts = await d1Mod.loadDrafts(h.db, OWNER_ID);
      return drafts[drafts.__active];
    };

    const initial = await send({
      photo: [{ file_id: 'qa-paid-card-photo', file_unique_id: 'qa-paid-unique' }],
      caption: [
        'Mẫu: Bó ly nhuộm 1 bông',
        'Bankfull 280k',
        'Page',
        '• QA KHÁCH SEPARATE',
        '• 0900000000',
        '• Ngày & giờ nhận: 13/12',
        '• 13h',
        '• Nhận tại shop / Địa chỉ nhận: 14/5 Đường Mẫu, Bình Thạnh'
      ].join('\n')
    });
    assert.equal(initial.sampleRefs.length, 1);
    assert.equal(initial.fields.date, '2026-12-13');
    assert.match(h.sentMessages.at(-1).text, /Giờ nhận 13:00 ngày 13\/12\/2026 đã qua/);

    const amendedDate = await send({ text: 'Ngày nhận: 21/12/2026' });
    assert.equal(amendedDate.fields.date, '2026-12-21');
    const amendedShip = await send({ text: 'Giao nhận: Ghé lấy' });
    assert.equal(amendedShip.fields.shipping, 'Ghé lấy');

    const cardContent = 'From QA A\nBó hoa mẫu này là lời chúc thử hôm nay. Chúc mọi việc tốt đẹp!\nTo QA B';
    const callsBeforeCard = h.geminiCalls.length;
    const afterCard = await send({ text: '• Lấy Thiệp (+10k):\n\n\n' + cardContent });
    assert.equal(h.geminiCalls.length, callsBeforeCard, 'Standalone card message must not invoke Gemini');
    assert.equal(afterCard.id, initial.id);
    assert.equal(afterCard.sampleRefs.length, 1);
    assert.equal(afterCard.fields.date, '2026-12-21');
    assert.equal(afterCard.fields.shipping, 'Ghé lấy');
    assert.equal(afterCard.fields.address, '14/5 Đường Mẫu, Bình Thạnh');
    assert.equal(afterCard.fields.card, true);
    assert.equal(afterCard.fields.cardQty, 1);
    assert.equal(afterCard.fields.cardText, cardContent);

    const btn = getButtonCallbacks(h.sentMessages.at(-1)).find(b => b.text === 'Tạo đơn');
    assert.ok(btn);
    await workerMod.handleTelegramWebhook(makeWebhookReq({
      update_id: ++seq,
      callback_query: { id: 'qa-sep-paid', from: { id: OWNER_ID }, message: { message_id: seq - 1, chat: { id: OWNER_ID, type: 'private' } }, data: btn.callback_data }
    }), h.env);

    const creates = h.opsCalls.filter(c => c.name === 'createOrder');
    assert.equal(creates.length, 1);
    assert.equal(creates[0].payload.order.order_date, '2026-12-21');
    assert.equal(creates[0].payload.order.card, true);
    assert.equal(creates[0].payload.order.card_qty, 1);
    assert.equal(creates[0].payload.order.card_text, cardContent);
    assert.equal(creates[0].payload.order.payment, 'Đã thanh toán đủ tiền hoa (Full)');
    assert.equal(h.opsCalls.filter(c => c.name === 'getOrder').length, 1);
    const confirmReply = h.sentMessages.at(-1).text;
    assert.match(confirmReply, /280\.000 đ \(Tổng: 290\.000 đ\)/);
    assert.match(confirmReply, /Đã thu:<\/b> 280\.000 đ · <b>Còn thu:<\/b> 10\.000 đ/);
  });
}
