const DATE_TOKEN = /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}(?:[/-]\d{4})?)\b/g;
const DATE_LABEL = /^(?:(?:sửa|đổi|chốt|xác nhận)\s+)?(?:(?:ngày(?:\s*(?:&|và|\/)?\s*giờ)?|thời\s*gian)(?:\s+(?:nhận|giao|lấy)(?:\s+hoa)?)?|date)(?:\s*[:：=]\s*|\s+)/iu;
const BARE_DATE_LABEL = /^(?:(?:sửa|đổi|chốt|xác nhận)\s+)?(?:(?:ngày(?:\s*(?:&|và|\/)?\s*giờ)?|thời\s*gian)(?:\s+(?:nhận|giao|lấy)(?:\s+hoa)?)?|date)\s*[:：=]?\s*$/iu;
const ADDRESS_LABEL = /(?:^|[;,\s]\s*)(?:địa chỉ(?:\s+(?:nhận|giao(?:\s+hàng)?))?|đc|d\/c|số nhà|giao (?:tại|đến))\s*:?\s*/iu;
const ADDRESS_HINT = /(?:(?:^|[^\p{L}])(?:đường|phường|quận|hẻm|ngõ|chung cư|hcm)(?=$|[^\p{L}])|(?:^|\s)[pq]\s*\.\s*\d)/iu;
const NON_DELIVERY_LINE = /^(?:ghi chú|lưu ý|(?:(?:lấy|thêm|kèm|đặt|nội dung)\s+)?thiệp(?:\s*\([^)]*\))?|banner|tag(?:\s*note(?:\s*free)?)?|note|sđt|điện thoại)\s*[:：]/iu;
const RELATIVE = /^(?:ngày\s+)?(?:hôm nay|ngày mai|mai)$/iu;

export function isCanonicalDeliveryDate(value) {
  if (typeof value !== 'string' || !/^[2-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const instant = new Date(value + 'T00:00:00Z');
  return Number.isFinite(+instant) && instant.toISOString().slice(0, 10) === value;
}

function localDate(referenceDate, delta = 0) {
  const validRef = referenceDate && Number.isFinite(+new Date(referenceDate)) ? new Date(referenceDate) : new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(validRef);
  const part = type => parts.find(p => p.type === type).value;
  return new Date(Date.UTC(+part('year'), +part('month') - 1, +part('day') + delta)).toISOString().slice(0, 10);
}

export function groundedDeliveryDate(value, referenceDate) {
  const s = String(value || '').trim();
  if (isCanonicalDeliveryDate(s)) return s;
  if (/^hôm nay$/iu.test(s)) return localDate(referenceDate);
  if (/^(?:ngày\s+)?mai$/iu.test(s)) return localDate(referenceDate, 1);
  const match = /^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{4}))?$/.exec(s);
  if (!match) return null;
  const today = localDate(referenceDate);
  const date = [match[3] || today.slice(0, 4), match[2].padStart(2, '0'), match[1].padStart(2, '0')].join('-');
  if (!isCanonicalDeliveryDate(date)) return null;
  // A missing year is never inferred by silently moving the date into next year.
  return !match[3] && date < today ? null : date;
}

const normalize = s => String(s || '').toLocaleLowerCase('vi').replace(/\s+/gu, ' ').trim();
const stripBullets = s => String(s || '').replace(/^[ \t]*[-*•]\s*/gmu, '');

function candidateSpans(text) {
  const spans = [];
  let pendingDateLabel = false;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim().replace(/^[-*•]\s*/, '').trim();
    if (!line) continue;
    if (NON_DELIVERY_LINE.test(line)) {
      pendingDateLabel = false;
      continue;
    }
    if (BARE_DATE_LABEL.test(line)) {
      pendingDateLabel = true;
      continue;
    }
    const label = line.match(DATE_LABEL);
    const addressIndex = line.search(ADDRESS_LABEL);
    const implicitAddress = line.search(/[,;]\s*\d{1,5}\/\d{1,5}\s+\p{L}.*$/u);
    const splitAt = [addressIndex, implicitAddress].filter(i => i >= 0).sort((a, b) => a - b)[0];
    const head = splitAt === undefined ? line : line.slice(0, splitAt);
    let delivery = head;
    if (label) {
      delivery = head.slice(label[0].length);
      // Explicit address labels have already been excluded from the slice.
    } else if (ADDRESS_HINT.test(head) || /^\d{1,5}[/-]\d{1,5}\s+(?!(?:giao|nhận|lấy|lúc|sáng|chiều|tối)\b)\p{L}[\p{L}\s,.-]*$/iu.test(head)) {
      // Unlabelled slash house numbers and address blocks do not establish a date.
      pendingDateLabel = false;
      continue;
    }
    const lineSpans = [];
    for (const m of delivery.matchAll(DATE_TOKEN)) {
      lineSpans.push({ token: m[0], line: head, labelled: Boolean(label || pendingDateLabel) });
    }
    const rel = delivery.match(/\b(?:hôm nay|ngày mai)\b/iu)?.[0] ||
      (RELATIVE.test(delivery.trim()) ? delivery.trim() : null);
    if (rel) lineSpans.push({ token: rel, line: head, labelled: Boolean(label || pendingDateLabel) });
    spans.push(...lineSpans);
    if (lineSpans.length > 0) {
      pendingDateLabel = false;
    } else if (pendingDateLabel) {
      const isTimeOnly = /^(?:\d{1,2}\s*[hH:]\s*(?:\d{2})?|(?:\d{1,2}\s*[-–]\s*\d{1,2}\s*[hH]))$/.test(head);
      if (!isTimeOnly) pendingDateLabel = false;
    }
  }
  return spans;
}

export function chooseDeliveryDate({ text, aiDate, aiQuote, previousDate, previousUncertain, referenceDate, preserveExisting }) {
  const spans = candidateSpans(text);
  const choices = new Set(spans.map(s => groundedDeliveryDate(s.token, referenceDate) || 'invalid'));
  const conflict = choices.size > 1 || choices.has('invalid');
  const explicit = spans.find(s => s.labelled);
  const bare = String(text || '').trim();
  const explicitReply = (previousUncertain || !previousDate) && /^[\d/-]+$/.test(bare);
  const ownerDate = !conflict && (explicit || explicitReply)
    ? groundedDeliveryDate(explicit?.token || bare, referenceDate) : null;
  if (ownerDate && !(preserveExisting && previousDate)) return { date: ownerDate, owner: true };
  if (previousDate && preserveExisting) return { date: previousDate, uncertain: previousUncertain };
  if (conflict || (spans.length && !choices.size)) return { uncertain: true };
  const aiNormalized = groundedDeliveryDate(aiDate, referenceDate);
  const normSource = normalize(stripBullets(text));
  const quote = normalize(stripBullets(aiQuote));
  const grounded = quote && spans.some(s => {
    const line = normalize(s.line);
    const lineMatches = line.includes(quote) || (quote.includes(line) && normSource.includes(quote));
    return lineMatches && quote.includes(normalize(s.token)) &&
      groundedDeliveryDate(s.token, referenceDate) === aiNormalized;
  });
  if (aiNormalized && grounded && !previousDate) return { date: aiNormalized };
  if (previousDate && !previousUncertain && (!choices.size || choices.has(previousDate))) return { date: previousDate };
  // An unambiguous standalone date/time line can be used if AI is down or has no proposal.
  // A conflicting AI date is never rescued by the fallback.
  if (!previousDate && !aiDate && choices.size === 1 && spans.every(s =>
      /^(?:\d{1,2}[:hH]\d{0,2}\s*)?(?:ngày\s+)?[\d/-]+(?:[\s.,;!]+|\s+\d{1,2}[:hH]\d{0,2})*$/iu.test(s.line.trim()) ||
      RELATIVE.test(s.line.trim()))) return { date: [...choices][0] };
  return { uncertain: true };
}
