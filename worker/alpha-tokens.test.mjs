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
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    if (url.hostname === 'api.telegram.org') {
      if (url.pathname.endsWith('/sendMessage')) telegram.push(JSON.parse(init.body).text);
      return Response.json({ok: true, result: {}});
    }
    if (url.href === ALPHA_TOKEN_LIST) return Response.json(catalog(token));
    assert.equal(url.hostname, 'script.google.com');
    const {symbol, endpoint, interval} = JSON.parse(init.body);
    assert.equal(symbol, internal);
    relay.push(endpoint);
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
      body: JSON.stringify({update_id: ++id, message: {chat: {id: 123, type: 'private'}, text}}),
    }), env);
    assert.equal(res.status, 200);
    return telegram.at(-1);
  };
  assert.equal(await command('/search KII'), label + ' — ' + internal);
  assert.ok((await command('/analyze kii alpha')).includes(label));
  assert.ok((await command('/history')).includes(label + ': old'));
  assert.match(await command('/alert kii alpha 99 above'), /تم استلام الطلب/);
  const queued = await state.get('inbox:' + String(id).padStart(16, '0'), 'json');
  assert.equal(queued.args[0], internal);
  await run(env);
  for (const text of ['تم تطبيق تنبيه ' + label, 'متابعة ' + label, '🔔 ' + label]) {
    assert.ok(telegram.some(msg => msg.includes(text)), text);
  }
  assert.deepEqual(relay, ['klines', 'ticker', 'klines', 'klines']);
  const persisted = await state.get('state', 'json');
  assert.equal(persisted.history.at(-1).symbol, internal);
  assert.equal(persisted.open.length, 0);
  assert.equal(persisted.paused, true);
});
