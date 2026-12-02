import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import worker, {run} from './index.mjs';
import {ALPHA_TOKEN_LIST, alphaCatalog, displayPair, resolvePair} from './alpha-tokens.mjs';

const internal = 'ALPHA_1088USDT';
const token = {alphaId: 'ALPHA_1088', name: 'KiiChain', symbol: 'KII'};
const label = 'KiiChain (KII/USDT)';
const now = Date.parse('2026-12-02T12:06:20Z');
const day = 86_400_000;
const minute = 60_000;
const catalog = (...data) => ({code: '000000', success: true, data});
function kv(initial = {}) {
  const values = new Map(Object.entries(initial).map(([key, value]) => [key, JSON.stringify(value)]));
  return {
    values,
    get: async (key, type) => type === 'json' ? JSON.parse(values.get(key) || 'null') : values.get(key),
    put: async (key, value) => values.set(key, value),
    delete: async key => values.delete(key),
    list: async ({prefix}) => ({keys: [...values.keys()].filter(key => key.startsWith(prefix)).map(name => ({name}))}),
  };
}

test('refreshes once a day, keeps last good metadata on errors, and retains removed IDs', async t => {
  t.mock.method(console, 'warn', () => {});
  const state = kv({state: {open: [{symbol: internal}]}});
  const before = state.values.get('state');
  const read = async url => {
    assert.equal(url, ALPHA_TOKEN_LIST);
    return catalog(token);
  };
  assert.equal(displayPair(await alphaCatalog(state, read, {scheduled: true, now}), 'alpha', internal), label);
  const fail = t.mock.fn(async () => ({code: '000000', data: []}));
  await alphaCatalog(state, fail, {scheduled: true, now: now + day - 1});
  assert.equal(fail.mock.callCount(), 0);
  const saved = await alphaCatalog(state, fail, {scheduled: true, now: now + day});
  assert.equal(displayPair(saved, 'alpha', internal), label);
  await alphaCatalog(state, fail, {scheduled: true, now: now + day + 1});
  assert.equal(fail.mock.callCount(), 1);
  const later = await alphaCatalog(state, async () => catalog({alphaId: 'ALPHA_99', name: 'Other', symbol: 'NEW'}),
    {scheduled: true, now: now + day + 3_600_000});
  assert.equal(displayPair(later, undefined, internal), label);
  assert.equal(resolvePair(later, 'alpha', 'new'), 'ALPHA_99USDT');
  assert.equal(state.values.get('state'), before);
});

test('recognizes Alpha ticker aliases and refuses ambiguous ticker and pair aliases', async () => {
  const tokens = await alphaCatalog(kv(), async () => catalog(token));
  for (const input of ['kii', 'KIIUSDT', 'KII/USDT', 'alpha_1088', internal]) {
    assert.equal(resolvePair(tokens, 'alpha', input), internal);
  }
  const duplicate = await alphaCatalog(kv(), async () => catalog(token, {...token, alphaId: 'ALPHA_2000', name: 'Other KII'}));
  assert.throws(() => resolvePair(duplicate, 'alpha', 'kii/usdt'), /KiiChain.*ALPHA_1088USDT\nOther KII.*ALPHA_2000USDT/);
  assert.equal(resolvePair(duplicate, 'alpha', internal), internal);
  assert.equal(resolvePair(duplicate, 'spot', 'btcusdt'), 'BTCUSDT');
  assert.equal(displayPair(tokens, 'spot', 'BTCUSDT'), 'BTCUSDT');
});

test('Telegram search, analysis, alerts and stop follow-up use the label and keep relay requests keyed by ID', async t => {
  t.mock.method(Date, 'now', () => now);
  const start = Math.floor(now / minute) * minute - 2 * minute;
  const state = kv({state: {paused: true, history: [{symbol: internal, result: 'old', time: 'yesterday'}],
    open: [{id: 'position', market: 'alpha', symbol: internal, stop: 98, atr: 1, targets: [101, 102, 103], hit: 0, last: start}]}});
  const env = {STATE: state, BOT_TOKEN: 'mock-token', OWNER_CHAT_ID: '123'};
  const telegram = [], relay = [];
  let copied;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    if (url.hostname === 'api.telegram.org') {
      if (url.pathname.endsWith('/sendMessage')) {
        const payload = JSON.parse(init.body);
        telegram.push(payload.text);
        if (payload.reply_markup) copied = payload.reply_markup.inline_keyboard[0][0].copy_text.text;
      }
      return Response.json({ok: true, result: {}});
    }
    if (url.href === ALPHA_TOKEN_LIST) return Response.json(catalog(token));
    if (init.method === 'POST') {
      assert.equal(url.hostname, 'script.google.com');
      const {symbol, endpoint, interval} = JSON.parse(init.body);
      assert.equal(symbol, internal);
      relay.push(endpoint);
      return new Response(null, {status: 302, headers: {Location: 'https://script.google.com/macros/s/redirect?endpoint='+endpoint+'&interval='+interval}});
    }
    assert.equal(init.body, undefined);
    assert.equal(init.headers, undefined);
    if (url.hostname === 'script.google.com') {
      return new Response(null, {status: 302, headers: {Location: 'https://script.googleusercontent.com/macros/echo'+url.search}});
    }
    assert.equal(url.hostname, 'script.googleusercontent.com');
    const endpoint = url.searchParams.get('endpoint'), interval = url.searchParams.get('interval');
    const symbol = internal;
    let data = {symbol, lastPrice: '100'};
    if (endpoint === 'klines') {
      const step = interval === '1m' ? minute : 15 * minute;
      const end = Math.floor(now / step) * step;
      data = Array.from({length: 60}, (_, i) => {
        const start = end - (60 - i) * step;
        return [start, 100, 104, 97, 100, 1, start + step - 1, 60_000];
      });
    }
    return Response.json({ok: true, fetched_at: new Date(now).toISOString(), body: {code: '000000', data}});
  });
  env.ALPHA_RELAY_SECRET = 'mock-relay-key';
  let id = 0;
  const command = async text => {
    const res = await worker.fetch(new Request('https://worker.test/telegram', {method: 'POST',
      headers: {'X-Telegram-Bot-Api-Secret-Token': createHash('sha256').update('gaafarypto-webhook-v2:' + env.BOT_TOKEN).digest('hex')},
      body: JSON.stringify({update_id: ++id, message: {chat: {id: 123, type: 'private'}, from: {id: 123}, text}}),
    }), env);
    assert.equal(res.status, 200);
    return telegram.at(-1);
  };
  assert.equal(await command('/search KII'), label + ' — ' + internal);
  assert.ok((await command('/analyze kii alpha')).includes(label));
  const copy = await command('/squarecopy');
  assert.match(copy, /KiiChain \(KII\/USDT\)/);
  assert.equal(copied, copy);
  assert.doesNotMatch(copy, /\/publish/);
  assert.ok((await command('/history')).includes(label + ': old'));
  assert.match(await command('/alert kii alpha 99 above'), /تم استلام الطلب/);
  const queued = await state.get('inbox:' + String(id).padStart(16, '0'), 'json');
  assert.equal(queued.args[0], internal);
  await run(env);
  for (const text of ['تم تطبيق تنبيه ' + label, 'متابعة ' + label, '🔔 ' + label]) {
    assert.ok(telegram.some(msg => msg.includes(text)), text);
  }
  assert.deepEqual(relay, ['klines', 'ticker', 'klines', 'klines', 'klines']);
  const persisted = await state.get('state', 'json');
  assert.equal(persisted.history.at(-1).symbol, internal);
  assert.equal(persisted.open.length, 0);
  assert.equal(persisted.paused, true);
});

test('deployed Spot path preserves CoinDesk market, unfilled candles and snapshot time', async t => {
  t.mock.method(Date, 'now', () => now);
  const state = kv();
  const env = {STATE: state, BOT_TOKEN: 'mock-token', OWNER_CHAT_ID: '123', COINDESK_API_KEY: 'mock-coindesk'};
  let sent;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    if (url.hostname === 'api.telegram.org') {
      sent = JSON.parse(init.body).text;
      return Response.json({ok: true, result: {}});
    }
    assert.equal(url.origin, 'https://data-api.coindesk.com');
    assert.equal(url.pathname, '/spot/v1/historical/minutes');
    assert.equal(url.searchParams.get('market'), 'binance');
    assert.equal(url.searchParams.get('instrument'), 'BTC-USDT');
    assert.equal(url.searchParams.get('fill'), 'false');
    assert.equal(init.headers['x-api-key'], env.COINDESK_API_KEY);
    return Response.json({Data: [{MARKET: 'binance', MAPPED_INSTRUMENT: 'BTC-USDT', TIMESTAMP: (now - 30_000) / 1000,
      OPEN: 99, HIGH: 101, LOW: 98, CLOSE: 100, VOLUME: 1, QUOTE_VOLUME: 100}]});
  });
  const digest = createHash('sha256').update('gaafarypto-webhook-v2:' + env.BOT_TOKEN).digest('hex');
  await worker.fetch(new Request('https://worker.test/telegram', {method: 'POST',
    headers: {'X-Telegram-Bot-Api-Secret-Token': digest},
    body: JSON.stringify({update_id: 1, message: {chat: {id: 123, type: 'private'}, text: '/price BTCUSDT spot'}}),
  }), env);
  assert.match(sent, /BTCUSDT\nآخر سعر متاح من المصدر: 100/);
  assert.ok(sent.includes(new Date(now - 30_000).toISOString()));
});

test('Spot copy previews fall back to official Binance candles after a CoinDesk timeout', async t => {
  t.mock.method(Date, 'now', () => now);
  const env = {STATE: kv(), BOT_TOKEN: 'mock-token', OWNER_CHAT_ID: '123', COINDESK_API_KEY: 'mock-coindesk'};
  let status = 0, sent;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    if (url.hostname === 'api.telegram.org') {
      sent = JSON.parse(init.body).text;
      return Response.json({ok: true, result: {}});
    }
    calls.push(url.hostname);
    if (url.hostname === 'data-api.coindesk.com') {
      if (status) return Response.json({}, {status});
      throw new DOMException('Timed out', 'TimeoutError');
    }
    assert.equal(url.origin, 'https://data-api.binance.vision');
    assert.equal(url.pathname, '/api/v3/klines');
    assert.equal(url.searchParams.get('symbol'), 'BTCUSDT');
    assert.equal(init.headers['x-api-key'], undefined);
    const step = 15 * minute, end = Math.floor(now / step) * step;
    return Response.json(Array.from({length: 60}, (_, i) => {
      const start = end - (60 - i) * step;
      return [start, 100, 104, 97, 100, 1, start + step - 1, 60_000];
    }));
  });
  const digest = createHash('sha256').update('gaafarypto-webhook-v2:' + env.BOT_TOKEN).digest('hex');
  const command = id => worker.fetch(new Request('https://worker.test/telegram', {method: 'POST',
    headers: {'X-Telegram-Bot-Api-Secret-Token': digest},
    body: JSON.stringify({update_id: id, message: {
      chat: {id: 123, type: 'private'}, from: {id: 123}, text: '/squarecopy BTCUSDT spot',
    }}),
  }), env);
  await command(1);
  assert.match(sent, /^BTCUSDT · Spot · 15m/);
  assert.deepEqual(calls, ['data-api.coindesk.com', 'data-api.binance.vision']);
  status = 403;
  await command(2);
  assert.match(sent, /CoinDesk HTTP 403/);
  assert.deepEqual(calls, ['data-api.coindesk.com', 'data-api.binance.vision', 'data-api.coindesk.com']);
});
