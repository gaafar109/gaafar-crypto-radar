export const ALPHA_TOKEN_LIST = 'https://www.binance.com/bapi/defi/v1/public/wallet-direct/buw/wallet/cex/alpha/all/token/list';
const CACHE_KEY = 'alpha-token-catalog';
const DAY = 86_400_000;
const RETRY = 60 * 60_000;
const INTERNAL_PAIR = /^ALPHA_\d+USDT$/;
const clean = (value, limit) => typeof value === 'string'
  ? value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, limit) : '';

function entries(body) {
  if (body?.code !== '000000' || body.success === false || !Array.isArray(body.data)) {
    throw Error('استجابة قائمة أسماء Binance Alpha غير صالحة');
  }
  const tokens = {};
  for (const row of body.data) {
    if (typeof row?.alphaId !== 'string' || !/^ALPHA_\d+$/.test(row.alphaId)) continue;
    const symbol = clean(row.symbol, 50), name = clean(row.name, 100);
    if (!symbol || !name) continue;
    const pair = row.alphaId + 'USDT';
    const existing = tokens[pair];
    if (existing && (existing.symbol !== symbol || existing.name !== name)) {
      throw Error('قائمة Binance Alpha تحتوي على معرّف متعارض');
    }
    tokens[pair] = {symbol, name};
  }
  if (!Object.keys(tokens).length) throw Error('قائمة أسماء Binance Alpha فارغة');
  return tokens;
}

export async function alphaCatalog(kv, request, {scheduled = false, now = Date.now()} = {}) {
  let previous;
  try {
    previous = await kv.get(CACHE_KEY, 'json');
  } catch {
    if (scheduled) console.warn('Alpha token catalog cache unavailable');
    return {};
  }
  if (previous && (!scheduled || now - previous.updatedAt < DAY || now - previous.checkedAt < RETRY)) {
    return previous.tokens || {};
  }
  try {
    const latest = entries(await request(ALPHA_TOKEN_LIST));
    // Retain names of delisted tokens for positions and history created before an update.
    const tokens = {...previous?.tokens, ...latest};
    if (scheduled) await kv.put(CACHE_KEY, JSON.stringify({tokens, updatedAt: now}));
    return tokens;
  } catch (error) {
    if (scheduled) {
      console.warn('Alpha token catalog refresh failed', error.message);
      try {
        await kv.put(CACHE_KEY, JSON.stringify({...previous, checkedAt: now}));
      } catch {
        console.warn('Alpha token catalog cache write failed');
      }
    }
    return previous?.tokens || {};
  }
}

export function displayPair(tokens, market, pair) {
  const token = market === 'alpha' || (!market && INTERNAL_PAIR.test(pair))
    ? tokens?.[pair] : null;
  return token ? `${token.name} (${token.symbol}/USDT)` : pair;
}

export function resolvePair(tokens, market, raw) {
  const input = raw?.trim().toUpperCase() || '';
  if (market === 'spot' && /^[A-Z0-9_]{3,40}$/.test(input)) return input;
  if (market !== 'alpha' || !/^[^\s/]{1,50}(?:\/USDT)?$/u.test(input)) {
    throw Error('اكتب رمز العملة والسوق spot أو alpha');
  }
  if (INTERNAL_PAIR.test(input)) return input;
  if (/^ALPHA_\d+$/.test(input)) return input + 'USDT';

  const matches = Object.entries(tokens || {}).filter(([, token]) => {
    const symbol = token.symbol.toUpperCase();
    return [symbol, symbol + 'USDT', symbol + '/USDT'].includes(input);
  });
  if (matches.length === 1) return matches[0][0];
  if (!matches.length) throw Error(Object.keys(tokens || {}).length
    ? 'رمز غير موجود في قائمة Binance Alpha. يمكنك استخدام معرّف ALPHA مباشرة.'
    : 'قائمة أسماء Binance Alpha غير متاحة حاليًا. يمكنك استخدام معرّف ALPHA مباشرة.');
  const choices = matches.slice(0, 10).map(([pair]) => `${displayPair(tokens, market, pair)} — ${pair}`);
  throw Error('الرمز يشير إلى أكثر من عملة في Binance Alpha. استخدم المعرّف المناسب:\n' + choices.join('\n'));
}
