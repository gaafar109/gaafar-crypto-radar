import {displayPair, resolvePair} from './alpha-tokens.mjs';

const ENDPOINT = 'https://www.binance.com/bapi/composite/v1/public/pgc/openApi/content/add';
const LIMIT = 4;
const MINUTE = 60_000;
const FRAME_MINUTES = {'15m': 15, '1h': 60, '4h': 240};
const cairo = new Intl.DateTimeFormat('en-CA', {timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'});
const dateKey = now => cairo.format(now);
const price = n => String(Number(Number(n).toPrecision(7)));
const message = text => ({message: text});

export const squareHelp = [
  '/squarecopy — نسخ بوست KiiChain للنشر اليدوي',
  '/square — المسودات وحالة النشر',
  '/square BTCUSDT spot — تجهيز تحليل حسب الفريم الحالي',
  '/square KII alpha — تجهيز تحليل ألفا',
  '/publish ID — نشر مسودة بعينها',
  '/posts — سجل النشر ونتائج الرصد',
  '/autopost on أو /autopost off — تشغيل أو إيقاف النشر التلقائي',
].join('\n');
export const squareCommands = new Set(['/square', '/squarecopy', '/publish', '/posts', '/autopost']);

function fresh(draft, now) {
  const minutes = FRAME_MINUTES[draft.frame];
  return minutes && draft.day === dateKey(now) && now > draft.stamp &&
    now - draft.stamp <= Math.min(minutes, 30) * MINUTE;
}

function squareTitle({market, frame}, label) {
  return `${label} · ${market === 'spot' ? 'Spot' : 'Alpha'} · ${frame}`;
}

export function makeSquareDraft(market, symbol, frame, a, now = Date.now(), pairLabel = symbol) {
  const draft = {
    id: `${market}-${symbol}-${a.stamp}`, market, symbol, frame, stamp: a.stamp,
    day: dateKey(now), signal: a.signal, entry: a.price, atr: a.atr, stop: a.stop, targets: a.targets,
  };
  if (!fresh(draft, now)) return null;
  const close = `آخر شمعة قفلت عند ${price(a.price)} USDT، والـRSI عند ${a.rs.toFixed(1)}.`;
  const levels = a.signal
    ? [
        `حصل اختراق فوق ${price(a.resistance)}. الدخول المرجعي ${price(a.price)}، ولو السعر رجع لـ${price(a.entry2)} فالدخول محتاج تأكيد.`,
        `الوقف الأولي ${price(a.stop)}، والأهداف ${a.targets.map(price).join(' / ')}.`,
      ]
    : [`الدعم ${price(a.support)} والمقاومة ${price(a.resistance)}. مفيش إشارة دخول دلوقتي.`];
  draft.text = [squareTitle(draft, pairLabel), '', close, ...levels].join('\n');
  return draft;
}

export async function sendSquarePost(key, text, request = fetch) {
  let response, json;
  try {
    response = await request(ENDPOINT, {
      method: 'POST',
      headers: {'X-Square-OpenAPI-Key': key, 'Content-Type': 'application/json', clienttype: 'binanceSkill'},
      body: JSON.stringify({contentType: 1, bodyTextOnly: text}),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    json = await response.json();
  } catch {
    return {status: 'uncertain', detail: response ? `HTTP ${response.status}` : 'تعذّر تأكيد استجابة Binance'};
  }
  // Binance's reference client treats a gateway timeout as potentially published.
  if (response.status === 408 || response.status >= 500) return {status: 'uncertain', detail: `HTTP ${response.status}`};
  if (typeof json?.code === 'string' && json.code !== '000000') {
    const code = /^[A-Z0-9_-]{1,20}$/i.test(json.code) ? json.code : 'غير معروف';
    return {status: 'rejected', detail: `HTTP ${response.status} | Binance ${code}`};
  }
  if (!response.ok || json?.code !== '000000') return {status: 'uncertain', detail: `HTTP ${response.status}`};
  const rawId = json.data?.id;
  const postId = typeof rawId === 'string' || Number.isSafeInteger(rawId) ? String(rawId) : '';
  if (!/^\d+$/.test(postId)) return {status: 'uncertain', detail: 'استجابة نجاح بلا معرّف منشور صالح'};
  let link;
  try {
    const url = new URL(json.data.shareLink);
    if (url.origin === 'https://www.binance.com' && url.pathname.startsWith('/')) link = url.href;
  } catch {}
  return {status: 'published', postId, link};
}

export class SquareLedger {
  constructor(ctx, env) {
    this.env = env;
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS posts (
      id TEXT PRIMARY KEY, day TEXT NOT NULL, status TEXT NOT NULL, attempt_day TEXT,
      market TEXT NOT NULL, symbol TEXT NOT NULL, signal INTEGER NOT NULL, stamp INTEGER NOT NULL,
      data TEXT NOT NULL
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS posts_day ON posts(day)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS posts_status ON posts(status)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS posts_attempt_day ON posts(attempt_day)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, time INTEGER NOT NULL, response TEXT NOT NULL)');
  }

  one(query, ...args) {
    return this.sql.exec(query, ...args).toArray()[0];
  }

  get(id) {
    const row = this.one('SELECT data FROM posts WHERE id = ?', id);
    return row && JSON.parse(row.data);
  }

  autoEnabled() {
    return this.one('SELECT enabled FROM settings WHERE id = 1')?.enabled === 1;
  }

  rows(query, ...args) {
    return this.sql.exec(query, ...args).toArray().map(row => JSON.parse(row.data));
  }

  write(post) {
    this.sql.exec('UPDATE posts SET status = ?, attempt_day = ?, data = ? WHERE id = ?',
      post.status, post.attemptDay ?? null, JSON.stringify(post), post.id);
  }

  prepare(draft, now) {
    if (!draft || !fresh(draft, now)) return message('شمعة التحليل قديمة. انتظر شمعة مغلقة جديدة.');
    const current = this.get(draft.id);
    if (current) {
      if (current.status === 'draft' && current.frame === draft.frame && current.signal === draft.signal &&
          /^Gaafarypto \| تحليل /.test(current.text)) {
        current.text = draft.text;
        this.write(current);
      }
      return {post: current};
    }
    const earlier = this.rows(
      "SELECT data FROM posts WHERE day = ? AND market = ? AND symbol = ? AND signal = ? AND status != 'expired'",
      draft.day, draft.market, draft.symbol, Number(draft.signal),
    );
    for (const post of earlier) {
      if (post.status !== 'draft' || fresh(post, now)) {
        return message('تم تجهيز تحليل من نفس النوع لهذا الزوج اليوم.');
      }
      post.status = 'expired';
      post.detail = 'انتهت صلاحية شمعة التحليل';
      this.write(post);
    }
    if (this.one('SELECT count(*) AS n FROM posts WHERE day = ?', draft.day).n >= LIMIT) {
      return message('تم بلوغ حد تجهيز 4 منشورات اليوم بتوقيت القاهرة.');
    }
    const post = {...draft, status: 'draft'};
    this.sql.exec('INSERT INTO posts VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)',
      post.id, post.day, post.status, post.market, post.symbol, Number(post.signal), post.stamp, JSON.stringify(post));
    return {post};
  }

  toggle(input, now) {
    const old = this.one('SELECT response FROM commands WHERE id = ?', input.commandId);
    if (old) return message(old.response);
    let text;
    if (input.enabled && !String(this.env.SQUARE_API_KEY || '').trim()) {
      text = 'مفتاح Square غير متاح في إعدادات الـWorker.';
    } else if (input.enabled && !this.one("SELECT 1 FROM posts WHERE status = 'published' LIMIT 1")) {
      text = 'جرّب /publish على مسودة راجعتها أولًا. التفعيل متاح بعد تأكيد Binance للنشر.';
    } else {
      this.sql.exec('INSERT OR REPLACE INTO settings VALUES (1, ?)', Number(input.enabled));
      text = input.enabled ? 'تم تفعيل النشر التلقائي لإشارات الاختراق المؤهلة.' : 'تم إيقاف النشر التلقائي. أي طلب تم إرساله بالفعل قد يكتمل.';
    }
    this.sql.exec('DELETE FROM commands WHERE time < ?', now - 86_400_000);
    this.sql.exec('INSERT INTO commands VALUES (?, ?, ?)', input.commandId, now, text);
    return message(text);
  }

  async publish(input, now) {
    const key = String(this.env.SQUARE_API_KEY || '').trim();
    if (!key) return message('مفتاح Square غير متاح في إعدادات الـWorker.');
    const reservation = this.storage.transactionSync(() => {
      const post = this.get(input.id);
      if (!post) return message('المسودة غير موجودة.');
      if (post.status !== 'draft') return {post};
      if (!fresh(post, now) || input.invalid) {
        post.status = 'expired';
        post.detail = input.invalid || 'انتهت صلاحية شمعة التحليل';
        this.write(post);
        return {post};
      }
      if (input.automatic && (!post.signal || !this.autoEnabled())) return message('النشر التلقائي متوقف.');
      const day = dateKey(now);
      if (this.one('SELECT count(*) AS n FROM posts WHERE attempt_day = ?', day).n >= LIMIT) {
        return message('تم بلوغ حد 4 محاولات نشر اليوم بتوقيت القاهرة.');
      }
      if (typeof input.text === 'string') post.text = input.text;
      post.status = 'sending';
      post.attemptDay = day;
      post.attemptedAt = now;
      this.write(post);
      return {reserved: post};
    });
    const post = reservation.reserved;
    if (!post) return reservation;

    const result = await sendSquarePost(key, post.text);
    const completed = Date.now();
    Object.assign(post, result);
    if (post.status === 'published') {
      post.publishedAt = completed;
      if (post.signal) post.track = {
        stop: post.stop, atr: post.atr, targets: post.targets, hit: 0,
        last: Math.floor(completed / MINUTE) * MINUTE,
      };
    }
    this.write(post);
    return {post};
  }

  async fetch(request) {
    const operation = new URL(request.url).pathname;
    const input = await request.json();
    const now = Date.now();
    // An interrupted instance cannot tell whether Binance received a reserved request.
    for (const post of this.rows("SELECT data FROM posts WHERE status = 'sending'")) {
      if (now - post.attemptedAt > MINUTE) {
        post.status = 'uncertain';
        post.detail = 'انقطع التأكيد بعد حجز محاولة النشر';
        this.write(post);
      }
    }
    let result;
    switch (operation) {
      case '/prepare': result = this.prepare(input.draft, now); break;
      case '/get': result = {post: this.get(input.id)}; break;
      case '/publish': result = await this.publish(input, now); break;
      case '/toggle': result = this.toggle(input, now); break;
      case '/drafts': result = {
        enabled: this.autoEnabled(), keyReady: Boolean(String(this.env.SQUARE_API_KEY || '').trim()),
        posts: this.rows("SELECT data FROM posts WHERE day = ? AND status = 'draft' ORDER BY stamp DESC", dateKey(now)).filter(post => fresh(post, now)),
      }; break;
      case '/posts': result = {
        posts: this.rows("SELECT data FROM posts WHERE attempt_day IS NOT NULL ORDER BY json_extract(data, '$.attemptedAt') DESC LIMIT 10"),
      }; break;
      case '/tick': result = {
        candidate: !input.paused && this.autoEnabled() && String(this.env.SQUARE_API_KEY || '').trim()
          ? this.rows("SELECT data FROM posts WHERE day = ? AND status = 'draft' AND signal = 1 ORDER BY stamp DESC", dateKey(now))
            .find(post => fresh(post, now) && [post.market, 'both'].includes(input.market) && post.frame === input.frame)
          : undefined,
        tracking: this.rows("SELECT data FROM posts WHERE status = 'published' AND signal = 1 AND json_extract(data, '$.track') IS NOT NULL ORDER BY json_extract(data, '$.checkedAt'), rowid LIMIT 2"),
      }; break;
      case '/outcome': {
        const post = this.get(input.id);
        if (post?.track?.last === input.previous && post.track) {
          post.checkedAt = now;
          post.track = input.track;
          post.outcome = input.outcome;
          if (post.outcome) post.resultAt = now;
          this.write(post);
        }
        result = {};
        break;
      }
      default: return new Response('Not found', {status: 404});
    }
    return Response.json(result);
  }
}

async function ledger(env, operation, input = {}) {
  const binding = env.SQUARE_LEDGER;
  if (!binding) throw Error('ربط سجل Square غير متاح في إعدادات الـWorker.');
  const response = await binding.get(binding.idFromName('gaafarypto-square')).fetch(
    'https://square.internal/' + operation, {method: 'POST', body: JSON.stringify(input)},
  );
  if (!response.ok) throw Error('تعذّر الوصول إلى سجل Square.');
  return response.json();
}

const statusLabels = {draft: 'مسودة', sending: 'جارٍ الإرسال', published: 'تم النشر', expired: 'انتهت الصلاحية', rejected: 'رفض Binance الطلب', uncertain: 'النشر غير مؤكد. راجع حساب Square'};
function draftText(post, tokens) {
  const label = displayPair(tokens, post.market, post.symbol);
  if (label === post.symbol) return post.text;
  const end = post.text.indexOf('\n');
  return squareTitle(post, label) + post.text.slice(end);
}

function describePost(post, tokens) {
  const result = post.outcome || (post.track ? `قيد الرصد، الأهداف ${post.track.hit}/3` : '');
  const analysis = post.status === 'published' && !post.signal ? 'تحليل دون إشارة دخول.' : '';
  const time = post.publishedAt ?? post.attemptedAt;
  return [
    `${displayPair(tokens, post.market, post.symbol)} — ${statusLabels[post.status]}`,
    post.id,
    time && new Date(time).toISOString(),
    post.detail, post.link || (post.postId && 'معرّف Binance: ' + post.postId), result, analysis,
  ].filter(Boolean).join('\n');
}

async function publishDraft(env, src, post, tokens, automatic = false) {
  if (post.status !== 'draft') return {post};
  if (!fresh(post, Date.now())) return ledger(env, 'publish', {id: post.id, automatic, invalid: 'انتهت صلاحية شمعة التحليل'});
  const rows = await src.candles(post.market, post.symbol, '1m', 40);
  const now = Date.now();
  const bars = rows.filter(r => +r[0] > post.stamp && +r[0] <= now);
  const start = Math.floor(post.stamp / MINUTE) * MINUTE + MINUTE;
  const end = Math.floor(now / MINUTE) * MINUTE - MINUTE;
  if (start <= end && (+bars[0]?.[0] !== start || +bars.at(-1)?.[0] < end ||
    bars.some((r, i) => +r[0] !== start + i * MINUTE || ![r[2], r[3]].every(x => Number.isFinite(+x) && +x > 0) || +r[2] < +r[3]))) {
    return message('بيانات الدقائق غير مكتملة. تعذّر التحقق من صلاحية المسودة.');
  }
  let invalid;
  const frameMs = FRAME_MINUTES[post.frame] * MINUTE;
  if (now >= post.stamp + frameMs) invalid = 'أغلقت شمعة فريم أحدث.';
  if (post.signal && !invalid) {
    const current = await src.ticker(post.market, post.symbol);
    if (current.price <= post.stop || current.price >= post.targets[0] ||
      bars.some(r => +r[3] <= post.stop || +r[2] >= post.targets[0])) {
      invalid = 'السعر وصل إلى الوقف أو الهدف الأول قبل النشر.';
    }
  }
  if (!invalid && post.market === 'alpha' && displayPair(tokens, post.market, post.symbol) === post.symbol) {
    return message('اسم عملة Alpha غير متاح حاليًا. تعذّر تجهيز منشور باسم العملة.');
  }
  return ledger(env, 'publish', {id: post.id, automatic, invalid, text: draftText(post, tokens)});
}

export async function squareReply(env, cmd, args, state, src, analyze, commandId, tokens) {
  if (cmd === '/autopost') {
    if (args.length !== 1 || !['on', 'off'].includes(args[0])) return 'استخدم /autopost on أو /autopost off.';
    return (await ledger(env, 'toggle', {enabled: args[0] === 'on', commandId})).message;
  }
  if (cmd === '/posts' && !args.length) {
    const {posts} = await ledger(env, 'posts');
    return posts.length ? posts.map(post => describePost(post, tokens)).join('\n\n') : 'لا توجد محاولات نشر مسجّلة بعد.';
  }
  if (cmd === '/publish' && args.length === 1) {
    const {post} = await ledger(env, 'get', {id: args[0]});
    if (!post) return 'المسودة غير موجودة. استخدم /square.';
    const result = await publishDraft(env, src, post, tokens);
    return result.message ?? describePost(result.post, tokens);
  }
  if (cmd === '/square' && !args.length) {
    const {enabled, keyReady, posts} = await ledger(env, 'drafts');
    return [
      `النشر التلقائي: ${enabled ? 'مفعّل' : 'متوقف'} | مفتاح Square: ${keyReady ? 'موجود' : 'غير متاح'}`,
      posts.length ? posts.map(post => `${draftText(post, tokens)}\n/publish ${post.id}`).join('\n\n') : 'لا توجد مسودات صالحة الآن.',
      squareHelp,
    ].join('\n\n');
  }
  const copyOnly = cmd === '/squarecopy';
  if (copyOnly && !args.length) args = ['KII', 'alpha'];
  if ((cmd === '/square' || copyOnly) && args.length === 2) {
    const [raw, market] = args;
    if (!['spot', 'alpha'].includes(market)) return squareHelp;
    const symbol = resolvePair(tokens, market, raw);
    const rows = await src.candles(market, symbol, state.frame);
    const a = analyze(rows, Date.now(), state.frame);
    const draft = makeSquareDraft(market, symbol, state.frame, a, Date.now(), displayPair(tokens, market, symbol));
    if (copyOnly) return draft ? {preview: draft.text} : 'شمعة التحليل قديمة. انتظر شمعة مغلقة جديدة.';
    const result = await ledger(env, 'prepare', {draft});
    if (result.message) return result.message;
    return result.post.status === 'draft'
      ? `${draftText(result.post, tokens)}\n\n/publish ${result.post.id}`
      : describePost(result.post, tokens);
  }
  if (cmd === '/publish') return 'انسخ أمر /publish كامل بالمعرّف من تحت المسودة. للنسخ والنشر يدويًا استخدم /squarecopy.';
  if (copyOnly) return 'استخدم /squarecopy أو /squarecopy KII alpha.';
  return squareHelp;
}

export async function squareCycle(env, state, src, drafts, advance, tokens) {
  if (!env.SQUARE_LEDGER) return;
  for (const draft of drafts) await ledger(env, 'prepare', {draft});
  const {candidate, tracking} = await ledger(env, 'tick', {
    paused: state.paused, market: state.market, frame: state.frame,
  });
  if (candidate) {
    try { await publishDraft(env, src, candidate, tokens, true); }
    catch { console.error('Square automatic preflight failed'); }
  }
  for (const post of tracking) {
    const track = {...post.track};
    const previous = track.last;
    const end = post.publishedAt + 24 * 60 * MINUTE;
    let outcome;
    try {
      const rows = await src.candles(post.market, post.symbol, '1m', 100);
      outcome = advance(track, rows, Math.min(Date.now(), end + 1));
      if (!outcome && Date.now() >= end) outcome = `انتهت متابعة 24 ساعة؛ أهداف ${track.hit}/3.`;
    } catch {
      if (Date.now() - previous > 99 * MINUTE) outcome = 'تعذّرت متابعة الشموع؛ النتيجة غير محسومة.';
    }
    await ledger(env, 'outcome', {id: post.id, previous, track: outcome ? null : track, outcome});
  }
}
