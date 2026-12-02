import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import worker, {advance, SquareLedger} from './index.mjs';
import {makeSquareDraft, sendSquarePost, squareCycle, squareReply} from './square.mjs';

const minute = 60_000;
const t = Date.parse('2026-12-02T12:06:20Z');
const stamp = Date.parse('2026-12-02T12:00:00Z') - 1;
const a = {price: 100, rs: 60, support: 90, resistance: 98, atr: 2, stop: 90, targets: [110, 120, 130], entry2: 98, signal: true, stamp};
const draft = (symbol = 'BTCUSDT', now = t, options = {}) => makeSquareDraft('spot', symbol, '15m', {...a, ...options}, now);
const success = () => Response.json({code: '000000', data: {id: '123456', shareLink: 'https://www.binance.com/square/post/123456'}});
const rows = (start, count, high = 104, close = 100) => Array.from({length: count}, (_, i) =>
  [start + i * minute, 100, high, 98, close, 1, start + (i + 1) * minute - 1, 100]);

function setup(context) {
  let now = t;
  context.mock.method(Date, 'now', () => now);
  const db = new DatabaseSync(':memory:');
  context.after(() => db.close());
  const storage = {
    sql: {exec(query, ...args) {
      const statement = db.prepare(query);
      if (statement.columns().length) return {toArray: () => statement.all(...args)};
      statement.run(...args);
      return {toArray: () => []};
    }},
    transactionSync(callback) {
      db.exec('BEGIN');
      try {
        const result = callback();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const env = {SQUARE_API_KEY: 'mock-square-key'};
  let instance = new SquareLedger({storage}, env);
  const invoke = (url, init) => instance.fetch(new Request(url, init));
  env.SQUARE_LEDGER = {idFromName: name => name, get: () => ({fetch: invoke})};
  return {
    env, setNow: value => {now = value;},
    restart: () => {instance = new SquareLedger({storage}, env);},
    async call(path, data = {}) {return (await invoke('https://square.internal/' + path,
      {method: 'POST', body: JSON.stringify(data)})).json();},
  };
}

test('Arabic drafts use genuine levels and omit them for a neutral analysis', () => {
  assert.match(draft().text, /اختراق فوق 98\. الدخول المرجعي 100، ولو السعر رجع لـ98 فالدخول محتاج تأكيد\.\nالوقف الأولي 90، والأهداف 110 \/ 120 \/ 130/);
  const neutral = makeSquareDraft('alpha', 'ALPHA_1156USDT', '15m', {...a, signal: false}, t);
  assert.equal(neutral.text, [
    'ALPHA_1156USDT · Alpha · 15m',
    '',
    'آخر شمعة قفلت عند 100 USDT، والـRSI عند 60.0.',
    'الدعم 90 والمقاومة 98. مفيش إشارة دخول دلوقتي.',
  ].join('\n'));
  assert.doesNotMatch(neutral.text, /وقف|الأهداف|دخول مرجعي/);
  assert.equal(draft('BTCUSDT', stamp + 15 * minute + 1), null);
  assert.equal(makeSquareDraft('spot', 'BTCUSDT', '4h', a, stamp + 30 * minute + 1), null);
});

test('uses the Binance text endpoint and sanitizes ambiguous and rejected responses', async () => {
  const result = await sendSquarePost('mock-key', 'تحليل', async (url, request) => {
    assert.equal(url, 'https://www.binance.com/bapi/composite/v1/public/pgc/openApi/content/add');
    assert.equal(request.headers['X-Square-OpenAPI-Key'], 'mock-key');
    assert.equal(request.headers.clienttype, 'binanceSkill');
    assert.equal(request.redirect, 'error');
    assert.deepEqual(JSON.parse(request.body), {contentType: 1, bodyTextOnly: 'تحليل'});
    return success();
  });
  assert.deepEqual(result, {status: 'published', postId: '123456', link: 'https://www.binance.com/square/post/123456'});
  assert.equal((await sendSquarePost('', '', async () => Response.json({code: '000000'}))).status, 'uncertain');
  for (const status of [502, 504]) {
    assert.equal((await sendSquarePost('', '', async () => Response.json({code: 'TIMEOUT'}, {status}))).status, 'uncertain');
  }
  assert.deepEqual(await sendSquarePost('', '', async () => Response.json({code: 'REJECTED', message: 'secret payload'}, {status: 403})),
    {status: 'rejected', detail: 'HTTP 403 | Binance REJECTED'});
});

test('enforces four unique drafts per Cairo day', async context => {
  const {call, setNow} = setup(context);
  const before = Date.parse('2026-12-02T21:55:00Z');
  setNow(before);
  const first = draft('BTCUSDT', before, {stamp: before - minute});
  assert.equal((await call('prepare', {draft: first})).post.status, 'draft');
  assert.equal((await call('prepare', {draft: first})).post.id, first.id);
  assert.match((await call('prepare', {draft: draft('BTCUSDT', before, {stamp: before - 2 * minute})})).message, /نفس النوع/);
  for (const symbol of ['ETHUSDT', 'BNBUSDT', 'SOLUSDT']) {
    assert.equal((await call('prepare', {draft: draft(symbol, before, {stamp: before - minute})})).post.status, 'draft');
  }
  assert.match((await call('prepare', {draft: draft('XRPUSDT', before, {stamp: before - minute})})).message, /4/);
  const after = before + 6 * minute;
  setNow(after);
  assert.equal((await call('drafts')).posts.length, 0);
  assert.equal((await call('publish', {id: first.id})).post.status, 'expired');
  assert.equal((await call('prepare', {draft: draft('XRPUSDT', after, {stamp: after - minute})})).post.status, 'draft');
});

test('upgrades old unpublished copy and allows a fresh draft after expiration', async context => {
  const {call, setNow} = setup(context);
  const original = draft();
  const old = {...original, text: 'Gaafarypto | تحليل Spot – BTCUSDT'};
  await call('prepare', {draft: old});
  assert.equal((await call('prepare', {draft: original})).post.text, original.text);
  assert.equal((await call('drafts')).posts.length, 1);

  const later = t + 16 * minute;
  setNow(later);
  const updated = draft('BTCUSDT', later, {stamp: stamp + 15 * minute});
  assert.equal((await call('prepare', {draft: updated})).post.id, updated.id);
  assert.equal((await call('get', {id: original.id})).post.status, 'expired');
  assert.equal((await call('drafts')).posts.length, 1);
  assert.deepEqual((await call('posts')).posts, []);
});

test('reserves publication once across simultaneous requests and storage restarts', async context => {
  const {call, restart} = setup(context);
  const post = (await call('prepare', {draft: draft()})).post;
  let resolve;
  const pending = new Promise(r => {resolve = r;});
  const request = context.mock.method(globalThis, 'fetch', () => pending);
  const first = call('publish', {id: post.id});
  try {assert.equal((await call('publish', {id: post.id})).post.status, 'sending');}
  finally {resolve(success());}
  assert.equal((await first).post.status, 'published');
  restart();
  assert.equal((await call('publish', {id: post.id})).post.status, 'published');
  assert.equal(request.mock.callCount(), 1);
});

test('never resends an ambiguous attempt and confirms manual success before enabling automatic mode', async context => {
  const {call} = setup(context);
  const first = (await call('prepare', {draft: draft()})).post;
  assert.equal((await call('drafts')).enabled, false);
  await call('toggle', {enabled: true, commandId: 'first'});
  assert.equal((await call('drafts')).enabled, false);
  assert.match((await call('publish', {id: first.id, automatic: true})).message, /متوقف/);
  const request = context.mock.method(globalThis, 'fetch', async () => new Response(null, {status: 504}));
  assert.equal((await call('publish', {id: first.id})).post.status, 'uncertain');
  assert.equal((await call('publish', {id: first.id})).post.status, 'uncertain');
  assert.equal(request.mock.callCount(), 1);
  request.mock.mockImplementation(async () => success());
  const second = (await call('prepare', {draft: draft('ETHUSDT')})).post;
  await call('publish', {id: second.id});
  await call('toggle', {enabled: true, commandId: 'on'});
  assert.equal((await call('drafts')).enabled, true);
  const neutral = (await call('prepare', {draft: draft('BNBUSDT', t, {signal: false})})).post;
  assert.match((await call('publish', {id: neutral.id, automatic: true})).message, /متوقف/);
  await call('toggle', {enabled: false, commandId: 'off'});
  await call('toggle', {enabled: true, commandId: 'on'});
  assert.equal((await call('drafts')).enabled, false);
});

test('skips an obsolete order plan and records outcomes from candles after publishing', async context => {
  const {env, call, setNow} = setup(context);
  const request = context.mock.method(globalThis, 'fetch', async () => success());
  const st = {market: 'both', frame: '15m', paused: false};
  const broken = {candles: async () => rows(stamp + 1, 7, 111), ticker: async () => ({price: 101})};
  const second = (await call('prepare', {draft: draft('ETHUSDT')})).post;
  assert.match(await squareReply(env, '/publish', [second.id], st, broken), /وصل إلى الوقف أو الهدف الأول/);
  assert.equal(request.mock.callCount(), 0);
  const healthy = {...broken, candles: async () => rows(stamp + 1, 7)};
  const first = (await call('prepare', {draft: draft()})).post;
  assert.match(await squareReply(env, '/publish', [first.id], st, healthy), /تم النشر/);
  const start = Math.floor(t / minute) * minute;
  setNow(start + 3 * minute);
  await squareCycle(env, st, {candles: async () => rows(start, 3, 132)}, [], advance);
  const {posts} = await call('posts');
  assert.match(posts[0].outcome, /الأهداف الثلاثة/);
  assert.equal(posts[0].track, null);
  assert.equal(posts[0].publishedAt, t);
  assert.equal(request.mock.callCount(), 1);
});

test('publishes only from a signed private Telegram update sent by the owner', async context => {
  const {env, call} = setup(context);
  env.BOT_TOKEN = 'mock-bot-token';
  env.OWNER_CHAT_ID = '123';
  env.STATE = {
    async get(name) {if (name === 'state') return {members: ['456']};},
    async put() {},
  };
  const telegram = [];
  context.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.match(url, /api\.telegram\.org.*sendMessage/);
    telegram.push(JSON.parse(request.body));
    return Response.json({ok: true});
  });
  const secret = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('gaafarypto-webhook-v2:' + env.BOT_TOKEN))).toString('hex');
  async function deliver(chat, from, text, date = t) {
    return worker.fetch(new Request('https://worker.test/telegram', {
      method: 'POST', headers: {'X-Telegram-Bot-Api-Secret-Token': secret},
      body: JSON.stringify({update_id: telegram.length + 1, message: {
        chat: {type: 'private', id: chat}, from: {id: from}, text, date: Math.floor(date / 1000),
      }}),
    }), env);
  }
  await deliver(456, 456, '/publish spot-BTCUSDT-1234');
  await deliver(123, 456, '/autopost on');
  await deliver(123, 123, '/autopost on', t - 3 * minute);
  await deliver(123, 123, '/square');
  assert.match(telegram[0].text, /للمالك فقط/);
  assert.match(telegram[1].text, /للمالك فقط/);
  assert.match(telegram[2].text, /طلب Square قديم/);
  assert.match(telegram[3].text, /النشر التلقائي: متوقف/);
  assert.equal((await call('posts')).posts.length, 0);
});

test('private Alpha preview resolves the ticker and leaves autopost disabled without calling Binance Square', async context => {
  const {env, call} = setup(context);
  context.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected public publish attempt'));
  const pair = 'ALPHA_1088USDT';
  const tokens = {[pair]: {name: 'KiiChain', symbol: 'KII'}};
  const src = {candles: async (market, symbol) => {
    assert.equal(market, 'alpha');
    assert.equal(symbol, pair);
    return [];
  }};
  const preview = await squareReply(env, '/square', ['KII', 'alpha'], {frame: '15m'}, src, () => a, '1', tokens);
  assert.match(preview, /KiiChain \(KII\/USDT\)/);
  assert.match(preview, /\/publish alpha-ALPHA_1088USDT/);
  const status = await call('drafts');
  assert.equal(status.enabled, false);
  assert.equal(status.posts[0].symbol, pair);
  assert.deepEqual((await call('posts')).posts, []);
});
