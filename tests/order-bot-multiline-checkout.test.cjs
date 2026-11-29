const assert = require('node:assert/strict');
const test = require('node:test');

const parse = async (text, draft = { fields: {} }) => {
  const { applyFields } = await import('../order-bot/core.mjs');
  return applyFields(draft, text, { referenceDate: new Date('2026-10-25T12:00:00+07:00') }).draft;
};

test('preserves the quoted multiline card and the date inside it', async () => {
  const poem = '“Gửi em,\n\nĐông tới rồi.\nNgày mai trời mưa.\n01/11/2026”';
  const { fields } = await parse(`Ngày: 29/10/2026\nĐịa chỉ nhận: 25 Nguyễn Trãi (tự book Grab)\nThiệp:\n\n${poem}\nGiờ: 15h`);
  assert.equal(fields.cardText, poem);
  assert.equal(fields.cardQty, 1);
  assert.equal(fields.date, '2026-10-29');
  assert.equal(fields.time, '15:00');
  assert.equal(fields.shipping, 'Khách tự book');
});

test('preserves all lines under Mẫu and still reads price, delivery and customer on later lines', async () => {
  const brief = 'Chủ đề galaxy, tone đen, hồng, tím.\nMuốn đổi mẫu hoa ly.\nBudget 1tr5 cho 3 bó.\n• 1 bó 600k\n• 2 bó 450k';
  const { fields } = await parse(`-Mẫu:\n${brief}\n- Tổng 1.500.000 cọc 750k\n—\nMai 0900000000\nNhận 15h ngày 29/10\nĐịa chỉ: 25 Nguyễn Trãi`);
  assert.equal(fields.flower, brief);
  assert.equal(fields.customer, 'Mai');
  assert.equal(fields.flowerTotal, '1500000');
  assert.equal(fields.depositAmount, 750000);
  assert.equal(fields.date, '2026-10-29');
  assert.equal(fields.time, '15:00');
  assert.equal(fields.shipping, 'Shop book ship');
});

test('Full Paid totals and OPS payload count shipping once and keep extras as outstanding', async () => {
  const { computeDraftTotal } = await import('../order-bot/core.mjs');
  const { callCreateOrder } = await import('../order-bot/cloudflare/ops-client.mjs');
  const sample = { data: 'data:image/jpeg;base64,AAA=' };
  const draft = await parse('Fullpaid 534k (hoa 500k, ship 34k)\nĐịa chỉ: 25 Nguyễn Trãi');
  const send = async (orderDraft, partial = false) => {
    let order;
    await callCreateOrder('https://ops.example.test/api-core', 'fixture', orderDraft, [sample], partial ? [sample] : [],
      async (_url, req) => {
        order = JSON.parse(req.body).payload.order;
        return Response.json({ ok: true, orderId: 'MEE-FIXTURE' });
      }, { fullPaidBillFiles: partial ? [] : [sample] });
    return order;
  };
  assert.equal(computeDraftTotal(draft.fields), 534000);
  const separate = await parse('Fullpaid:\n534k\nHoa: 500k\nShip: 34k\nĐịa chỉ: 25 Nguyễn Trãi');
  assert.equal(computeDraftTotal(separate.fields), 534000);
  assert.equal(separate.fields.fullPaidBaseAmount, 534000);

  const full = await send(draft);
  assert.equal(full.flower_total, 500000);
  assert.equal(full.ship_fee, 34000);
  assert.equal(full.fullPaidRequested, true);

  const withExtras = await parse('Thiệp: Chúc mừng\nThêm charm 20k', draft);
  assert.equal(computeDraftTotal(withExtras.fields), 564000);
  const partial = await send(withExtras, true);
  assert.equal(partial.fullPaidRequested, false);
  assert.equal(partial.payment, 'Đã cọc 534.000 đ');
  assert.equal(partial.unverifiedBillFiles.length, 1);
});

test('success keyboard links to the exact order and retains the new order button', async () => {
  const { buildPostSubmitReplyMarkup } = await import('../order-bot/cloudflare/worker.mjs');
  const keyboard = buildPostSubmitReplyMarkup({ opsOrderId: 'MEE-FIXTURE' }, 'https://ops.example.test/');
  assert.equal(keyboard.inline_keyboard[0][0].url, 'https://ops.example.test/?order=MEE-FIXTURE');
  assert.equal(keyboard.inline_keyboard[1][0].text, 'Tạo đơn khác');
});

test('groups every text field across lines and parses scalar values below their labels', async () => {
  const { fields } = await parse([
    'Khách:', 'Mai Anh',
    'Mẫu: Bó hồng', 'Tông tím pastel.',
    'Địa chỉ: 25 Nguyễn Trãi', 'Phường Bến Thành, TP.HCM (tự book Grab)',
    'SĐT:', '0900000000',
    'Giờ:', '15h',
    'Ngày:', '29/10/2026',
    'Tiền hoa:', '500k',
    'Ghi chú: Gói kỹ', '', 'Tránh giấy bóng.',
    'Tag note free:', 'Gửi em,', 'Giữ nụ cười.',
    'Nội dung thiệp: Mến tặng em', '  01/11/2026',
    'Banner:', 'Chúc mừng', 'Ngày khai trương',
    'Charm note: Nơ bạc', 'Gắn cạnh mép.',
    'Paper note:', 'Giấy lụa', 'Gấp hai lớp.',
    'Phí charm:', '20k'
  ].join('\n'));

  assert.equal(fields.customer, 'Mai Anh');
  assert.equal(fields.flower, 'Bó hồng\nTông tím pastel.');
  assert.equal(fields.address, '25 Nguyễn Trãi\nPhường Bến Thành, TP.HCM (tự book Grab)');
  assert.equal(fields.shipping, 'Khách tự book');
  assert.equal(fields.phone, '0900000000');
  assert.equal(fields.date, '2026-10-29');
  assert.equal(fields.time, '15:00');
  assert.equal(fields.flowerTotal, '500000');
  assert.equal(fields.note, 'Gói kỹ\n\nTránh giấy bóng.');
  assert.equal(fields.tagNoteFree, 'Gửi em,\nGiữ nụ cười.');
  assert.match(fields.cardText, /Mến tặng em\n\s*01\/11\/2026/);
  assert.equal(fields.bannerText, 'Chúc mừng\nNgày khai trương');
  assert.equal(fields.charmText, 'Nơ bạc\nGắn cạnh mép.');
  assert.equal(fields.paperText, 'Giấy lụa\nGấp hai lớp.');
  assert.equal(fields.charmFee, '20000');
});
