'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { PGlite } = require('@electric-sql/pglite');

const ROOT = path.resolve(__dirname, '..');
const PROD_OPS_URL = 'https://zxnfhshnavbmvdthrmrd.supabase.co/functions/v1/meehoasg-api-core';
const OWNER_ID = 5252724920;
const WEBHOOK_SECRET = 'req_order_source_secret_64hex';
const VALID_JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.ordersource.sig';
const CMUI_SESSION = 'd'.repeat(64);
const SERVICE_KEY = 'test-service-role-key-ordersource';
const R2_BUCKET = 'meehoasg-website-media';

const sha256Hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function futureDate(daysAhead = 2) {
  const dt = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return { iso: `${y}-${m}-${d}`, dmy: `${d}/${m}/${y}` };
}

function evidenceSignature(actor, requestId, bucket, filePath, expiresAt, storage = 'r2') {
  const parts = [actor, requestId, bucket, filePath, String(expiresAt)];
  if (storage === 'r2' || storage === 'r2-backup') parts.push(storage);
  return crypto.createHmac('sha256', `meehoa-upload-proof-v1:${SERVICE_KEY}`)
    .update(parts.join('|'))
    .digest('hex');
}

async function loadModules() {
  const [workerMod, coreMod, opsClient, d1Store, geminiMod, supaOps] = await Promise.all([
    import(pathToFileURL(path.join(ROOT, 'order-bot/cloudflare/worker.mjs')).href),
    import(pathToFileURL(path.join(ROOT, 'order-bot/core.mjs')).href),
    import(pathToFileURL(path.join(ROOT, 'order-bot/cloudflare/ops-client.mjs')).href),
    import(pathToFileURL(path.join(ROOT, 'order-bot/cloudflare/d1-store.mjs')).href),
    import(pathToFileURL(path.join(ROOT, 'order-bot/cloudflare/gemini.mjs')).href),
    import(pathToFileURL(path.join(ROOT, 'supabase/functions/_shared/operations.js')).href)
  ]);
  return { workerMod, coreMod, opsClient, d1Store, geminiMod, supaOps };
}

function createBotD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(fs.readFileSync(path.join(ROOT, 'order-bot/cloudflare/schema.sql'), 'utf8'));
  return {
    prepare(sql) {
      const bindStmt = (args = []) => ({
        bind: (...a) => bindStmt(a),
        first: async () => sqlite.prepare(sql).get(...args) || null,
        all: async () => ({ results: sqlite.prepare(sql).all(...args), success: true }),
        run: async () => ({ success: true, meta: { changes: Number(sqlite.prepare(sql).run(...args).changes || 0) } })
      });
      return bindStmt([]);
    }
  };
}

function createMockR2() {
  const map = new Map();
  return {
    _map: map,
    async put(key, val, opts) {
      const bytes = val instanceof Uint8Array
        ? val
        : (val instanceof ArrayBuffer ? new Uint8Array(val) : new Uint8Array(Buffer.from(val)));
      map.set(key, { bytes, httpMetadata: opts?.httpMetadata || {} });
      return { key };
    },
    async get(key) {
      const item = map.get(key);
      if (!item) return null;
      return {
        key,
        body: item.bytes,
        httpMetadata: item.httpMetadata,
        async arrayBuffer() {
          return item.bytes.buffer.slice(item.bytes.byteOffset, item.bytes.byteOffset + item.bytes.byteLength);
        }
      };
    },
    async delete(key) {
      map.delete(key);
    }
  };
}

async function createPreMigrationOpsPg() {
  const pg = new PGlite();
  await pg.exec(
    'create role anon; create role authenticated; create role service_role; ' +
    'create schema storage; ' +
    'create table storage.buckets(id text primary key, name text, public boolean, file_size_limit integer, allowed_mime_types text[]);'
  );
  await pg.exec(fs.readFileSync(path.join(ROOT, 'supabase/schema.sql'), 'utf8'));
  await pg.exec('alter table public.orders drop column if exists unverified_bill_urls;');
  for (const f of fs.readdirSync(path.join(ROOT, 'supabase/migrations')).sort()) {
    if (!f.endsWith('.sql') || f.startsWith('20261121120000_') || f.startsWith('20261127000000_')) continue;
    await pg.exec(fs.readFileSync(path.join(ROOT, 'supabase/migrations', f), 'utf8'));
  }
  await pg.exec(
    "insert into public.app_users(username, password_hash, display_name, role, active) values " +
    "('admin','h','Meehoa_Manage','ADMIN',true), ('cmui','h','C Mụi','THO_OPS',true);"
  );
  await pg.query(
    "insert into public.app_sessions(token_hash, username, expires_at) values ($1, 'cmui', now() + interval '30 days')",
    [sha256Hex(CMUI_SESSION)]
  );
  return pg;
}

function createLiveV33Ops(pg, supaOps) {
  const r2Store = new Map();
  const stats = { createPayloads: [] };

  const verifyStagedUploads = async ({ actor, requestId, samples = [], bills = [] }) => {
    const check = (item, kind) => {
      const bucket = kind === 'sample' ? 'order-images' : 'settlement-bills';
      const filePath = String(item?.path || '').trim();
      const expiresAt = Number(item?.expiresAt);
      const proof = String(item?.proof || '').trim();
      const storage = item?.storage === 'r2' ? 'r2' : 'supabase';
      const expected = evidenceSignature(actor, requestId, bucket, filePath, expiresAt, storage);
      if (expected !== proof) throw new Error('UPLOAD_CLAIM_INVALID');
      const objectKey = `${bucket}/${filePath}`;
      if (!r2Store.has(objectKey)) throw new Error('R2_UPLOAD_NOT_READY');
      return `r2://${R2_BUCKET}/${objectKey}`;
    };
    return {
      samples: samples.map(s => check(s, 'sample')),
      previews: samples.map(s => (s.preview ? check(s.preview, 'sample') : '')).filter(Boolean),
      bills: bills.map(b => check(b, 'bill'))
    };
  };

  const fetcher = async (url, init = {}) => {
    const urlStr = String(url || '');
    if (urlStr.startsWith(`https://r2-mock.meehoasg.test/${R2_BUCKET}/`) && String(init.method || 'GET').toUpperCase() === 'PUT') {
      const objectKey = new URL(urlStr).pathname.slice(`/${R2_BUCKET}/`.length);
      r2Store.set(objectKey, { bytes: new Uint8Array(init.body) });
      return new Response('', { status: 200 });
    }
    const hdrs = init.headers || {};
    if ((hdrs.Authorization || hdrs.authorization) !== `Bearer ${VALID_JWT}` || hdrs.apikey !== VALID_JWT) {
      return new Response(JSON.stringify({ code: 401, message: 'Invalid JWT' }), { status: 401 });
    }
    const body = JSON.parse(init.body || '{}');
    const { name, payload = {} } = body;
    const sess = (await pg.query(
      'select s.username, u.display_name, u.role, u.active from public.app_sessions s join public.app_users u on u.username = s.username where s.token_hash = $1 limit 1',
      [sha256Hex(String(payload.token || '').trim())]
    )).rows[0];
    if (!sess || !sess.active) return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), { status: 200 });
    const user = { username: sess.username, display_name: sess.display_name, role: sess.role, active: sess.active };

    if (name === 'getOrderRules') {
      return new Response(JSON.stringify({ ok: false, message: 'Thao tác không được hỗ trợ.' }), { status: 200 });
    }
    if (name === 'prepareOrderUploads') {
      const expiresAt = Date.now() + 14 * 60 * 1000;
      const tickets = [];
      for (let i = 0; i < Number(payload.samples || 0); i++) {
        const filePath = `${crypto.randomUUID()}.jpg`;
        const previewPath = filePath.replace(/\.jpg$/, '.preview.jpg');
        tickets.push({
          kind: 'sample',
          path: filePath,
          storage: 'r2',
          expiresAt,
          proof: evidenceSignature(user.username, payload.requestId, 'order-images', filePath, expiresAt, 'r2'),
          uploadUrl: `https://r2-mock.meehoasg.test/${R2_BUCKET}/order-images/${filePath}?sig=1`,
          preview: {
            path: previewPath,
            storage: 'r2',
            expiresAt,
            proof: evidenceSignature(user.username, payload.requestId, 'order-images', previewPath, expiresAt, 'r2'),
            uploadUrl: `https://r2-mock.meehoasg.test/${R2_BUCKET}/order-images/${previewPath}?sig=1`
          }
        });
      }
      return new Response(JSON.stringify({ ok: true, tickets }), { status: 200 });
    }
    if (name === 'createOrder') {
      stats.createPayloads.push(payload);
      const opService = supaOps.createOperationService({
        db: async (ep, _q, _m, rpcBody) => {
          if (ep === 'rpc/mee_ops_lookup') {
            return (await pg.query('select public.mee_ops_lookup($1,$2,$3,$4) as res', [rpcBody.p_actor, rpcBody.p_request_id, rpcBody.p_action, rpcBody.p_fingerprint])).rows[0].res;
          }
          if (ep === 'rpc/mee_ops_mutate') {
            return (await pg.query('select public.mee_ops_mutate($1,$2,$3,$4,$5::jsonb) as res', [rpcBody.p_actor, rpcBody.p_request_id, rpcBody.p_action, rpcBody.p_fingerprint, JSON.stringify(rpcBody.p_input)])).rows[0].res;
          }
          throw new Error(ep);
        },
        one: async () => null,
        uploadImages: async (files, bucket) => files.map(() => `r2://${R2_BUCKET}/${bucket}/${crypto.randomUUID()}.jpg`),
        verifyStagedUploads,
        sha256: async (s) => sha256Hex(s),
        newId: (prefix) => `${prefix}-${crypto.randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase()}`
      });
      const res = await opService.run('createOrder', payload, user);
      if (res.ok && res.orderId) {
        const row = (await pg.query('select *, public.mee_ops_total(orders) total, public.mee_ops_paid(orders) paid, public.mee_ops_debt(orders) debt from public.orders where id = $1', [res.orderId])).rows[0];
        res.order = {
          id: row.id,
          updatedAt: row.updated_at.toISOString(),
          customer: row.customer,
          phone: row.phone,
          orderSource: row.order_source,
          flower: row.flower,
          date: row.order_date instanceof Date ? row.order_date.toISOString().slice(0, 10) : String(row.order_date),
          time: String(row.order_time).slice(0, 5),
          shipping: row.shipping,
          flowerTotal: Number(row.flower_total),
          totalDue: Number(row.total),
          payment: row.payment,
          paid: Number(row.paid),
          debt: Number(row.debt),
          sale: 'C Mụi',
          saleUsername: row.sale,
          imageUrls: row.image_urls || []
        };
      }
      return new Response(JSON.stringify(res), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: false, message: 'Thao tác không được hỗ trợ.' }), { status: 200 });
  };

  return { fetcher, stats };
}

function makeWebhookReq(update) {
  return new Request('https://meehoa-order-bot.meehoasg.workers.dev/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET },
    body: JSON.stringify(update)
  });
}

describe('Required Order Source (Nguồn đơn)', () => {
  test('1. Parses canonical OPS sources & Vietnamese aliases while NEVER confusing Ghé lấy with Khách ghé tiệm or treating source as customer name', async () => {
    const { coreMod } = await loadModules();
    const target = futureDate(2);

    assert.deepEqual(coreMod.ORDER_SOURCE_VALUES, ['Threads', 'TikTok', 'Page/IG', 'Zalo', 'Google Map', 'Khách ghé tiệm']);

    const cases = [
      ['Nguồn: Threads', 'Threads'],
      ['nguồn đơn: tt', 'TikTok'],
      ['kênh: instagram', 'Page/IG'],
      ['Nguồn: Facebook', 'Page/IG'],
      ['Nguồn: zl', 'Zalo'],
      ['nguồn khách: gg maps', 'Google Map'],
      ['Nguồn: vãng lai', 'Khách ghé tiệm'],
      ['TikTok', 'TikTok'],
      ['Page/IG', 'Page/IG'],
      ['Zalo', 'Zalo'],
      ['Google Map', 'Google Map'],
      ['Khách ghé tiệm', 'Khách ghé tiệm']
    ];
    for (const [input, expected] of cases) {
      const res = coreMod.applyFields({ id: 'd-src', fields: {}, uncertainFields: {} }, input);
      assert.equal(res.draft.fields.orderSource, expected, `Input "${input}" must map to "${expected}"`);
      assert.equal(res.draft.fields.customer, undefined, `Source line "${input}" must NEVER become customer name`);
    }

    // "Ghé lấy" / "Nhận tại shop" sets shipping ONLY and leaves orderSource missing
    const pickupRes = coreMod.applyFields(
      { id: 'd-pickup', fields: {}, uncertainFields: {} },
      `Khách: Minh Phát\nMẫu: Ly 1 bông\nTổng 260k\n${target.dmy}\n10h\nNhận tại shop`
    );
    assert.equal(pickupRes.draft.fields.shipping, 'Ghé lấy');
    assert.equal(pickupRes.draft.fields.orderSource, undefined, 'Nhận tại shop / Ghé lấy must NOT guess Khách ghé tiệm');
    assert.ok(coreMod.requiredMissing(pickupRes.draft).includes('nguồn đơn'));

    // Invalid source triggers uncertainFields and blocks confirmation
    const badRes = coreMod.applyFields(
      {
        id: 'd-bad-src',
        fields: {
          customer: 'Lan', flower: 'Bó hồng', flowerTotal: '350000',
          date: target.iso, time: '14:00', shipping: 'Ghé lấy'
        },
        uncertainFields: {}
      },
      'Nguồn: Shopee'
    );
    assert.ok(badRes.draft.uncertainFields.orderSource);
    assert.equal(coreMod.isConfirmable(badRes.draft), false);
  });

  test('2. Missing shipping + missing orderSource guides step-by-step buttons (Shipping -> 6 Nguồn đơn -> Tạo đơn) and guards stale versions, saving to OPS v33 PG', async () => {
    const { workerMod, d1Store, supaOps } = await loadModules();
    const pg = await createPreMigrationOpsPg();
    const botD1 = createBotD1();
    const botR2 = createMockR2();
    const ops = createLiveV33Ops(pg, supaOps);
    const sent = [];
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9]);
    let msgCounter = 0;

    const env = {
      ENVIRONMENT: 'production',
      DB: botD1,
      MEDIA_R2: botR2,
      BOT_TOKEN: 'tok',
      TELEGRAM_SECRET_TOKEN: WEBHOOK_SECRET,
      ALLOWED_USER_IDS: String(OWNER_ID),
      OPS_API_URL: PROD_OPS_URL,
      OPS_TOKEN: CMUI_SESSION,
      OPS_SUPABASE_ANON_KEY: VALID_JWT,
      OPS_SERVICE: { fetch: ops.fetcher },
      TELEGRAM_FETCHER: async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/getFile')) return new Response(JSON.stringify({ ok: true, result: { file_path: 'photos/s.jpg', file_size: jpegBytes.length } }));
        if (u.includes('/file/bot')) return new Response(jpegBytes, { status: 200 });
        if (u.includes('/sendMessage')) {
          msgCounter += 1;
          sent.push({ messageId: msgCounter, ...JSON.parse(init.body || '{}') });
          return new Response(JSON.stringify({ ok: true, result: { message_id: msgCounter } }));
        }
        return new Response(JSON.stringify({ ok: true, result: true }));
      }
    };

    try {
      const target = futureDate(2);
      // 1. Photo + caption missing BOTH shipping and orderSource -> shows 3 shipping buttons
      await workerMod.handleTelegramWebhook(makeWebhookReq({
        update_id: 91001,
        message: {
          message_id: 1, chat: { id: OWNER_ID, type: 'private' }, from: { id: OWNER_ID },
          photo: [{ file_id: 'f_src1', file_unique_id: 'u_src1' }],
          caption: `Khách: Thảo Vy\nSĐT: 0909777888\nMẫu: Bó tulip trắng\nTổng 450k cọc 250k\n${target.dmy}\n16h`
        }
      }), env);

      const msg1 = sent.at(-1);
      assert.ok(msg1.text.includes('Còn thiếu:'));
      assert.ok(msg1.text.includes('nguồn đơn'));
      const flat1 = msg1.reply_markup.inline_keyboard.flat();
      assert.deepEqual(flat1.map(b => b.text), ['Shop book ship', 'Khách tự book', 'Ghé lấy']);

      // Trying /confirm before selecting shipping & source must fail closed
      await workerMod.handleTelegramWebhook(makeWebhookReq({
        update_id: 91002,
        message: { message_id: 2, chat: { id: OWNER_ID, type: 'private' }, from: { id: OWNER_ID }, text: '/confirm' }
      }), env);
      assert.equal(ops.stats.createPayloads.length, 0);

      // 2. Tap "Ghé lấy" -> now shipping is set, still missing orderSource -> shows all 6 source buttons (and <= 64 bytes)
      const pickupBtn = flat1.find(b => b.text === 'Ghé lấy');
      await workerMod.handleTelegramWebhook(makeWebhookReq({
        update_id: 91003,
        callback_query: { id: 'cb_1', from: { id: OWNER_ID }, message: { message_id: msg1.messageId, chat: { id: OWNER_ID, type: 'private' } }, data: pickupBtn.callback_data }
      }), env);

      const msg2 = sent.at(-1);
      assert.ok(msg2.text.includes('Còn thiếu: nguồn đơn'));
      const flat2 = msg2.reply_markup.inline_keyboard.flat();
      assert.deepEqual(
        flat2.map(b => b.text),
        ['Threads', 'TikTok', 'Page/IG', 'Zalo', 'Google Map', 'Khách ghé tiệm', 'Sửa thông tin', 'Hủy nháp']
      );
      for (const b of flat2) {
        assert.ok(Buffer.byteLength(b.callback_data, 'utf8') <= 64, `Callback too long: ${b.callback_data}`);
      }

      // 3. Tap "Page/IG" -> sets orderSource, increments version, shows Tạo đơn
      const pageIgBtn = flat2.find(b => b.text === 'Page/IG');
      await workerMod.handleTelegramWebhook(makeWebhookReq({
        update_id: 91004,
        callback_query: { id: 'cb_2', from: { id: OWNER_ID }, message: { message_id: msg2.messageId, chat: { id: OWNER_ID, type: 'private' } }, data: pageIgBtn.callback_data }
      }), env);

      const msg3 = sent.at(-1);
      assert.ok(msg3.text.includes('<b>Nguồn:</b> Page/IG'));
      const flat3 = msg3.reply_markup.inline_keyboard.flat();
      const createBtn = flat3.find(b => b.text === 'Tạo đơn');
      assert.ok(createBtn, 'Tạo đơn must appear once orderSource is selected');

      // Stale click on older Zalo button from msg2 must be rejected cleanly without changing Page/IG!
      const staleZaloBtn = flat2.find(b => b.text === 'Zalo');
      await workerMod.handleTelegramWebhook(makeWebhookReq({
        update_id: 91005,
        callback_query: { id: 'cb_3', from: { id: OWNER_ID }, message: { message_id: msg2.messageId, chat: { id: OWNER_ID, type: 'private' } }, data: staleZaloBtn.callback_data }
      }), env);
      assert.match(sent.at(-1).text, /hết hiệu lực/i);
      const loaded = await d1Store.loadDrafts(botD1, OWNER_ID);
      assert.equal(loaded[loaded.__active].fields.orderSource, 'Page/IG');

      // 4. Tap Tạo đơn -> creates OPS order with order_source = 'Page/IG' and requireOrderSource: true
      await workerMod.handleTelegramWebhook(makeWebhookReq({
        update_id: 91006,
        callback_query: { id: 'cb_4', from: { id: OWNER_ID }, message: { message_id: msg3.messageId, chat: { id: OWNER_ID, type: 'private' } }, data: createBtn.callback_data }
      }), env);

      assert.equal(ops.stats.createPayloads.length, 1);
      assert.equal(ops.stats.createPayloads[0].order.orderSource, 'Page/IG');
      assert.equal(ops.stats.createPayloads[0].order.order_source, 'Page/IG');
      assert.equal(ops.stats.createPayloads[0].order.requireOrderSource, true);

      const pgRow = (await pg.query('select id, order_source from public.orders')).rows[0];
      assert.equal(pgRow.order_source, 'Page/IG');
      assert.ok(sent.at(-1).text.includes('<b>Nguồn:</b> Page/IG'));
    } finally {
      await pg.close();
    }
  });

  test('3. Gemini extraction supports orderSource, normalizes aliases, and rejects hallucinated invalid sources', async () => {
    const { workerMod, coreMod, geminiMod } = await loadModules();
    assert.ok(geminiMod.ALLOWED_AI_FIELDS.has('orderSource'));
    assert.ok(geminiMod.ORDER_EXTRACTION_RESPONSE_SCHEMA.properties.orderSource);

    const target = futureDate(2);
    const botD1 = createBotD1();
    const botR2 = createMockR2();
    const sent = [];
    const env = {
      ENVIRONMENT: 'production',
      DB: botD1,
      MEDIA_R2: botR2,
      BOT_TOKEN: 'tok',
      TELEGRAM_SECRET_TOKEN: WEBHOOK_SECRET,
      ALLOWED_USER_IDS: String(OWNER_ID),
      GEMINI_API_KEY: 'AIzaFakeKey',
      GEMINI_MODEL: 'gemini-3.5-flash-lite',
      GEMINI_FETCHER: async (_u, init = {}) => {
        const body = String(init.body || '');
        const mock = body.includes('Shopee')
          ? { customer: 'Minh', flower: 'Bó hồng', flowerTotal: 350000, date: target.dmy, time: '14:00', shipping: 'Ghé lấy', orderSource: 'Shopee' }
          : { customer: 'Minh', flower: 'Bó hồng', flowerTotal: 350000, date: target.dmy, time: '14:00', shipping: 'Ghé lấy', orderSource: 'Facebook' };
        return new Response(`data: ${JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(mock) }] } }] })}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
      GEMINI_OPTIONS: { maxRetries: 0, baseDelayMs: 0 },
      TELEGRAM_FETCHER: async (url, init = {}) => {
        if (String(url).includes('/getFile')) return new Response(JSON.stringify({ ok: true, result: { file_path: 'photos/g.jpg', file_size: 4 } }));
        if (String(url).includes('/file/bot')) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { status: 200 });
        if (String(url).includes('/sendMessage')) sent.push(JSON.parse(init.body || '{}'));
        return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }));
      }
    };

    // Valid alias from AI ("Facebook") -> normalized to "Page/IG"
    const rOk = await workerMod.mergeAiFallback(
      { id: 'd-ai-ok', fields: {}, uncertainFields: {} },
      'khách Minh nhắn trên facebook đặt bó hồng 350k',
      coreMod.applyFields({ id: 'd-ai-ok', fields: {}, uncertainFields: {} }, 'khách Minh nhắn trên facebook đặt bó hồng 350k'),
      env,
      coreMod.DEFAULT_OPS_ORDER_RULES
    );
    assert.equal(rOk.draft.fields.orderSource, 'Page/IG');

    // Invalid source from AI ("Shopee") -> blocked cleanly, never stored
    const rBad = await workerMod.mergeAiFallback(
      { id: 'd-ai-bad', fields: {}, uncertainFields: {} },
      'khách Minh đặt qua Shopee bó hồng 350k',
      coreMod.applyFields({ id: 'd-ai-bad', fields: {}, uncertainFields: {} }, 'khách Minh đặt qua Shopee bó hồng 350k'),
      env,
      coreMod.DEFAULT_OPS_ORDER_RULES
    );
    assert.equal(rBad.draft.fields.orderSource, undefined);
  });
});
