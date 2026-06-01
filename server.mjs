import 'dotenv/config';
import http from 'node:http';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Wallet } from 'ethers';
import { ClobClient, Chain, OrderType, Side, SignatureTypeV2 } from '@polymarket/clob-client-v2';

const PORT = Number(process.env.PORT || 8787);
const ROOT = process.cwd();
const PUBLIC = join(ROOT, 'public');
const DATA_DIR = join(ROOT, 'data');
const PORTFOLIO_PATH = join(DATA_DIR, 'portfolio.json');
const ENV_PATH = join(ROOT, '.env');
const CACHE_TTL_MS = Number(process.env.REFRESH_MS || 60_000);
const POLYMARKET_GAMMA = 'https://gamma-api.polymarket.com/markets';
const KALSHI_MARKETS = 'https://api.elections.kalshi.com/trade-api/v2/markets';
const POLYMARKET_DATA = 'https://data-api.polymarket.com';
const POLYMARKET_CLOB = process.env.POLY_CLOB_HOST || 'https://clob.polymarket.com';
const USER_AGENT = 'PredictionMarketScout/0.9 (+local dashboard) Mozilla/5.0';

let cachedSnapshot = null;
let cachedAt = 0;
let lastError = null;
let backgroundTickRunning = false;
const walletIntelCache = new Map();
const walletTrackCache = new Map();
const MIN_WALLET_AGE_DAYS = Number(process.env.MIN_WALLET_AGE_DAYS || 14);
const MIN_WALLET_TRADES = Number(process.env.MIN_WALLET_TRADES || 20);
const MIN_WALLET_PNL = Number(process.env.MIN_WALLET_PNL || 100);
const MIN_WALLET_WIN_RATE = Number(process.env.MIN_WALLET_WIN_RATE || 0.50);
const WALLET_FLIP_LOOKBACK_HOURS = Number(process.env.WALLET_FLIP_LOOKBACK_HOURS || 48);
const WALLET_INSTANT_EXIT_MINUTES = Number(process.env.WALLET_INSTANT_EXIT_MINUTES || 10);
const TRACKED_WALLET_LIMIT = Number(process.env.TRACKED_WALLET_LIMIT || 8);
const TRACKED_POSITION_LIMIT = Number(process.env.TRACKED_POSITION_LIMIT || 25);
const WATCHED_RECENT_TRADE_LIMIT = Number(process.env.WATCHED_RECENT_TRADE_LIMIT || 30);
const WATCHED_TRADE_HISTORY_LIMIT = Math.max(WATCHED_RECENT_TRADE_LIMIT, Number(process.env.WATCHED_TRADE_HISTORY_LIMIT || 250));
const WATCHED_MAX_TRADE_AGE_MS = Number(process.env.WATCHED_MAX_TRADE_AGE_MINUTES || 60) * 60_000;
const WATCHED_MIN_TRADE_USDC = Number(process.env.WATCHED_MIN_TRADE_USDC || 500);
const WATCHED_WALLETS = [
  '0x9495425feeb0c250accb89275c97587011b19a27',
  '0x2a2c53bd278c04da9962fcf96490e17f3dfb9bc1',
  '0x709e8dcb133555794decc598e07f2c923b8366f5',
  '0x5c3a1a602848565bb16165fcd460b00c3d43020b',
  '0x2005d16a84ceefa912d4e380cd32e7ff827875ea',
  '0x204f72f35326db932158cba6adff0b9a1da95e14',
  '0x777d9f00c2b4f7b829c9de0049ca3e707db05143',
  '0xdc876e6873772d38716fda7f2452a78d426d7ab6',
];
const CRYPTO_MARKET_LIMIT = Number(process.env.CRYPTO_MARKET_LIMIT || 500);
const CRYPTO_MAX_HOURS_TO_CLOSE = Number(process.env.CRYPTO_MAX_HOURS_TO_CLOSE || 6);
const LIVE_SPORTS_MIN_HOURS_TO_CLOSE = Number(process.env.LIVE_SPORTS_MIN_HOURS_TO_CLOSE || 24 * 7);
const LIVE_ENABLED = process.env.POLY_LIVE_TRADING === '1';
const LIVE_AUTO_CLOSE = process.env.POLY_LIVE_AUTO_CLOSE !== '0';
const LIVE_MAX_TRADE_USDC = Number(process.env.POLY_MAX_TRADE_USDC || 2);
const POLYMARKET_MIN_ORDER_USDC = Number(process.env.POLY_MIN_ORDER_USDC || 1);
const LIVE_MAX_ACTIVE_TRADES = Number(process.env.POLY_MAX_ACTIVE_TRADES || 3);
const LIVE_MAX_DAILY_LOSS = Number(process.env.POLY_MAX_DAILY_LOSS || 10);
const LIVE_SLIPPAGE_BPS = Number(process.env.POLY_SLIPPAGE_BPS || 150);
const LIVE_ACCOUNT_SYNC_MS = Math.max(15_000, Number(process.env.POLY_ACCOUNT_SYNC_MS || 60_000));
let liveClientCache = null;
let portfolioSaveChain = Promise.resolve();

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function json(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function toNum(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function parseJsonList(value, fallback = []) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return fallback;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function parseEnvText(text = '') {
  const env = {};
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const idx = line.indexOf('=');
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    env[key] = value;
  }
  return env;
}

function envValue(value) {
  if (value === undefined || value === null) return '';
  const str = String(value);
  if (!/[\s#"'\\]/.test(str)) return str;
  return JSON.stringify(str);
}

function maskSecret(value) {
  if (!value) return '';
  const s = String(value);
  if (s.length <= 10) return '••••';
  return `${s.slice(0, 5)}…${s.slice(-4)}`;
}

const LIVE_ENV_FIELDS = [
  'POLY_LIVE_TRADING',
  'POLY_PRIVATE_KEY',
  'POLY_API_KEY',
  'POLY_API_SECRET',
  'POLY_API_PASSPHRASE',
  'POLY_SIGNATURE_TYPE',
  'POLY_FUNDER_ADDRESS',
  'POLY_WALLET_ADDRESS',
  'POLY_MAX_TRADE_USDC',
  'POLY_MAX_ACTIVE_TRADES',
  'POLY_MAX_DAILY_LOSS',
  'POLY_SLIPPAGE_BPS',
  'POLY_LIVE_AUTO_CLOSE',
  'POLY_ACCOUNT_SYNC_MS',
  'POLY_CLOB_HOST',
];
const LIVE_SECRET_FIELDS = new Set(['POLY_PRIVATE_KEY', 'POLY_API_KEY', 'POLY_API_SECRET', 'POLY_API_PASSPHRASE']);

function syncLocalEnvToRuntime() {
  if (!existsSync(ENV_PATH)) return {};
  const before = LIVE_ENV_FIELDS.map((key) => process.env[key] || '').join('\0');
  const env = parseEnvText(readFileSync(ENV_PATH, 'utf8'));
  for (const field of LIVE_ENV_FIELDS) {
    if (!(field in env)) continue;
    const value = String(env[field] ?? '').trim();
    // Empty secret fields in the dashboard should not wipe a still-running client.
    if (LIVE_SECRET_FIELDS.has(field) && !value) continue;
    process.env[field] = value;
  }
  const after = LIVE_ENV_FIELDS.map((key) => process.env[key] || '').join('\0');
  if (before !== after) liveClientCache = null;
  return env;
}

async function readLocalEnv() {
  if (!existsSync(ENV_PATH)) return {};
  return parseEnvText(await readFile(ENV_PATH, 'utf8'));
}

function liveSettingsFromEnv(env) {
  return {
    POLY_LIVE_TRADING: env.POLY_LIVE_TRADING || '0',
    POLY_PRIVATE_KEY: maskSecret(env.POLY_PRIVATE_KEY),
    POLY_API_KEY: maskSecret(env.POLY_API_KEY),
    POLY_API_SECRET: maskSecret(env.POLY_API_SECRET),
    POLY_API_PASSPHRASE: maskSecret(env.POLY_API_PASSPHRASE),
    POLY_SIGNATURE_TYPE: env.POLY_SIGNATURE_TYPE || (env.POLY_FUNDER_ADDRESS ? 'POLY_PROXY' : 'EOA'),
    POLY_FUNDER_ADDRESS: env.POLY_FUNDER_ADDRESS || '',
    POLY_WALLET_ADDRESS: env.POLY_WALLET_ADDRESS || env.POLY_FUNDER_ADDRESS || '',
    POLY_MAX_TRADE_USDC: env.POLY_MAX_TRADE_USDC || '2',
    POLY_MAX_ACTIVE_TRADES: env.POLY_MAX_ACTIVE_TRADES || '3',
    POLY_MAX_DAILY_LOSS: env.POLY_MAX_DAILY_LOSS || '10',
    POLY_SLIPPAGE_BPS: env.POLY_SLIPPAGE_BPS || '150',
    POLY_LIVE_AUTO_CLOSE: env.POLY_LIVE_AUTO_CLOSE || '1',
    POLY_ACCOUNT_SYNC_MS: env.POLY_ACCOUNT_SYNC_MS || '60000',
    POLY_CLOB_HOST: env.POLY_CLOB_HOST || 'https://clob.polymarket.com',
  };
}

async function saveLiveSettings(updates = {}) {
  const current = await readLocalEnv();
  const next = { ...current };
  for (const field of LIVE_ENV_FIELDS) {
    if (!(field in updates)) continue;
    const raw = updates[field];
    if (LIVE_SECRET_FIELDS.has(field) && String(raw || '').trim() === '') continue; // blank keeps existing secret
    next[field] = String(raw ?? '').trim();
  }
  next.POLY_CLOB_HOST ||= 'https://clob.polymarket.com';
  const liveBlock = [
    '# Prediction Market Scout live trading settings',
    '# Written by the local dashboard. Keep this file private.',
    ...LIVE_ENV_FIELDS.map((key) => `${key}=${envValue(next[key] ?? '')}`),
    '',
  ].join('\n');
  const preserved = Object.entries(next)
    .filter(([key]) => !LIVE_ENV_FIELDS.includes(key))
    .map(([key, value]) => `${key}=${envValue(value)}`);
  const content = `${liveBlock}${preserved.length ? `\n# Other local env\n${preserved.join('\n')}\n` : ''}`;
  await writeFile(ENV_PATH, content, { mode: 0o600 });
  try { await chmod(ENV_PATH, 0o600); } catch {}
  syncLocalEnvToRuntime();
  return { settings: liveSettingsFromEnv(next), status: liveConfigStatus(), restartRequired: false, envPath: ENV_PATH };
}


function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function hoursUntil(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return 9999;
  return (t - Date.now()) / 36e5;
}

function hoursSince(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return 9999;
  return (Date.now() - t) / 36e5;
}

function calcFeeAdjusted({ platform, price, contracts = 1 }) {
  // Conservative approximation. Exact fees can vary by jurisdiction/account/product.
  // Kalshi fee approximation: ceil(0.07 * contracts * price * (1-price)) dollars/euros.
  const p = clamp(price, 0.001, 0.999);
  if (platform === 'Kalshi') return Math.ceil(0.07 * contracts * p * (1 - p) * 100) / 100;
  return 0;
}

function minOrderUsdcForMarket(market = {}) {
  return market.platform === 'Polymarket' ? POLYMARKET_MIN_ORDER_USDC : 0.01;
}

function clampOpenStake(market, stake, max) {
  const min = minOrderUsdcForMarket(market);
  const cap = Math.max(0, toNum(max));
  if (cap < min) throw new Error(`not enough cash for ${market.platform || 'market'} minimum order ($${min.toFixed(2)})`);
  const value = toNum(stake, min);
  if (value < min) throw new Error(`${market.platform || 'market'} minimum order is $${min.toFixed(2)}`);
  return clamp(value, min, cap);
}

function estimateModelProbability(market) {
  // Transparent heuristic; not financial advice and not a profit guarantee.
  const p = clamp(market.price, 0.001, 0.999);
  const liquidityBoost = Math.tanh(Math.log10(1 + market.liquidity) / 8) * 0.025;
  const volumeBoost = Math.tanh(Math.log10(1 + market.volume24h) / 8) * 0.025;
  const momentum = clamp((market.price - (market.previousPrice || market.price)) * 0.35, -0.04, 0.04);
  const time = hoursUntil(market.closeTime);
  const timePenalty = time < 0 ? -0.08 : time < 6 ? -0.025 : time > 24 * 180 ? -0.02 : 0;
  return clamp(p + liquidityBoost + volumeBoost + momentum + timePenalty, 0.001, 0.999);
}

function recommendationFor(market, bankroll, riskPct) {
  const implied = clamp(market.price, 0.001, 0.999);
  const modelP = estimateModelProbability(market);
  const edge = modelP - implied;
  const payoutMultiple = (1 - implied) / implied;
  const kelly = edge <= 0 ? 0 : clamp((payoutMultiple * modelP - (1 - modelP)) / payoutMultiple, 0, 0.25);
  const riskBudget = Math.max(0, bankroll * riskPct);
  const stake = Math.max(0, Math.min(bankroll * kelly * 0.5, riskBudget));
  const estContracts = implied > 0 ? stake / implied : 0;
  const estFees = calcFeeAdjusted({ platform: market.platform, price: implied, contracts: estContracts });
  const expectedValue = stake <= 0 ? 0 : stake * ((modelP / implied) - 1) - estFees;
  const liquidityScore = Math.tanh(Math.log10(1 + market.liquidity) / 7);
  const volumeScore = Math.tanh(Math.log10(1 + market.volume24h) / 7);
  const spreadPenalty = clamp(market.spread || 0.02, 0, 0.2) * 1.5;
  const score = edge * 100 + liquidityScore * 10 + volumeScore * 8 - spreadPenalty * 10;
  const closeIf = [
    `Take profit if price reaches ${(Math.min(0.99, implied + Math.max(0.06, edge * 1.8)) * 100).toFixed(1)}¢`,
    `Cut if price falls below ${(Math.max(0.01, implied - Math.max(0.04, edge || 0.03) * 1.4) * 100).toFixed(1)}¢`,
    'Re-check after major news, liquidity drop, or spread widens > 8¢',
  ];
  const minOrder = minOrderUsdcForMarket(market);
  const action = edge > 0.035 && expectedValue > 0 && stake >= minOrder ? 'candidate' : edge > 0.015 ? 'watch' : 'avoid';
  return { implied, modelP, edge, kelly, stake, estFees, expectedValue, score, closeIf, action };
}

function normalizePolymarket(m) {
  const outcomes = parseJsonList(m.outcomes);
  const prices = parseJsonList(m.outcomePrices).map((x) => toNum(x));
  const yesIndex = Math.max(0, outcomes.findIndex((x) => String(x).toLowerCase() === 'yes'));
  const tokenIds = parseJsonList(m.clobTokenIds);
  const price = prices[yesIndex] || prices[0] || toNum(m.bestAsk) || toNum(m.lastTradePrice) || 0;
  return {
    id: `poly-${m.id}`,
    platform: 'Polymarket',
    marketId: String(m.id),
    conditionId: m.conditionId,
    title: m.question || m.title || m.slug,
    side: outcomes[yesIndex] || 'Yes',
    tokenId: tokenIds[yesIndex] || tokenIds[0] || '',
    price,
    previousPrice: price,
    liquidity: toNum(m.liquidityNum ?? m.liquidity),
    volume24h: toNum(m.volume24hr ?? m.volume24hrClob),
    volume: toNum(m.volumeNum ?? m.volume),
    openInterest: 0,
    closeTime: m.endDate || m.endDateIso,
    createdAt: m.createdAt || m.startDate || m.startDateIso,
    url: m.slug ? `https://polymarket.com/market/${m.slug}` : 'https://polymarket.com',
    raw: m,
  };
}

function normalizeKalshi(m) {
  const yesAsk = toNum(m.yes_ask_dollars || m.yes_ask, 0);
  const yesBid = toNum(m.yes_bid_dollars || m.yes_bid, 0);
  const last = toNum(m.last_price_dollars || m.last_price, 0);
  const price = yesAsk || last || yesBid;
  return {
    id: `kalshi-${m.ticker}`,
    platform: 'Kalshi',
    marketId: String(m.ticker),
    title: m.title || m.event_ticker || m.ticker,
    side: 'YES',
    price,
    previousPrice: toNum(m.previous_yes_ask_dollars || m.previous_price_dollars, price),
    liquidity: toNum(m.liquidity_dollars),
    volume24h: toNum(m.volume_24h_fp) / 100 || toNum(m.volume_24h),
    volume: toNum(m.volume_fp) / 100 || toNum(m.volume),
    openInterest: toNum(m.open_interest_fp) / 100,
    spread: yesAsk && yesBid ? Math.max(0, yesAsk - yesBid) : undefined,
    closeTime: m.close_time || m.expiration_time,
    createdAt: m.created_time || m.open_time,
    url: `https://kalshi.com/markets/${m.ticker}`,
    raw: m,
  };
}

async function fetchJson(url) {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': USER_AGENT } });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  return r.json();
}

async function fetchPolymarket() {
  const params = new URLSearchParams({ active: 'true', closed: 'false', limit: '120', order: 'volume24hr', ascending: 'false' });
  const data = await fetchJson(`${POLYMARKET_GAMMA}?${params}`);
  return (Array.isArray(data) ? data : []).map(normalizePolymarket).filter((m) => m.price > 0 && m.price < 1);
}


function polymarketSlugFromUrl(url = '') {
  try {
    const u = new URL(url);
    return u.pathname.split('/').filter(Boolean).at(-1) || '';
  } catch {
    return '';
  }
}

function normalizePolymarketForTrade(m, trade) {
  const outcomes = parseJsonList(m.outcomes);
  const prices = parseJsonList(m.outcomePrices).map((x) => toNum(x));
  let idx = outcomes.findIndex((x) => sameOutcome(x, trade.side));
  if (idx < 0 && sameOutcome(trade.side, 'yes')) idx = outcomes.findIndex((x) => sameOutcome(x, 'yes'));
  if (idx < 0 && sameOutcome(trade.side, 'no')) idx = outcomes.findIndex((x) => sameOutcome(x, 'no'));
  if (idx < 0) idx = 0;
  const tokenIds = parseJsonList(m.clobTokenIds);
  const price = prices[idx] ?? toNum(m.lastTradePrice, trade.lastPrice ?? trade.entryPrice);
  return {
    id: `poly-open-${trade.id}`,
    platform: 'Polymarket',
    marketId: String(trade.marketId),
    conditionId: m.conditionId || trade.conditionId,
    title: m.question || trade.title,
    side: trade.side,
    tokenId: trade.tokenId || tokenIds[idx] || '',
    price: clamp(price, 0.001, 0.999),
    previousPrice: clamp(price, 0.001, 0.999),
    liquidity: toNum(m.liquidityNum ?? m.liquidity),
    volume24h: toNum(m.volume24hr ?? m.volume24hrClob),
    volume: toNum(m.volumeNum ?? m.volume),
    openInterest: 0,
    closeTime: m.closedTime || m.endDate || m.endDateIso || trade.closeTime,
    createdAt: m.createdAt || m.startDate || m.startDateIso,
    url: m.slug ? `https://polymarket.com/market/${m.slug}` : trade.url,
    closed: polymarketMarketIsOver(m),
    acceptingOrders: m.acceptingOrders !== false,
    raw: m,
  };
}

function polymarketMarketIsOver(m = {}) {
  const status = String(m.umaResolutionStatus || m.resolutionStatus || m.status || '').toLowerCase();
  const closeTime = m.closedTime || m.endDate || m.endDateIso || m.closeTime || m.expiration_time;
  // Gamma endDate is unreliable for sports: it can be the scheduled game time,
  // while the market can remain live, or a later settlement date. Treat only
  // explicit market/resolution states as over so we do not hide good live games.
  return Boolean(m.closed) || m.active === false || m.acceptingOrders === false || /proposed|resolved|final|closed|settled/.test(status);
}

async function fetchPolymarketOpenTradeMarkets(openTrades = []) {
  const trades = openTrades.filter((t) => t.platform === 'Polymarket' && t.url).filter((t) => polymarketSlugFromUrl(t.url));
  const unique = [...new Map(trades.map((t) => [`${polymarketSlugFromUrl(t.url)}:${t.marketId}:${t.side}`, t])).values()];
  const results = await Promise.allSettled(unique.map(async (trade) => {
    const slug = polymarketSlugFromUrl(trade.url);
    const m = await fetchJson(`${POLYMARKET_GAMMA}/slug/${encodeURIComponent(slug)}`);
    return normalizePolymarketForTrade(m, trade);
  }));
  return results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
}


async function fetchCryptoPolymarket() {
  const params = new URLSearchParams({ active: 'true', closed: 'false', limit: String(CRYPTO_MARKET_LIMIT), order: 'volume24hr', ascending: 'false' });
  const data = await fetchJson(`${POLYMARKET_GAMMA}?${params}`);
  return (Array.isArray(data) ? data : [])
    .map(normalizePolymarket)
    .filter((m) => m.price > 0 && m.price < 1)
    .filter(isShortTermCryptoMarket)
    .map((m) => ({ ...m, lane: 'crypto' }));
}

async function fetchKalshi() {
  const params = new URLSearchParams({ status: 'open', limit: '200' });
  const data = await fetchJson(`${KALSHI_MARKETS}?${params}`);
  return (data.markets || []).map(normalizeKalshi).filter((m) => m.price > 0 && m.price < 1);
}


function sameOutcome(a = '', b = '') {
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}


function isCryptoText(text = '') {
  return /bitcoin|btc|ethereum|eth\b|solana|\bsol\b|xrp|doge|crypto|up or down|higher or lower/i.test(String(text));
}

function isSportsText(text = '') {
  return /\b(nba|nfl|mlb|nhl|ufc|mma|boxing|tennis|soccer|football|fifa|world cup|champions league|premier league|la liga|serie a|bundesliga|mls|atp|wta|open:|vs\.?| v )\b|madrid open|wimbledon|roland garros|us open|australian open/i.test(String(text));
}

function liveSportsBlockReason(market = {}) {
  if (!isSportsText(`${market.title || ''} ${market.raw?.eventSlug || ''} ${market.raw?.category || ''}`)) return '';
  const h = hoursUntil(market.closeTime || market.endDate);
  if (h < LIVE_SPORTS_MIN_HOURS_TO_CLOSE) return `sports market closes in ${Math.max(0, h / 24).toFixed(1)}d (< ${(LIVE_SPORTS_MIN_HOURS_TO_CLOSE / 24).toFixed(0)}d minimum)`;
  return '';
}

function isShortTermCryptoMarket(market = {}) {
  const title = market.title || market.question || market.slug || '';
  const h = hoursUntil(market.closeTime || market.endDate);
  return isCryptoText(title) && (h <= CRYPTO_MAX_HOURS_TO_CLOSE || /up or down|higher or lower|5\s*min|15\s*min|hour/i.test(title));
}

function tradeMarketId(trade = {}) {
  return String(trade.conditionId || trade.market || trade.marketId || trade.slug || trade.question || '').toLowerCase();
}

function detectRecentInstantFlipTrades(trades = []) {
  const lookbackMs = WALLET_FLIP_LOOKBACK_HOURS * 36e5;
  const instantMs = WALLET_INSTANT_EXIT_MINUTES * 60_000;
  const recent = trades
    .map((t) => ({
      ...t,
      atMs: toNum(t.timestamp) ? toNum(t.timestamp) * 1000 : Date.parse(t.createdAt || t.created_at || t.time || ''),
      marketKey: tradeMarketId(t),
      outcomeKey: String(t.outcome || t.sideOutcome || '').trim().toLowerCase(),
      sideKey: String(t.side || '').trim().toUpperCase(),
    }))
    .filter((t) => Number.isFinite(t.atMs) && Date.now() - t.atMs <= lookbackMs && t.marketKey && t.outcomeKey)
    .sort((a, b) => a.atMs - b.atMs);

  let instantRoundTrips = 0;
  let instantFlips = 0;
  for (let i = 0; i < recent.length; i += 1) {
    const buy = recent[i];
    if (buy.sideKey !== 'BUY') continue;
    const sell = recent.slice(i + 1).find((t) => t.marketKey === buy.marketKey && t.outcomeKey === buy.outcomeKey && t.sideKey === 'SELL' && t.atMs - buy.atMs <= instantMs);
    if (!sell) continue;
    instantRoundTrips += 1;
    const oppositeBuy = recent.slice(i + 1).find((t) => t.marketKey === buy.marketKey && t.outcomeKey !== buy.outcomeKey && t.sideKey === 'BUY' && t.atMs - buy.atMs <= instantMs * 2);
    if (oppositeBuy) instantFlips += 1;
  }
  return {
    suspicious: instantRoundTrips >= 1,
    instantRoundTrips,
    instantFlips,
    lookbackHours: WALLET_FLIP_LOOKBACK_HOURS,
    instantExitMinutes: WALLET_INSTANT_EXIT_MINUTES,
  };
}


async function fetchWalletTrackRecord(wallet) {
  const key = String(wallet || '').toLowerCase();
  const cached = walletTrackCache.get(key);
  if (cached && Date.now() - cached.at < 10 * CACHE_TTL_MS) return cached.value;

  const lbParams = new URLSearchParams({ timePeriod: 'ALL', orderBy: 'PNL', limit: '1', user: wallet });
  const tradesParams = new URLSearchParams({ user: wallet, limit: '250', takerOnly: 'false' });
  const positionsParams = new URLSearchParams({ user: wallet, limit: '200', status: 'ALL', sizeThreshold: '0' });
  const [leaderboardResult, tradesResult, positionsResult] = await Promise.allSettled([
    fetchJson(`${POLYMARKET_DATA}/v1/leaderboard?${lbParams}`),
    fetchJson(`${POLYMARKET_DATA}/trades?${tradesParams}`),
    fetchJson(`${POLYMARKET_DATA}/positions?${positionsParams}`),
  ]);

  const lb = leaderboardResult.status === 'fulfilled' ? leaderboardResult.value?.[0] : null;
  const trades = tradesResult.status === 'fulfilled' ? tradesResult.value || [] : [];
  const positions = positionsResult.status === 'fulfilled' ? positionsResult.value || [] : [];
  const timestamps = trades.map((t) => toNum(t.timestamp)).filter(Boolean).sort((a, b) => a - b);
  const firstSeen = timestamps.length ? new Date(timestamps[0] * 1000).toISOString() : null;
  const lastSeen = timestamps.length ? new Date(timestamps.at(-1) * 1000).toISOString() : null;
  const ageDays = timestamps.length ? (Date.now() - timestamps[0] * 1000) / 864e5 : 0;
  const tradeCount = trades.length;
  const pnl = toNum(lb?.pnl);
  const volume = toNum(lb?.vol);
  const resolvedPositions = positions.filter((pos) => toNum(pos.curPrice, 0.5) <= 0.01 || toNum(pos.curPrice, 0.5) >= 0.99 || toNum(pos.currentValue) === 0);
  const winningPositions = resolvedPositions.filter((pos) => toNum(pos.cashPnl) + toNum(pos.realizedPnl) > 0 || toNum(pos.curPrice) >= 0.99);
  const estimatedWinRate = resolvedPositions.length ? winningPositions.length / resolvedPositions.length : null;
  const activePositions = positions.filter((pos) => toNum(pos.currentValue) > 1).length;
  const recentFlip = detectRecentInstantFlipTrades(trades);
  const seasoned = ageDays >= MIN_WALLET_AGE_DAYS && tradeCount >= MIN_WALLET_TRADES && pnl >= MIN_WALLET_PNL && !recentFlip.suspicious;
  const winRateBoost = estimatedWinRate === null ? 0 : (estimatedWinRate - MIN_WALLET_WIN_RATE) * 35;
  const score = (seasoned ? 20 : -12) + Math.tanh(pnl / 5000) * 25 + Math.tanh(volume / 25000) * 14 + Math.tanh(tradeCount / 100) * 10 + Math.tanh(ageDays / 90) * 8 + Math.tanh(activePositions / 25) * 6 + winRateBoost;
  const value = {
    wallet,
    userName: lb?.userName || '',
    pnl,
    volume,
    rank: lb?.rank || null,
    tradeCount,
    resolvedCount: resolvedPositions.length,
    estimatedWinRate,
    activePositions,
    firstSeen,
    lastSeen,
    ageDays,
    seasoned,
    recentFlip,
    score,
    requirements: {
      minAgeDays: MIN_WALLET_AGE_DAYS,
      minTrades: MIN_WALLET_TRADES,
      minPnl: MIN_WALLET_PNL,
      minEstimatedWinRate: MIN_WALLET_WIN_RATE,
      noRecentInstantFlip: true,
      flipLookbackHours: WALLET_FLIP_LOOKBACK_HOURS,
      instantExitMinutes: WALLET_INSTANT_EXIT_MINUTES,
    },
  };
  walletTrackCache.set(key, { at: Date.now(), value });
  return value;
}

async function fetchPolymarketWalletIntel(market) {
  if (market.platform !== 'Polymarket' || !market.conditionId) {
    return { available: false, reason: 'Wallet intelligence currently supports Polymarket markets with a conditionId.' };
  }
  const cacheKey = `${market.conditionId}:${market.side}`;
  const cached = walletIntelCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;

  const posParams = new URLSearchParams({
    market: market.conditionId,
    status: 'OPEN',
    sortBy: 'TOTAL_PNL',
    sortDirection: 'DESC',
    limit: '40',
  });
  const tradeParams = new URLSearchParams({
    market: market.conditionId,
    limit: '100',
    takerOnly: 'false',
  });

  const [positionsResult, tradesResult] = await Promise.allSettled([
    fetchJson(`${POLYMARKET_DATA}/v1/market-positions?${posParams}`),
    fetchJson(`${POLYMARKET_DATA}/trades?${tradeParams}`),
  ]);

  if (positionsResult.status !== 'fulfilled') {
    const value = { available: false, reason: positionsResult.reason.message };
    walletIntelCache.set(cacheKey, { at: Date.now(), value });
    return value;
  }

  const flatPositions = [];
  for (const tokenGroup of positionsResult.value || []) {
    for (const pos of tokenGroup.positions || []) flatPositions.push(pos);
  }

  const candidatePositions = flatPositions
    .filter((p) => sameOutcome(p.outcome, market.side))
    .sort((a, b) => toNum(b.totalPnl) - toNum(a.totalPnl))
    .slice(0, 25);

  const trackRecords = await Promise.allSettled(candidatePositions.map((p) => fetchWalletTrackRecord(p.proxyWallet)));
  const targetPositions = candidatePositions
    .map((p, i) => {
      const trackRecord = trackRecords[i].status === 'fulfilled' ? trackRecords[i].value : { seasoned: false, pnl: 0, tradeCount: 0, ageDays: 0, score: -20 };
      return {
        wallet: p.proxyWallet,
        name: trackRecord.userName || p.name || `${String(p.proxyWallet || '').slice(0, 6)}…${String(p.proxyWallet || '').slice(-4)}`,
        outcome: p.outcome,
        size: toNum(p.size),
        avgPrice: toNum(p.avgPrice),
        currentPrice: toNum(p.currPrice),
        currentValue: toNum(p.currentValue),
        cashPnl: toNum(p.cashPnl),
        realizedPnl: toNum(p.realizedPnl),
        totalPnl: toNum(p.totalPnl),
        verified: Boolean(p.verified),
        trackRecord,
        walletScore: trackRecord.score + Math.tanh(toNum(p.totalPnl) / 1000) * 10 + Math.tanh(toNum(p.currentValue) / 1000) * 6 + Math.tanh(toNum(trackRecord.volume) / 100000) * 5 + (trackRecord.estimatedWinRate === null ? 0 : (trackRecord.estimatedWinRate - 0.5) * 20),
      };
    })
    .filter((p) => p.trackRecord.seasoned)
    .sort((a, b) => b.walletScore - a.walletScore)
    .slice(0, 10);

  const oppositePositions = flatPositions.filter((p) => !sameOutcome(p.outcome, market.side));
  const targetValue = targetPositions.reduce((sum, p) => sum + p.currentValue, 0);
  const oppositeValue = oppositePositions.reduce((sum, p) => sum + toNum(p.currentValue), 0);
  const topWalletPnl = targetPositions.reduce((sum, p) => sum + p.totalPnl + toNum(p.trackRecord?.pnl), 0);

  const trades = tradesResult.status === 'fulfilled' ? tradesResult.value || [] : [];
  const recent = trades.slice(0, 100);
  let recentBuyCash = 0;
  let recentSellCash = 0;
  let smartBuyers = 0;
  let smartSellers = 0;
  const topWallets = new Set(targetPositions.map((p) => String(p.wallet).toLowerCase()));
  for (const trade of recent) {
    if (!sameOutcome(trade.outcome, market.side)) continue;
    const cash = toNum(trade.size) * toNum(trade.price);
    if (trade.side === 'BUY') {
      recentBuyCash += cash;
      if (topWallets.has(String(trade.proxyWallet).toLowerCase())) smartBuyers += 1;
    }
    if (trade.side === 'SELL') {
      recentSellCash += cash;
      if (topWallets.has(String(trade.proxyWallet).toLowerCase())) smartSellers += 1;
    }
  }

  const valueBias = targetValue / Math.max(1, targetValue + oppositeValue);
  const flowBias = (recentBuyCash - recentSellCash) / Math.max(1, recentBuyCash + recentSellCash);
  const seasonedCount = targetPositions.length;
  const score = seasonedCount === 0 ? -18 : clamp((valueBias - 0.5) * 30 + Math.tanh(topWalletPnl / 10000) * 16 + flowBias * 18 + Math.tanh(seasonedCount / 5) * 10, -25, 40);
  const closeSignal = smartSellers > smartBuyers || flowBias < -0.25
    ? 'warning: profitable wallets/recent flow are selling or fading this side'
    : flowBias > 0.25
      ? 'supportive: recent flow is buying this side'
      : 'neutral: no strong wallet-flow close signal';

  const value = {
    available: true,
    market: market.conditionId,
    side: market.side,
    refreshedAt: new Date().toISOString(),
    score,
    seasonedCount,
    filters: { minAgeDays: MIN_WALLET_AGE_DAYS, minTrades: MIN_WALLET_TRADES, minPnl: MIN_WALLET_PNL, minEstimatedWinRate: MIN_WALLET_WIN_RATE, noRecentInstantFlip: true, flipLookbackHours: WALLET_FLIP_LOOKBACK_HOURS, instantExitMinutes: WALLET_INSTANT_EXIT_MINUTES },
    valueBias,
    recentBuyCash,
    recentSellCash,
    smartBuyers,
    smartSellers,
    closeSignal,
    wallets: targetPositions,
    note: 'Wallets are filtered to avoid brand-new/lucky/spoofing accounts: minimum age, trade count, and all-time leaderboard PnL are required. Public API does not expose perfect resolved win-rate here, so track record uses all-time PnL/volume/trade history, estimated win rate from resolved/zero-value positions, active positions, plus current market PnL/flow.',
  };
  walletIntelCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

async function attachWalletSignals(markets) {
  const poly = markets.filter((m) => m.platform === 'Polymarket' && m.conditionId).slice(0, 10);
  const results = await Promise.allSettled(poly.map((m) => fetchPolymarketWalletIntel(m)));
  const byId = new Map();
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') byId.set(poly[i].id, result.value);
  });
  return markets.map((m) => {
    const walletIntel = byId.get(m.id);
    if (!walletIntel?.available) return m;
    return {
      ...m,
      walletIntel: {
        ...walletIntel,
        wallets: walletIntel.wallets.slice(0, 3),
      },
      rec: {
        ...m.rec,
        score: m.rec.score + walletIntel.score,
        closeIf: [...m.rec.closeIf, `Wallet flow: ${walletIntel.closeSignal}`],
      },
    };
  });
}

function defaultPortfolio() {
  const now = new Date().toISOString();
  return {
    version: 2,
    currency: 'USD',
    currentMode: 'paper',
    modes: {
      paper: { label: 'Paper trading', startingCash: 100, cash: 100 },
      real: { label: 'Real money tracking', startingCash: 100, cash: 100 },
    },
    createdAt: now,
    updatedAt: now,
    openTrades: [],
    closedTrades: [],
    equityHistory: [],
    bot: defaultBot(),
  };
}

function defaultBot() {
  return {
    enabled: false,
    autoTune: true,
    activeProfile: 'balanced',
    profiles: {
      conservative: { riskPct: 0.01, maxActiveTrades: 2, minScore: 20, minEdge: 0.02 },
      balanced: { riskPct: 0.02, maxActiveTrades: 3, minScore: 14, minEdge: 0.015 },
      aggressive: { riskPct: 0.035, maxActiveTrades: 5, minScore: 10, minEdge: 0.01 },
    },
    takeProfitPct: 0.25,
    stopLossPct: 0.15,
    cooldownMinutes: 10,
    lastRunAt: null,
    lastTuneAt: null,
    lastAction: 'Bot has not run yet.',
    currentCopyKeys: [],
    liveBot: {
      enabled: false,
      activeProfile: 'balanced',
      profiles: {
        conservative: { riskPct: 0.03, maxActiveTrades: 1, minScore: 20, minEdge: 0.02 },
        balanced: { riskPct: 0.05, maxActiveTrades: 2, minScore: 14, minEdge: 0.015 },
        aggressive: { riskPct: 0.08, maxActiveTrades: 3, minScore: 10, minEdge: 0.01 },
      },
      cooldownMinutes: 10,
      lastRunAt: null,
      lastAction: 'Live bot has not run yet.',
      failedOpenKeys: {},
    },
    events: [],
  };
}

function normalizePortfolio(portfolio) {
  const base = defaultPortfolio();
  const migrated = { ...base, ...portfolio };
  if (!migrated.modes) {
    migrated.modes = {
      paper: { label: 'Paper trading', startingCash: toNum(portfolio.startingCash, 100), cash: toNum(portfolio.cash, 100) },
      real: { label: 'Real money tracking', startingCash: 100, cash: 100 },
    };
  }
  migrated.currentMode = migrated.currentMode === 'real' ? 'real' : 'paper';
  migrated.modes.paper = { ...base.modes.paper, ...(migrated.modes.paper || {}) };
  migrated.modes.real = { ...base.modes.real, ...(migrated.modes.real || {}) };
  migrated.openTrades = (migrated.openTrades || []).map((t) => ({ mode: 'paper', ...t }));
  migrated.closedTrades = (migrated.closedTrades || []).map((t) => ({ mode: 'paper', ...t }));
  migrated.equityHistory = Array.isArray(migrated.equityHistory) ? migrated.equityHistory : [];
  migrated.bot = { ...defaultBot(), ...(migrated.bot || {}) };
  migrated.bot.profiles = { ...defaultBot().profiles, ...(migrated.bot.profiles || {}) };
  for (const [name, profile] of Object.entries(defaultBot().profiles)) migrated.bot.profiles[name] = { ...profile, ...(migrated.bot.profiles[name] || {}) };
  migrated.bot.liveBot = { ...defaultBot().liveBot, ...(migrated.bot.liveBot || {}) };
  migrated.bot.liveBot.failedOpenKeys = migrated.bot.liveBot.failedOpenKeys && typeof migrated.bot.liveBot.failedOpenKeys === 'object' ? migrated.bot.liveBot.failedOpenKeys : {};
  migrated.bot.liveBot.profiles = { ...defaultBot().liveBot.profiles, ...(migrated.bot.liveBot.profiles || {}) };
  for (const [name, profile] of Object.entries(defaultBot().liveBot.profiles)) migrated.bot.liveBot.profiles[name] = { ...profile, ...(migrated.bot.liveBot.profiles[name] || {}) };
  // Live bot is intentionally single-settings now: keep legacy profiles in sync so nothing silently overrides the UI.
  const currentLiveProfile = migrated.bot.liveBot.profiles[migrated.bot.liveBot.activeProfile] || migrated.bot.liveBot.profiles.balanced;
  for (const profile of Object.values(migrated.bot.liveBot.profiles)) {
    profile.riskPct = clamp(toNum(currentLiveProfile.riskPct, 0.05), 0.001, 0.25);
    profile.maxActiveTrades = LIVE_MAX_ACTIVE_TRADES;
    profile.minScore = toNum(currentLiveProfile.minScore, 14);
    profile.minEdge = clamp(toNum(currentLiveProfile.minEdge, 0.015), 0, 0.25);
  }
  migrated.bot.liveBot.activeProfile = 'balanced';
  migrated.bot.events = Array.isArray(migrated.bot.events) ? migrated.bot.events.slice(-200) : [];
  return migrated;
}

async function loadPortfolio() {
  await mkdir(DATA_DIR, { recursive: true });
  if (!existsSync(PORTFOLIO_PATH)) {
    const portfolio = defaultPortfolio();
    await savePortfolio(portfolio);
    return portfolio;
  }
  const text = await readFile(PORTFOLIO_PATH, 'utf8');
  try {
    return normalizePortfolio(JSON.parse(text));
  } catch (error) {
    const match = /position (\d+)/.exec(error.message || '');
    if (match) {
      const end = Number(match[1]);
      try {
        const recovered = JSON.parse(text.slice(0, end));
        await writeFile(join(DATA_DIR, `portfolio.corrupt-${Date.now()}.json`), text);
        await savePortfolio(recovered);
        return normalizePortfolio(recovered);
      } catch {}
    }
    throw error;
  }
}

async function savePortfolio(portfolio) {
  portfolio.updatedAt = new Date().toISOString();
  const payload = JSON.stringify(portfolio, null, 2);
  const write = async () => {
    await mkdir(DATA_DIR, { recursive: true });
    const tmp = join(DATA_DIR, `portfolio.${process.pid}.${Date.now()}.${randomUUID()}.tmp`);
    await writeFile(tmp, payload);
    await rename(tmp, PORTFOLIO_PATH);
    return portfolio;
  };
  portfolioSaveChain = portfolioSaveChain.then(write, write);
  return portfolioSaveChain;
}

function marketKey(m) {
  return `${m.platform}:${m.marketId}:${m.side}`;
}

function openTradeWatchedGroupKey(trade = {}) {
  const market = String(trade.conditionId || trade.marketId || trade.slug || trade.title || '').toLowerCase();
  const outcome = String(trade.side || 'YES').toLowerCase();
  return market ? `${market}:${outcome}` : '';
}

function watchedWalletSignalForTrade(trade, watchedWalletTrades = {}) {
  const signals = watchedWalletTrades.walletCloseSignals || {};
  return signals[openTradeWatchedGroupKey(trade)] || null;
}

function watchedWalletHoldSignalForTrade(trade, watchedWalletTrades = {}) {
  const signals = watchedWalletTrades.trackedWalletHoldSignals || {};
  return signals[openTradeWatchedGroupKey(trade)] || null;
}

function enrichPortfolio(portfolio, markets = [], watchedWalletTrades = {}) {
  const mode = portfolio.currentMode || 'paper';
  const account = portfolio.modes?.[mode] || portfolio.modes?.paper || { startingCash: 100, cash: 100 };
  const byKey = new Map(markets.map((m) => [marketKey(m), m]));
  let openValue = 0;
  let unrealizedPnl = 0;
  const openTrades = portfolio.openTrades.filter((t) => (t.mode || 'paper') === mode).map((t) => {
    const live = byKey.get(`${t.platform}:${t.marketId}:${t.side}`);
    const currentPrice = live?.price ?? t.lastPrice ?? t.entryPrice;
    const currentValue = t.contracts * currentPrice;
    const exitFees = calcFeeAdjusted({ platform: t.platform, price: currentPrice, contracts: t.contracts });
    const pnl = currentValue - t.entryCost - exitFees;
    openValue += currentValue;
    unrealizedPnl += pnl;
    const baseCloseSignal = closeSignalFor(t, live);
    const walletExitSignal = watchedWalletSignalForTrade(t, watchedWalletTrades);
    const trackedWalletHoldSignal = watchedWalletHoldSignalForTrade(t, watchedWalletTrades);
    const closeSignal = walletExitSignal
      ? { signal: 'CLOSE', reason: 'WALLETS closed the trade', price: currentPrice, walletExit: true }
      : baseCloseSignal;
    return {
      ...t,
      url: live?.url || t.url,
      title: live?.title || t.title,
      lastPrice: currentPrice,
      lastValue: currentValue,
      closeSignal,
      walletExitSignal,
      trackedWalletHoldSignal,
      unrealizedPnl: pnl,
      exitFeesEstimate: exitFees,
      lastRefreshedAt: new Date().toISOString(),
      stale: !live,
    };
  });
  const closedTrades = portfolio.closedTrades.filter((t) => (t.mode || 'paper') === mode);
  const realizedPnl = closedTrades.reduce((sum, t) => sum + toNum(t.realizedPnl), 0);
  const equity = account.cash + openValue;
  return {
    ...portfolio,
    mode,
    account,
    openTrades,
    closedTrades,
    equityHistory: (portfolio.equityHistory || []).filter((p) => (p.mode || 'paper') === mode),
    summary: {
      startingCash: account.startingCash,
      cash: account.cash,
      openValue,
      equity,
      realizedPnl,
      unrealizedPnl,
      totalPnl: realizedPnl + unrealizedPnl,
      openCount: openTrades.length,
      closedCount: closedTrades.length,
    },
  };
}

function recordEquityPoint(portfolio, summary) {
  const mode = portfolio.currentMode || 'paper';
  const now = new Date().toISOString();
  const history = portfolio.equityHistory || [];
  const last = [...history].reverse().find((p) => (p.mode || 'paper') === mode);
  const point = { mode, at: now, equity: summary.equity, cash: summary.cash, openValue: summary.openValue, totalPnl: summary.totalPnl };
  if (last && Date.parse(now) - Date.parse(last.at) < 55_000) Object.assign(last, point);
  else history.push(point);
  portfolio.equityHistory = history.slice(-1000);
}


function addBotEvent(portfolio, type, message, extra = {}) {
  const event = { at: new Date().toISOString(), type, message, ...extra };
  portfolio.bot.events = [event, ...(portfolio.bot.events || [])].slice(0, 200);
  portfolio.bot.lastAction = message;
}

function getBotProfile(bot) {
  return bot.profiles?.[bot.activeProfile] || bot.profiles?.balanced || defaultBot().profiles.balanced;
}

function getLiveBotProfile(bot) {
  const liveBot = bot.liveBot || defaultBot().liveBot;
  const profile = liveBot.profiles?.[liveBot.activeProfile] || liveBot.profiles?.balanced || defaultBot().liveBot.profiles.balanced;
  // One global active-trade limit: the live access setting (POLY_MAX_ACTIVE_TRADES) is authoritative.
  return { ...profile, maxActiveTrades: LIVE_MAX_ACTIVE_TRADES };
}

function openPaperTrade(portfolio, market, stake, note = 'paper bot') {
  const account = portfolio.modes.paper;
  const price = clamp(toNum(market.price), 0.001, 0.999);
  try {
    stake = clampOpenStake(market, stake, account.cash);
  } catch {
    return null;
  }
  const contracts = stake / price;
  const entryFees = calcFeeAdjusted({ platform: market.platform, price, contracts });
  const totalCost = stake + entryFees;
  if (totalCost > account.cash) return null;
  const trade = {
    id: randomUUID(),
    mode: 'paper',
    openedBy: 'bot',
    botProfile: portfolio.bot.activeProfile,
    openedAt: new Date().toISOString(),
    platform: market.platform,
    marketId: String(market.marketId),
    conditionId: market.conditionId,
    title: market.title,
    side: market.side || 'YES',
    tokenId: market.tokenId || '',
    url: market.url,
    closeTime: market.closeTime,
    entryPrice: price,
    lastPrice: price,
    entryScore: toNum(market.rec?.score),
    entryEdge: toNum(market.rec?.edge),
    entrySignal: market.tradeSignal || openSignalFor(market),
    copyKey: market.copySignal?.key || null,
    lane: market.lane || market.copySignal?.lane || 'general',
    openedFromWallets: market.copySignal?.wallets || market.walletIntel?.wallets || [],
    stake,
    contracts,
    entryFees,
    entryCost: totalCost,
    closeRules: market.rec?.closeIf || [],
    note,
  };
  account.cash -= totalCost;
  portfolio.openTrades.unshift(trade);
  addBotEvent(portfolio, 'open', `Opened ${market.platform} paper trade: ${market.title}`, { tradeId: trade.id, stake, price });
  return trade;
}

function closePaperTrade(portfolio, trade, exitPrice, reason = 'paper bot close') {
  const index = portfolio.openTrades.findIndex((t) => t.id === trade.id && (t.mode || 'paper') === 'paper');
  if (index === -1) return null;
  const [stored] = portfolio.openTrades.splice(index, 1);
  exitPrice = clamp(toNum(exitPrice ?? stored.lastPrice ?? stored.entryPrice), 0.001, 0.999);
  const exitFees = calcFeeAdjusted({ platform: stored.platform, price: exitPrice, contracts: stored.contracts });
  const exitValue = stored.contracts * exitPrice;
  const realizedPnl = exitValue - stored.entryCost - exitFees;
  portfolio.modes.paper.cash += exitValue - exitFees;
  const closedAt = new Date().toISOString();
  const openedMs = Date.parse(stored.openedAt);
  const holdingMinutes = Number.isFinite(openedMs) ? Math.max(0, Math.round((Date.parse(closedAt) - openedMs) / 60000)) : null;
  const closed = {
    ...stored,
    closedAt,
    holdingMinutes,
    exitPrice,
    exitValue,
    exitFees,
    grossPnl: exitValue - stored.stake,
    realizedPnl,
    closeReason: reason,
  };
  portfolio.closedTrades.unshift(closed);
  addBotEvent(portfolio, 'close', `Closed paper trade: ${stored.title} (${reason})`, { tradeId: stored.id, realizedPnl });
  return closed;
}

function tunePaperBot(portfolio) {
  const bot = portfolio.bot;
  if (!bot.autoTune) return;
  const now = Date.now();
  if (bot.lastTuneAt && now - Date.parse(bot.lastTuneAt) < 30 * 60_000) return;
  const profiles = Object.keys(bot.profiles || defaultBot().profiles);
  const closed = portfolio.closedTrades.filter((t) => (t.mode || 'paper') === 'paper' && t.openedBy === 'bot');
  const byProfile = new Map(profiles.map((name) => [name, { pnl: 0, count: 0 }]));
  for (const t of closed) {
    const key = t.botProfile || 'balanced';
    if (!byProfile.has(key)) byProfile.set(key, { pnl: 0, count: 0 });
    byProfile.get(key).pnl += toNum(t.realizedPnl);
    byProfile.get(key).count += 1;
  }
  const explored = profiles.filter((name) => (byProfile.get(name)?.count || 0) >= 3);
  if (explored.length) {
    bot.activeProfile = explored.sort((a, b) => byProfile.get(b).pnl - byProfile.get(a).pnl)[0];
  } else {
    const i = profiles.indexOf(bot.activeProfile);
    bot.activeProfile = profiles[(i + 1 + profiles.length) % profiles.length];
  }
  bot.lastTuneAt = new Date().toISOString();
  addBotEvent(portfolio, 'tune', `Auto-tuned paper bot to ${bot.activeProfile} profile`, { profile: bot.activeProfile });
}


function liveConfigStatus() {
  syncLocalEnvToRuntime();
  const missing = [];
  if (!process.env.POLY_PRIVATE_KEY) missing.push('POLY_PRIVATE_KEY');
  if (!process.env.POLY_API_KEY) missing.push('POLY_API_KEY');
  if (!process.env.POLY_API_SECRET) missing.push('POLY_API_SECRET');
  if (!process.env.POLY_API_PASSPHRASE) missing.push('POLY_API_PASSPHRASE');
  const signatureType = process.env.POLY_SIGNATURE_TYPE || (process.env.POLY_FUNDER_ADDRESS ? 'POLY_PROXY' : 'EOA');
  const liveEnabled = process.env.POLY_LIVE_TRADING === '1';
  const liveAutoClose = process.env.POLY_LIVE_AUTO_CLOSE !== '0';
  const clobHost = process.env.POLY_CLOB_HOST || POLYMARKET_CLOB;
  const maxTradeUsdc = Number(process.env.POLY_MAX_TRADE_USDC || LIVE_MAX_TRADE_USDC);
  const maxActiveTrades = Number(process.env.POLY_MAX_ACTIVE_TRADES || LIVE_MAX_ACTIVE_TRADES);
  const maxDailyLoss = Number(process.env.POLY_MAX_DAILY_LOSS || LIVE_MAX_DAILY_LOSS);
  const slippageBps = Number(process.env.POLY_SLIPPAGE_BPS || LIVE_SLIPPAGE_BPS);
  const accountSyncMs = Math.max(15_000, Number(process.env.POLY_ACCOUNT_SYNC_MS || LIVE_ACCOUNT_SYNC_MS));
  return {
    enabled: liveEnabled,
    configured: missing.length === 0,
    ready: liveEnabled && missing.length === 0,
    autoClose: liveAutoClose,
    missing,
    host: clobHost,
    maxTradeUsdc,
    maxActiveTrades,
    maxDailyLoss,
    slippageBps,
    accountSyncMs,
    signatureType,
    funderAddress: process.env.POLY_FUNDER_ADDRESS || '',
    walletAddress: process.env.POLY_WALLET_ADDRESS || process.env.POLY_FUNDER_ADDRESS || '',
    canSyncPortfolio: Boolean(process.env.POLY_WALLET_ADDRESS || process.env.POLY_FUNDER_ADDRESS),
  };
}

function parseSignatureType(value) {
  if (value === undefined || value === '') return process.env.POLY_FUNDER_ADDRESS ? SignatureTypeV2.POLY_PROXY : SignatureTypeV2.EOA;
  if (/^\d+$/.test(String(value))) return Number(value);
  return SignatureTypeV2[String(value)] ?? SignatureTypeV2.POLY_PROXY;
}

function getLiveClient() {
  const status = liveConfigStatus();
  if (!status.ready) throw new Error(`live trading not ready: ${status.missing.join(', ') || 'set POLY_LIVE_TRADING=1'}`);
  if (liveClientCache) return liveClientCache;
  const signer = new Wallet(process.env.POLY_PRIVATE_KEY);
  liveClientCache = new ClobClient({
    host: status.host,
    chain: Chain.POLYGON,
    signer,
    creds: {
      key: process.env.POLY_API_KEY,
      secret: process.env.POLY_API_SECRET,
      passphrase: process.env.POLY_API_PASSPHRASE,
    },
    signatureType: parseSignatureType(process.env.POLY_SIGNATURE_TYPE),
    funderAddress: process.env.POLY_FUNDER_ADDRESS || undefined,
    useServerTime: true,
    retryOnError: true,
    throwOnError: true,
  });
  return liveClientCache;
}

function isWalletBackedMarket(market) {
  return Boolean(market.copySignal || (market.walletIntel?.available && (market.walletIntel.seasonedCount || 0) > 0));
}

function walletId(w) {
  return String(w?.wallet || w?.proxyWallet || w?.address || '').toLowerCase();
}

function smartWalletScore(w) {
  const track = w?.trackRecord || {};
  const pnl = toNum(w?.allTimePnl ?? w?.pnl ?? track.pnl);
  const volume = toNum(w?.allTimeVolume ?? w?.volume ?? track.volume);
  const score = toNum(track.score);
  const active = toNum(track.activePositions);
  const win = toNum(track.estimatedWinRate, 0.5);
  return Math.tanh(pnl / 5000) * 35 + Math.tanh(volume / 100000) * 15 + Math.tanh(score / 20) * 25 + Math.min(10, active) + Math.max(0, win - 0.5) * 30;
}

function copiedWalletStillBacking(trade, live) {
  const opened = new Set((trade.openedFromWallets || []).map(walletId).filter(Boolean));
  if (!opened.size) return true;
  const current = new Set((live?.copySignal?.wallets || []).map(walletId).filter(Boolean));
  if (!current.size) return false;
  return [...opened].some((id) => current.has(id));
}

function liveCopyPriority(market) {
  const wallets = market.copySignal?.wallets || market.walletIntel?.wallets || [];
  const bestWallet = wallets.reduce((best, w) => smartWalletScore(w) > smartWalletScore(best) ? w : best, null);
  return toNum(market.copySignal?.strength) + toNum(market.tradeSignal?.strength) + toNum(market.nextBet?.qualityScore) + smartWalletScore(bestWallet);
}


function slippagePrice(price, side) {
  const p = clamp(toNum(price), 0.001, 0.999);
  const slip = LIVE_SLIPPAGE_BPS / 10000;
  return side === 'SELL' ? clamp(p * (1 - slip), 0.001, 0.999) : clamp(p * (1 + slip), 0.001, 0.999);
}

function todayRealizedLivePnl(portfolio) {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return portfolio.closedTrades
    .filter((t) => (t.mode || 'paper') === 'real' && Date.parse(t.closedAt || '') >= start.getTime())
    .reduce((sum, t) => sum + toNum(t.realizedPnl), 0);
}

function usdcUnitsToDollars(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const str = String(value);
  if (!/^\d+$/.test(str)) return toNum(value, fallback);
  return Number(str) / 1_000_000;
}

function balanceAllowanceToDollars(balanceAllowance, fallback = 0) {
  if (!balanceAllowance || balanceAllowance.error) return fallback;
  return usdcUnitsToDollars(balanceAllowance.balance ?? balanceAllowance.availableBalance ?? balanceAllowance.collateral, fallback);
}


async function orderBookSummary(client, tokenID) {
  const book = await client.getOrderBook(tokenID);
  const bids = (book.bids || []).map((x) => ({ price: toNum(x.price), size: toNum(x.size) })).filter((x) => x.price > 0 && x.size > 0).sort((a, b) => b.price - a.price);
  const asks = (book.asks || []).map((x) => ({ price: toNum(x.price), size: toNum(x.size) })).filter((x) => x.price > 0 && x.size > 0).sort((a, b) => a.price - b.price);
  return { bids, asks, bestBid: bids[0] || null, bestAsk: asks[0] || null };
}

async function hasMatchingLiquidity(client, tokenID, side, price) {
  try {
    const book = await orderBookSummary(client, tokenID);
    const levels = side === Side.BUY ? book.asks : book.bids;
    return levels.some((level) => side === Side.BUY ? level.price <= price : level.price >= price);
  } catch {
    return true; // If the preflight check itself fails, let the actual order return the authoritative error.
  }
}

async function hasReasonableExitLiquidity(client, tokenID, entryPrice) {
  try {
    const book = await orderBookSummary(client, tokenID);
    if (!book.bestBid) return { ok: false, reason: 'no exit bid liquidity' };
    if (book.bestBid.price < 0.01) return { ok: false, reason: `exit bid too low (${book.bestBid.price.toFixed(4)})` };
    if (book.bestAsk && book.bestAsk.price - book.bestBid.price > Math.max(0.08, entryPrice * 0.5)) return { ok: false, reason: `spread too wide (${book.bestBid.price.toFixed(4)}-${book.bestAsk.price.toFixed(4)})` };
    return { ok: true, bestBid: book.bestBid, bestAsk: book.bestAsk };
  } catch {
    return { ok: true, reason: 'order book preflight unavailable' };
  }
}

async function placeLiveMarketOrder({ market, side, amount, price }) {
  const tokenID = market.tokenId;
  if (!tokenID) throw new Error('missing Polymarket tokenId for live order');
  const client = getLiveClient();
  const orderType = OrderType.FAK;
  if (!(await hasMatchingLiquidity(client, tokenID, side, price))) throw new Error(`no matching ${side === Side.BUY ? 'ask' : 'bid'} liquidity at ${price.toFixed(4)} or better`);
  const response = await client.createAndPostMarketOrder({ tokenID, side, amount, price, orderType }, undefined, orderType);
  if (response?.success === false || response?.error || response?.errorMsg) throw new Error(response.error || response.errorMsg || 'live order rejected');
  return response;
}

async function approveLiveOpen(portfolio, market, stake) {
  const status = liveConfigStatus();
  if (!status.ready) throw new Error(`live trading not ready: ${status.missing.join(', ') || 'set POLY_LIVE_TRADING=1'}`);
  if (portfolio.currentMode !== 'real') throw new Error('switch dashboard mode to REAL before approving live orders');
  if (market.platform !== 'Polymarket') throw new Error('live trading currently supports Polymarket only');
  if (!isWalletBackedMarket(market)) throw new Error('live opens require at least one profitable/seasoned wallet signal');
  const account = portfolio.modes.real;
  // Auto-close is only allowed for trades the bot opened itself.
  // Manually opened/synced positions (live-sync) and user-approved opens are hands-off.
  const openLive = portfolio.openTrades.filter((t) => (t.mode || 'paper') === 'real' && t.openedBy === 'live-bot');
  if (openLive.length >= LIVE_MAX_ACTIVE_TRADES) throw new Error(`live max active trades reached (${LIVE_MAX_ACTIVE_TRADES})`);
  if (todayRealizedLivePnl(portfolio) <= -Math.abs(LIVE_MAX_DAILY_LOSS)) throw new Error('live daily loss limit reached');
  const price = clamp(toNum(market.price), 0.001, 0.999);
  const cappedStake = clampOpenStake(market, stake, Math.min(LIVE_MAX_TRADE_USDC, account.cash || LIVE_MAX_TRADE_USDC));
  const exitLiquidity = await hasReasonableExitLiquidity(getLiveClient(), market.tokenId, price);
  if (!exitLiquidity.ok) throw new Error(`unsafe live entry: ${exitLiquidity.reason}`);
  const maxPrice = slippagePrice(price, 'BUY');
  const response = await placeLiveMarketOrder({ market, side: Side.BUY, amount: cappedStake, price: maxPrice });
  const contracts = cappedStake / price;
  const trade = {
    id: randomUUID(),
    mode: 'real',
    openedBy: 'live-approved',
    botProfile: portfolio.bot.activeProfile,
    openedAt: new Date().toISOString(),
    platform: market.platform,
    marketId: String(market.marketId),
    conditionId: market.conditionId,
    title: market.title,
    side: market.side || 'YES',
    tokenId: market.tokenId || '',
    url: market.url,
    entryPrice: price,
    lastPrice: price,
    entryScore: toNum(market.rec?.score),
    entryEdge: toNum(market.rec?.edge),
    entrySignal: market.tradeSignal || openSignalFor(market),
    copyKey: market.copySignal?.key || null,
    lane: market.lane || market.copySignal?.lane || 'live',
    openedFromWallets: market.copySignal?.wallets || market.walletIntel?.wallets || [],
    stake: cappedStake,
    contracts,
    entryFees: 0,
    entryCost: cappedStake,
    closeRules: market.rec?.closeIf || [],
    closeSignal: { signal: 'HOLD', reason: 'live order approved', price },
    live: true,
    liveStatus: 'opened-estimated',
    liveOpenResponse: response,
    note: 'manual-approved live trade; auto-close enabled',
  };
  account.cash = Math.max(0, toNum(account.cash, account.startingCash || 100) - cappedStake);
  portfolio.openTrades.unshift(trade);
  addBotEvent(portfolio, 'live-open', `Approved live Polymarket trade: ${market.title}`, { tradeId: trade.id, stake: cappedStake, price, response });
  return trade;
}


async function openLiveBotTrade(portfolio, market, stake) {
  const status = liveConfigStatus();
  if (!status.ready) throw new Error(`live trading not ready: ${status.missing.join(', ') || 'set POLY_LIVE_TRADING=1'}`);
  if (market.platform !== 'Polymarket') throw new Error('live bot supports Polymarket only');
  const sportsBlock = liveSportsBlockReason(market);
  if (sportsBlock) throw new Error(`live sports blocked: ${sportsBlock}`);
  const strength = toNum(market.tradeSignal?.strength ?? market.nextBet?.qualityScore ?? market.rec?.score);
  const edge = toNum(market.rec?.edge);
  const strongNonWallet = strength >= 18 && edge >= 0.0275 && toNum(market.price) >= 0.02;
  if (!isWalletBackedMarket(market) && !strongNonWallet) throw new Error('live bot entries require wallet backing unless score >= 18 and edge >= 2.75%');
  const account = portfolio.modes.real;
  const price = clamp(toNum(market.price), 0.001, 0.999);
  const cappedStake = clampOpenStake(market, stake, Math.min(LIVE_MAX_TRADE_USDC, account.cash || LIVE_MAX_TRADE_USDC));
  const exitLiquidity = await hasReasonableExitLiquidity(getLiveClient(), market.tokenId, price);
  if (!exitLiquidity.ok) throw new Error(`unsafe live entry: ${exitLiquidity.reason}`);
  const maxPrice = slippagePrice(price, 'BUY');
  const response = await placeLiveMarketOrder({ market, side: Side.BUY, amount: cappedStake, price: maxPrice });
  const contracts = cappedStake / price;
  const liveBot = portfolio.bot.liveBot || defaultBot().liveBot;
  const trade = {
    id: randomUUID(),
    mode: 'real',
    openedBy: 'live-bot',
    botProfile: liveBot.activeProfile,
    openedAt: new Date().toISOString(),
    platform: market.platform,
    marketId: String(market.marketId),
    conditionId: market.conditionId,
    title: market.title,
    side: market.side || 'YES',
    tokenId: market.tokenId || '',
    url: market.url,
    entryPrice: price,
    lastPrice: price,
    entryScore: toNum(market.rec?.score),
    entryEdge: toNum(market.rec?.edge),
    entrySignal: market.tradeSignal || openSignalFor(market),
    copyKey: market.copySignal?.key || null,
    lane: market.lane || market.copySignal?.lane || 'live',
    openedFromWallets: market.copySignal?.wallets || market.walletIntel?.wallets || [],
    stake: cappedStake,
    contracts,
    entryFees: 0,
    entryCost: cappedStake,
    closeRules: market.rec?.closeIf || [],
    closeSignal: { signal: 'HOLD', reason: 'live bot opened', price },
    live: true,
    liveStatus: 'opened-estimated',
    liveOpenResponse: response,
    note: 'auto-opened by live bot; auto-close enabled',
  };
  account.cash = Math.max(0, toNum(account.cash, account.startingCash || 100) - cappedStake);
  portfolio.openTrades.unshift(trade);
  addBotEvent(portfolio, 'live-bot-open', `Live bot opened Polymarket trade: ${market.title}`, { tradeId: trade.id, stake: cappedStake, price, response });
  liveBot.lastAction = `Opened ${market.title}`;
  return trade;
}

async function closeLiveTrade(portfolio, trade, live, reason) {
  if (!LIVE_AUTO_CLOSE) return null;
  const now = Date.now();
  if (trade.lastLiveCloseAttemptAt && now - Date.parse(trade.lastLiveCloseAttemptAt) < 30_000) return null;
  trade.lastLiveCloseAttemptAt = new Date().toISOString();
  let price = slippagePrice(live?.price ?? trade.lastPrice ?? trade.entryPrice, 'SELL');
  try {
    const book = await orderBookSummary(getLiveClient(), trade.tokenId);
    if (book.bestBid && book.bestBid.price < price) price = book.bestBid.price; // emergency stop: cross to the available bid instead of waiting above market
    if (!book.bestBid) throw new Error('no bid liquidity available to close');
    const response = await placeLiveMarketOrder({ market: { tokenId: trade.tokenId }, side: Side.SELL, amount: trade.contracts, price });
    return closePaperTrade(portfolio, trade, price, `live auto-close: ${reason}`) || (() => {
      const idx = portfolio.openTrades.findIndex((t) => t.id === trade.id && (t.mode || 'paper') === 'real');
      if (idx === -1) return null;
      const [stored] = portfolio.openTrades.splice(idx, 1);
      const exitValue = stored.contracts * price;
      portfolio.modes.real.cash += exitValue;
      const closedAt = new Date().toISOString();
      const holdingMinutes = Math.max(0, Math.round((Date.parse(closedAt) - Date.parse(stored.openedAt)) / 60000));
      const closed = { ...stored, closedAt, holdingMinutes, exitPrice: price, exitValue, exitFees: 0, grossPnl: exitValue - stored.stake, realizedPnl: exitValue - stored.entryCost, closeReason: `live auto-close: ${reason}`, liveCloseResponse: response };
      portfolio.closedTrades.unshift(closed);
      addBotEvent(portfolio, 'live-close', `Auto-closed live trade: ${stored.title} (${reason})`, { tradeId: stored.id, realizedPnl: closed.realizedPnl, response });
      return closed;
    })();
  } catch (error) {
    trade.liveCloseError = error.message;
    addBotEvent(portfolio, 'live-close-error', `Live auto-close failed: ${trade.title} (${error.message})`, { tradeId: trade.id });
    return null;
  }
}


function liveWalletAddress() {
  return process.env.POLY_WALLET_ADDRESS || process.env.POLY_FUNDER_ADDRESS || '';
}

async function fetchLiveAccountSnapshot() {
  const wallet = liveWalletAddress();
  const status = liveConfigStatus();
  const result = { status, wallet, positions: [], openOrders: [], balanceAllowance: null, errors: [] };
  if (wallet) {
    try {
      const params = new URLSearchParams({ user: wallet, limit: '500', sizeThreshold: '0.0001', sortBy: 'CURRENT', sortDirection: 'DESC' });
      result.positions = await fetchJson(`${POLYMARKET_DATA}/positions?${params}`);
    } catch (error) {
      result.errors.push(`positions: ${error.message}`);
    }
  }
  if (status.ready) {
    try { result.openOrders = await getLiveClient().getOpenOrders({}); } catch (error) { result.errors.push(`open orders: ${error.message}`); }
    try { result.balanceAllowance = await getLiveClient().getBalanceAllowance({ asset_type: 'COLLATERAL' }); } catch (error) { result.errors.push(`balance: ${error.message}`); }
  }
  return result;
}

function positionToLiveTrade(pos) {
  const currentValue = toNum(pos.currentValue);
  const size = Math.abs(toNum(pos.size || pos.initialValue || 0));
  const avgPrice = clamp(toNum(pos.avgPrice || pos.curPrice || (currentValue && size ? currentValue / size : 0.5), 0.5), 0.001, 0.999);
  const curPrice = clamp(toNum(pos.curPrice || avgPrice, avgPrice), 0.001, 0.999);
  const stake = toNum(pos.initialValue || (size * avgPrice) || currentValue, currentValue);
  return {
    id: `live-sync-${pos.asset || pos.conditionId || randomUUID()}`,
    mode: 'real',
    openedBy: 'live-sync',
    openedAt: new Date().toISOString(),
    platform: 'Polymarket',
    marketId: String(pos.conditionId || pos.market || pos.asset || ''),
    conditionId: pos.conditionId || '',
    title: pos.title || pos.question || pos.conditionId || 'Polymarket position',
    side: pos.outcome || pos.side || 'YES',
    tokenId: pos.asset || '',
    url: pos.slug ? `https://polymarket.com/market/${pos.slug}` : 'https://polymarket.com',
    entryPrice: avgPrice,
    lastPrice: curPrice,
    stake,
    contracts: size || (currentValue / curPrice),
    entryFees: 0,
    entryCost: stake,
    closeRules: ['Synced live Polymarket account position'],
    closeSignal: { signal: 'HOLD', reason: 'synced live account position', price: curPrice },
    live: true,
    liveStatus: 'synced-existing-position',
    lane: isShortTermCryptoMarket({ title: pos.title, closeTime: pos.endDate }) ? 'crypto' : 'live-sync',
    copyKey: null,
    openedFromWallets: [],
    note: 'synced from Polymarket account; bot may auto-close if live auto-close is enabled',
  };
}

async function syncLivePortfolio(portfolio) {
  const snapshot = await fetchLiveAccountSnapshot();
  if (!snapshot.wallet) throw new Error('set POLY_WALLET_ADDRESS or POLY_FUNDER_ADDRESS first');
  const positions = (snapshot.positions || []).filter((p) => toNum(p.currentValue) > 0.01 && toNum(p.size) > 0);
  const positionTokens = new Set(positions.map((p) => String(p.asset || '')).filter(Boolean));
  const byToken = new Map(portfolio.openTrades.filter((t) => (t.mode || 'paper') === 'real' && t.tokenId).map((t) => [String(t.tokenId), t]));
  let added = 0;
  let updated = 0;
  for (const pos of positions) {
    const token = String(pos.asset || '');
    if (!token) continue;
    const existing = byToken.get(token);
    const synced = positionToLiveTrade(pos);
    if (existing) {
      Object.assign(existing, {
        title: synced.title,
        url: synced.url,
        lastPrice: synced.lastPrice,
        contracts: synced.contracts,
        stake: synced.stake,
        entryCost: synced.entryCost,
        liveStatus: existing.openedBy === 'live-approved' ? existing.liveStatus : synced.liveStatus,
        lastSyncedAt: new Date().toISOString(),
      });
      updated += 1;
    } else {
      portfolio.openTrades.unshift({ ...synced, lastSyncedAt: new Date().toISOString() });
      added += 1;
    }
  }
  let removed = 0;
  const closedAt = new Date().toISOString();
  portfolio.openTrades = portfolio.openTrades.filter((trade) => {
    const isRealLivePolymarket = (trade.mode || 'paper') === 'real' && trade.platform === 'Polymarket' && trade.tokenId;
    if (!isRealLivePolymarket || positionTokens.has(String(trade.tokenId))) return true;
    removed += 1;
    const exitPrice = toNum(trade.lastPrice ?? trade.entryPrice);
    portfolio.closedTrades.unshift({
      ...trade,
      closedAt,
      exitPrice,
      exitValue: null,
      exitFees: 0,
      grossPnl: null,
      realizedPnl: null,
      closeReason: 'synced closed/not found on Polymarket account',
      liveStatus: 'not-found-on-account',
      closeSignal: { signal: 'CLOSE', reason: 'not found in synced live account', price: exitPrice },
    });
    return false;
  });
  if (removed) portfolio.closedTrades = portfolio.closedTrades.slice(0, 500);
  portfolio.modes.real.cash = balanceAllowanceToDollars(snapshot.balanceAllowance, portfolio.modes.real.cash);
  portfolio.bot.lastLiveSyncAt = new Date().toISOString();
  portfolio.bot.lastLiveSync = { added, updated, removed, openPositions: positions.length, openOrders: Array.isArray(snapshot.openOrders) ? snapshot.openOrders.length : null, balanceAllowance: snapshot.balanceAllowance, errors: snapshot.errors, wallet: snapshot.wallet };
  addBotEvent(portfolio, 'live-sync', `Synced live Polymarket account: ${added} added, ${updated} updated, ${positions.length} open`, { added, updated, removed, wallet: snapshot.wallet, errors: snapshot.errors });
  return { added, updated, removed, openPositions: positions.length, snapshot: { ...snapshot, positions: positions.slice(0, 50) } };
}

async function syncLivePortfolioIfDue(portfolio, { force = false } = {}) {
  if (!liveConfigStatus().canSyncPortfolio) return null;
  const last = portfolio.bot.lastLiveSyncAt ? Date.parse(portfolio.bot.lastLiveSyncAt) : 0;
  if (!force && Number.isFinite(last) && Date.now() - last < LIVE_ACCOUNT_SYNC_MS) return null;
  try {
    return await syncLivePortfolio(portfolio);
  } catch (error) {
    addBotEvent(portfolio, 'live-sync-error', `Live account sync failed: ${error.message}`);
    return null;
  }
}

async function runLiveAutoClose(portfolio, enriched) {
  if (!LIVE_AUTO_CLOSE || !liveConfigStatus().ready) return;
  const liveByKey = new Map(enriched.map((m) => [marketKey(m), m]));
  // Auto-close is only allowed for trades the bot opened itself.
  // Manually opened/synced positions (live-sync) and user-approved opens are hands-off.
  const openLive = portfolio.openTrades.filter((t) => (t.mode || 'paper') === 'real' && t.openedBy === 'live-bot');
  for (const trade of [...openLive]) {
    const live = liveByKey.get(`${trade.platform}:${trade.marketId}:${trade.side}`);
    let signal = closeSignalFor(trade, live);
    if (trade.copyKey && !copiedWalletStillBacking(trade, live)) signal = { signal: 'CLOSE', reason: 'copied smart wallet exited', price: signal.price };
    else if (trade.copyKey && !(portfolio.bot.currentCopyKeys || []).includes(trade.copyKey)) signal = { signal: 'CLOSE', reason: 'tracked wallet exited', price: signal.price };
    trade.lastPrice = signal.price;
    trade.closeSignal = signal;
    if (signal.signal === 'CLOSE') await closeLiveTrade(portfolio, trade, live, signal.reason);
  }
}


async function runLiveBot(portfolio, top, enriched) {
  const bot = portfolio.bot;
  const liveBot = bot.liveBot || defaultBot().liveBot;
  if (!liveBot.enabled) return;
  const status = liveConfigStatus();
  if (!status.ready) {
    liveBot.lastAction = `Not ready: ${status.missing.join(', ') || 'live disabled'}`;
    return;
  }
  const profile = getLiveBotProfile(bot);
  const now = Date.now();
  if (liveBot.lastRunAt && now - Date.parse(liveBot.lastRunAt) < Math.max(1, liveBot.cooldownMinutes || 10) * 60_000) return;
  liveBot.lastRunAt = new Date().toISOString();
  const account = portfolio.modes.real;
  const openLive = portfolio.openTrades.filter((t) => (t.mode || 'paper') === 'real' && ['live-approved', 'live-sync', 'live-bot'].includes(t.openedBy));
  if (openLive.length >= LIVE_MAX_ACTIVE_TRADES) {
    liveBot.lastAction = `At global max active live trades (${LIVE_MAX_ACTIVE_TRADES}).`;
    return;
  }
  if (todayRealizedLivePnl(portfolio) <= -Math.abs(LIVE_MAX_DAILY_LOSS)) {
    liveBot.lastAction = 'Daily live loss limit reached.';
    return;
  }
  if (toNum(account.cash) < POLYMARKET_MIN_ORDER_USDC) {
    liveBot.lastAction = 'No live cash available.';
    return;
  }
  const slots = Math.max(0, LIVE_MAX_ACTIVE_TRADES - openLive.length);
  const held = new Set(openLive.map((t) => `${t.platform}:${t.marketId}:${t.side}`));
  const recentlyClosed = new Set(portfolio.closedTrades
    .filter((t) => (t.mode || 'paper') === 'real' && ['live-bot', 'live-approved', 'live-sync'].includes(t.openedBy))
    .filter((t) => Date.now() - Date.parse(t.closedAt || 0) < 30 * 60_000)
    .filter((t) => /score deteriorated|wallet flow warning|stop loss|tracked wallet exited|live auto-close/i.test(String(t.closeReason || '')))
    .map((t) => `${t.platform}:${t.marketId}:${t.side}`));
  const failedOpenKeys = liveBot.failedOpenKeys || {};
  for (const [key, until] of Object.entries(failedOpenKeys)) {
    if (Date.now() >= Date.parse(until)) delete failedOpenKeys[key];
  }
  liveBot.failedOpenKeys = failedOpenKeys;
  const openSignals = top
    .filter((m) => m.platform === 'Polymarket')
    .filter((m) => !held.has(marketKey(m)))
    .filter((m) => !recentlyClosed.has(marketKey(m)))
    .filter((m) => m.tradeSignal?.signal === 'OPEN')
    .filter((m) => m.nextBet?.eligible !== false)
    .filter((m) => m.copySignal || (m.walletIntel?.available && (m.walletIntel.seasonedCount || 0) > 0) || (toNum(m.tradeSignal?.strength ?? m.nextBet?.qualityScore ?? m.rec?.score) >= 18 && toNum(m.rec?.edge) >= 0.0275 && toNum(m.price) >= 0.02));
  const skipped = [];
  const candidates = openSignals
    .filter((m) => {
      const key = marketKey(m);
      if (failedOpenKeys[key]) { skipped.push(`${m.title}: recent no-liquidity/open failure`); return false; }
      const sportsBlock = liveSportsBlockReason(m);
      if (sportsBlock) { skipped.push(`${m.title}: ${sportsBlock}`); return false; }
      if (m.copySignal && !(m.copySignal.wallets || []).some((w) => smartWalletScore(w) >= 20 || toNum(w.allTimePnl ?? w.pnl) >= MIN_WALLET_PNL)) { skipped.push(`${m.title}: weak wallet score`); return false; }
      const strength = toNum(m.tradeSignal?.strength ?? m.nextBet?.qualityScore ?? m.rec?.score);
      const edge = toNum(m.rec?.edge);
      const strongNonWallet = !m.copySignal && !(m.walletIntel?.available && (m.walletIntel.seasonedCount || 0) > 0) && strength >= 18 && edge >= 0.0275 && toNum(m.price) >= 0.02;
      if (!strongNonWallet && strength < toNum(profile.minScore, 14)) { skipped.push(`${m.title}: score below ${profile.minScore}`); return false; }
      if (!strongNonWallet && edge < toNum(profile.minEdge, 0.015)) { skipped.push(`${m.title}: edge ${(edge * 100).toFixed(2)}% below ${(toNum(profile.minEdge, 0.015) * 100).toFixed(2)}%`); return false; }
      return true;
    })
    .sort((a, b) => liveCopyPriority(b) - liveCopyPriority(a))
    .slice(0, slots);
  if (!candidates.length) {
    liveBot.lastAction = skipped.length ? `Skipped OPEN signals: ${skipped.slice(0, 2).join('; ')}` : 'No wallet-backed OPEN signals met live rules.';
    return;
  }
  for (const market of candidates) {
    const cash = portfolio.modes.real.cash;
    const riskBudget = cash * clamp(profile.riskPct || 0.05, 0.001, 0.25);
    const minStake = minOrderUsdcForMarket(market);
    const stake = Math.min(LIVE_MAX_TRADE_USDC, Math.max(minStake, riskBudget), cash * 0.95);
    if (stake >= minStake) {
      try {
        const opened = await openLiveBotTrade(portfolio, market, stake);
        if (opened) held.add(marketKey(market));
      } catch (error) {
        liveBot.lastAction = `Open failed: ${error.message}`;
        if (/no orders found|no matching .*liquidity/i.test(error.message)) {
          liveBot.failedOpenKeys[marketKey(market)] = new Date(Date.now() + 15 * 60_000).toISOString();
        }
        addBotEvent(portfolio, 'live-bot-open-error', `Live bot open failed: ${error.message}`, { market: market.title });
      }
    }
  }
}

function runPaperBot(portfolio, top, enriched, markets) {
  const bot = portfolio.bot;
  if (!bot?.enabled) return;
  tunePaperBot(portfolio);
  const profile = getBotProfile(bot);
  const now = Date.now();
  if (bot.lastRunAt && now - Date.parse(bot.lastRunAt) < Math.max(1, bot.cooldownMinutes || 10) * 60_000) return;
  bot.lastRunAt = new Date().toISOString();
  const liveByKey = new Map(enriched.map((m) => [marketKey(m), m]));
  const paperOpen = portfolio.openTrades.filter((t) => (t.mode || 'paper') === 'paper');

  for (const trade of [...paperOpen]) {
    const live = liveByKey.get(`${trade.platform}:${trade.marketId}:${trade.side}`);
    let closeSignal = closeSignalFor(trade, live);
    if (trade.copyKey && !(bot.currentCopyKeys || []).includes(trade.copyKey)) closeSignal = { signal: 'CLOSE', reason: 'tracked wallet exited', price: closeSignal.price };
    trade.lastPrice = closeSignal.price;
    trade.closeSignal = closeSignal;
    if (closeSignal.signal === 'CLOSE') closePaperTrade(portfolio, trade, closeSignal.price, closeSignal.reason);
  }

  const openAfterClose = portfolio.openTrades.filter((t) => (t.mode || 'paper') === 'paper');
  const slots = Math.max(0, Math.floor(profile.maxActiveTrades || 3) - openAfterClose.length);
  if (!slots || portfolio.modes.paper.cash <= 0.01) return;
  const held = new Set(openAfterClose.map((t) => `${t.platform}:${t.marketId}:${t.side}`));
  const recentlyClosed = new Set(portfolio.closedTrades
    .filter((t) => (t.mode || 'paper') === 'paper' && t.openedBy === 'bot')
    .filter((t) => Date.now() - Date.parse(t.closedAt || 0) < 6 * 60 * 60_000)
    .filter((t) => /score deteriorated|wallet flow warning|stop loss|tracked wallet exited/i.test(String(t.closeReason || '')))
    .map((t) => `${t.platform}:${t.marketId}:${t.side}`));
  const seenCandidates = new Set();
  const candidates = top
    .filter((m) => {
      const key = marketKey(m);
      if (seenCandidates.has(key)) return false;
      seenCandidates.add(key);
      return true;
    })
    .filter((m) => !held.has(marketKey(m)))
    .filter((m) => !recentlyClosed.has(marketKey(m)))
    .filter((m) => m.tradeSignal?.signal === 'OPEN')
    .filter((m) => m.nextBet?.eligible !== false)
    .filter((m) => m.copySignal || toNum(m.price) >= 0.01)
    .filter((m) => m.copySignal || (m.walletIntel?.available && (m.walletIntel.seasonedCount || 0) > 0))
    .filter((m) => toNum(m.tradeSignal?.strength ?? m.nextBet?.qualityScore ?? m.rec?.score) >= toNum(profile.minScore, 14))
    .filter((m) => toNum(m.rec?.edge) >= toNum(profile.minEdge, 0.015))
    .slice(0, slots);
  for (const market of candidates) {
    const cash = portfolio.modes.paper.cash;
    const riskBudget = cash * clamp(profile.riskPct || 0.02, 0.001, 0.25);
    const minStake = minOrderUsdcForMarket(market);
    const stake = Math.min(Math.max(minStake, riskBudget), cash * 0.95);
    if (stake >= minStake) {
      const opened = openPaperTrade(portfolio, market, stake, `paper bot ${bot.activeProfile}`);
      if (opened) held.add(marketKey(market));
    }
  }
}



async function fetchLeaderboardWallets() {
  const limit = String(Math.max(TRACKED_WALLET_LIMIT * 3, 16));
  const [pnlResult, volResult] = await Promise.allSettled(['PNL', 'VOL'].map((orderBy) => {
    const params = new URLSearchParams({ timePeriod: 'ALL', orderBy, limit });
    return fetchJson(`${POLYMARKET_DATA}/v1/leaderboard?${params}`).then((rows) => ({ orderBy, rows }));
  }));
  const byWallet = new Map();
  for (const result of [pnlResult, volResult]) {
    if (result.status !== 'fulfilled') continue;
    for (const w of result.value.rows || []) {
      if (!w.proxyWallet || toNum(w.pnl) < MIN_WALLET_PNL) continue;
      const key = String(w.proxyWallet).toLowerCase();
      const existing = byWallet.get(key) || { wallet: w.proxyWallet, name: w.userName || w.proxyWallet, pnl: 0, volume: 0, rank: w.rank, sources: [] };
      existing.pnl = Math.max(existing.pnl, toNum(w.pnl));
      existing.volume = Math.max(existing.volume, toNum(w.vol));
      existing.rank = existing.rank || w.rank;
      existing.sources.push(result.value.orderBy);
      byWallet.set(key, existing);
    }
  }
  const wallets = [...byWallet.values()]
    .sort((a, b) => Math.max(b.pnl / 100000, b.volume / 1000000) - Math.max(a.pnl / 100000, a.volume / 1000000));
  const records = await Promise.allSettled(wallets.map((w) => fetchWalletTrackRecord(w.wallet)));
  return wallets
    .map((w, i) => ({ ...w, trackRecord: records[i].status === 'fulfilled' ? records[i].value : null }))
    .filter((w) => w.trackRecord?.seasoned)
    .sort((a, b) => (toNum(b.trackRecord?.activePositions) - toNum(a.trackRecord?.activePositions)) || (toNum(b.trackRecord?.score) - toNum(a.trackRecord?.score)) || (b.volume - a.volume))
    .slice(0, TRACKED_WALLET_LIMIT);
}

async function fetchTrackedWalletFeed({ cryptoOnly = false } = {}) {
  try {
    const wallets = await fetchLeaderboardWallets();
    const positionResults = await Promise.allSettled(wallets.map((w) => {
      const params = new URLSearchParams({ user: w.wallet, limit: String(TRACKED_POSITION_LIMIT), sizeThreshold: '1', sortBy: 'CURRENT', sortDirection: 'DESC' });
      return fetchJson(`${POLYMARKET_DATA}/positions?${params}`).then((positions) => ({ wallet: w, positions }));
    }));
    const byKey = new Map();
    for (const result of positionResults) {
      if (result.status !== 'fulfilled') continue;
      const { wallet, positions } = result.value;
      for (const pos of positions || []) {
        const conditionId = pos.conditionId;
        const side = pos.outcome || 'YES';
        if (!conditionId || toNum(pos.currentValue) <= 1) continue;
        if (cryptoOnly && !isShortTermCryptoMarket({ title: pos.title, closeTime: pos.endDate })) continue;
        const key = `${conditionId}:${side}`;
        const item = byKey.get(key) || {
          key: `${cryptoOnly ? 'crypto' : 'copy'}:${key}`,
          rawKey: key,
          lane: cryptoOnly ? 'crypto' : 'copy',
          platform: 'Polymarket',
          conditionId,
          marketId: conditionId,
          tokenId: pos.asset || '',
          side,
          title: pos.title || conditionId,
          url: pos.slug ? `https://polymarket.com/market/${pos.slug}` : 'https://polymarket.com',
          price: toNum(pos.curPrice || pos.avgPrice || 0.5, 0.5),
          closeTime: pos.endDate,
          createdAt: new Date().toISOString(),
          wallets: [],
          currentValue: 0,
          totalPnl: 0,
          weightedPnl: 0,
          weightedSmartScore: 0,
        };
        item.wallets.push({
          wallet: wallet.wallet,
          name: wallet.name,
          rank: wallet.rank,
          sources: wallet.sources || [],
          trackRecord: wallet.trackRecord || null,
          allTimePnl: wallet.pnl,
          allTimeVolume: wallet.volume,
          size: toNum(pos.size),
          currentValue: toNum(pos.currentValue),
          avgPrice: toNum(pos.avgPrice),
          curPrice: toNum(pos.curPrice),
          cashPnl: toNum(pos.cashPnl),
          percentPnl: toNum(pos.percentPnl),
        });
        item.currentValue += toNum(pos.currentValue);
        item.totalPnl += toNum(pos.cashPnl) + toNum(pos.realizedPnl);
        item.weightedPnl += wallet.pnl * Math.min(1, toNum(pos.currentValue) / 1000);
        item.weightedSmartScore += toNum(wallet.trackRecord?.score) * Math.min(1, toNum(pos.currentValue) / 1000);
        byKey.set(key, item);
      }
    }
    const feed = [...byKey.values()]
      .map((x) => ({
        ...x,
        wallets: x.wallets.sort((a, b) => toNum(b.trackRecord?.score) - toNum(a.trackRecord?.score)).slice(0, 5),
        signal: x.wallets.length >= 1 && x.currentValue >= 5 ? 'OPEN' : 'WATCH',
        strength: Math.tanh(x.currentValue / 1000) * 20 + Math.tanh(x.weightedPnl / 10000) * 22 + Math.tanh(x.weightedSmartScore / 50) * 18 + Math.min(20, x.wallets.length * 5),
      }))
      .sort((a, b) => b.strength - a.strength)
      .slice(0, 20);
    return { refreshedAt: new Date().toISOString(), wallets, feed, openKeys: feed.filter((x) => x.signal === 'OPEN').map((x) => x.key), lane: cryptoOnly ? 'crypto' : 'copy' };
  } catch (error) {
    return { refreshedAt: new Date().toISOString(), wallets: [], feed: [], openKeys: [], lane: cryptoOnly ? 'crypto' : 'copy', error: error.message };
  }
}

async function fetchWatchedWalletRecentTrades() {
  const normalizedWallets = [...new Set(WATCHED_WALLETS.map((w) => String(w).toLowerCase()))];
  const [tradeResults, positionResults] = await Promise.all([
    Promise.allSettled(normalizedWallets.map((wallet) => {
      const params = new URLSearchParams({ user: wallet, limit: String(WATCHED_TRADE_HISTORY_LIMIT), takerOnly: 'false' });
      return fetchJson(`${POLYMARKET_DATA}/trades?${params}`).then((trades) => ({ wallet, trades: trades || [] }));
    })),
    Promise.allSettled(normalizedWallets.map((wallet) => {
      const params = new URLSearchParams({ user: wallet, limit: '250', sizeThreshold: '0', sortBy: 'CURRENT', sortDirection: 'DESC' });
      return fetchJson(`${POLYMARKET_DATA}/positions?${params}`).then((positions) => ({ wallet, positions: positions || [] }));
    })),
  ]);

  const walletNames = new Map(normalizedWallets.map((wallet) => [wallet, `${wallet.slice(0, 6)}…${wallet.slice(-4)}`]));
  const tradeHistoryByWallet = new Map();
  for (const result of tradeResults) {
    if (result.status !== 'fulfilled') continue;
    const { wallet, trades: rows } = result.value;
    tradeHistoryByWallet.set(wallet, rows || []);
    for (const row of rows || []) {
      const proxyWallet = String(row.proxyWallet || wallet).toLowerCase();
      const walletName = row.name || row.pseudonym || walletNames.get(proxyWallet) || `${proxyWallet.slice(0, 6)}…${proxyWallet.slice(-4)}`;
      walletNames.set(proxyWallet, walletName);
    }
  }

  const openPositions = new Map();
  for (const result of positionResults) {
    if (result.status !== 'fulfilled') continue;
    const { wallet, positions } = result.value;
    for (const pos of positions || []) {
      const proxyWallet = String(pos.proxyWallet || wallet).toLowerCase();
      const conditionId = String(pos.conditionId || '').toLowerCase();
      const outcome = String(pos.outcome || 'YES').toLowerCase();
      const asset = String(pos.asset || '');
      if (!conditionId || toNum(pos.currentValue) <= 0) continue;
      const history = tradeHistoryByWallet.get(proxyWallet) || [];
      const buys = history
        .filter((t) => String(t.side || '').toUpperCase() === 'BUY')
        .filter((t) => String(t.conditionId || '').toLowerCase() === conditionId)
        .filter((t) => String(t.asset || '') === asset || String(t.outcome || 'YES').toLowerCase() === outcome)
        .map((t) => toNum(t.timestamp) * 1000)
        .filter((t) => Number.isFinite(t) && t > 0)
        .sort((a, b) => a - b);
      const openedAt = buys.length ? new Date(buys[0]).toISOString() : null;
      const value = {
        wallet: proxyWallet,
        conditionId,
        asset,
        outcome: pos.outcome || 'YES',
        currentValue: toNum(pos.currentValue),
        initialValue: toNum(pos.initialValue),
        size: toNum(pos.size),
        avgPrice: toNum(pos.avgPrice),
        curPrice: toNum(pos.curPrice),
        cashPnl: toNum(pos.cashPnl),
        percentPnl: toNum(pos.percentPnl),
        openedAt,
        openMinutes: openedAt ? Math.max(0, Math.round((Date.now() - Date.parse(openedAt)) / 60000)) : null,
      };
      openPositions.set(`${proxyWallet}:${conditionId}:${outcome}`, value);
      if (asset) openPositions.set(`${proxyWallet}:${asset}`, value);
    }
  }

  const trackedWalletHoldSignals = {};
  const uniqueOpenPositions = [...new Map([...openPositions.values()].map((pos) => [`${pos.wallet}:${pos.conditionId}:${String(pos.outcome || 'YES').toLowerCase()}`, pos])).values()];
  for (const pos of uniqueOpenPositions) {
    const groupKey = `${pos.conditionId}:${String(pos.outcome || 'YES').toLowerCase()}`;
    const wallet = {
      wallet: pos.wallet,
      name: walletNames.get(pos.wallet) || `${pos.wallet.slice(0, 6)}…${pos.wallet.slice(-4)}`,
      shortWallet: `${pos.wallet.slice(0, 6)}…${pos.wallet.slice(-4)}`,
      currentValue: pos.currentValue,
      initialValue: pos.initialValue,
      avgPrice: pos.avgPrice,
      curPrice: pos.curPrice,
      cashPnl: pos.cashPnl,
      percentPnl: pos.percentPnl,
      openMinutes: pos.openMinutes,
    };
    const existing = trackedWalletHoldSignals[groupKey] || {
      key: groupKey,
      conditionId: pos.conditionId,
      outcome: pos.outcome || 'YES',
      wallets: [],
      walletCount: 0,
      totalCurrentValue: 0,
      largestCurrentValue: 0,
    };
    existing.wallets.push(wallet);
    existing.walletCount = existing.wallets.length;
    existing.totalCurrentValue += toNum(pos.currentValue);
    existing.largestCurrentValue = Math.max(existing.largestCurrentValue, toNum(pos.currentValue));
    existing.wallets.sort((a, b) => toNum(b.currentValue) - toNum(a.currentValue));
    trackedWalletHoldSignals[groupKey] = existing;
  }

  const trades = [];
  for (const result of tradeResults) {
    if (result.status !== 'fulfilled') continue;
    const { wallet, trades: rows } = result.value;
    for (const row of rows || []) {
      const rowMs = toNum(row.timestamp) ? toNum(row.timestamp) * 1000 : Date.now();
      if (Date.now() - rowMs > WATCHED_MAX_TRADE_AGE_MS) continue;
      const cash = toNum(row.size) * toNum(row.price);
      if (cash < WATCHED_MIN_TRADE_USDC) continue;
      const proxyWallet = String(row.proxyWallet || wallet).toLowerCase();
      const walletName = row.name || row.pseudonym || walletNames.get(proxyWallet) || `${proxyWallet.slice(0, 6)}…${proxyWallet.slice(-4)}`;
      walletNames.set(proxyWallet, walletName);
      const timestamp = new Date(rowMs).toISOString();
      const conditionId = String(row.conditionId || '').toLowerCase();
      const outcome = row.outcome || row.sideOutcome || 'YES';
      const marketKey = conditionId || String(row.slug || row.title || row.market || row.marketId || '').toLowerCase();
      const groupKey = `${marketKey}:${String(outcome).toLowerCase()}`;
      const openPosition = openPositions.get(`${proxyWallet}:${conditionId}:${String(outcome).toLowerCase()}`) || openPositions.get(`${proxyWallet}:${row.asset || ''}`) || null;
      trades.push({
        id: row.transactionHash ? `${row.transactionHash}:${row.asset || ''}:${row.outcomeIndex ?? ''}` : `${proxyWallet}:${conditionId}:${outcome}:${timestamp}:${row.size}:${row.price}`,
        wallet: proxyWallet,
        walletName,
        shortWallet: `${proxyWallet.slice(0, 6)}…${proxyWallet.slice(-4)}`,
        side: row.side || '',
        outcome,
        title: row.title || conditionId || 'Unknown market',
        slug: row.slug || '',
        url: row.slug ? `https://polymarket.com/market/${row.slug}` : 'https://polymarket.com',
        eventSlug: row.eventSlug || '',
        conditionId,
        asset: row.asset || '',
        size: toNum(row.size),
        price: toNum(row.price),
        cash,
        timestamp,
        groupKey,
        tx: row.transactionHash || '',
        openPosition,
      });
    }
  }

  const slugStatusEntries = await Promise.allSettled([...new Set(trades.map((t) => t.slug).filter(Boolean))].map(async (slug) => {
    const market = await fetchJson(`${POLYMARKET_GAMMA}/slug/${encodeURIComponent(slug)}`);
    return [slug, { over: polymarketMarketIsOver(market), market }];
  }));
  const slugStatus = new Map(slugStatusEntries.filter((r) => r.status === 'fulfilled').map((r) => r.value));
  const unresolvedTrades = trades.filter((trade) => !slugStatus.get(trade.slug)?.over);

  const byGroup = new Map();
  for (const trade of unresolvedTrades) {
    const group = byGroup.get(trade.groupKey) || {
      key: trade.groupKey,
      conditionId: trade.conditionId,
      title: trade.title,
      outcome: trade.outcome,
      side: trade.side,
      url: trade.url,
      wallets: new Map(),
      totalCash: 0,
      totalOpenValue: 0,
      latestTimestamp: trade.timestamp,
    };
    group.wallets.set(trade.wallet, {
      wallet: trade.wallet,
      name: trade.walletName,
      shortWallet: trade.shortWallet,
      openPosition: trade.openPosition,
    });
    group.totalCash += trade.cash;
    group.totalOpenValue += toNum(trade.openPosition?.currentValue);
    if (Date.parse(trade.timestamp) > Date.parse(group.latestTimestamp)) group.latestTimestamp = trade.timestamp;
    byGroup.set(trade.groupKey, group);
  }

  const overlaps = [...byGroup.values()]
    .map((group) => ({
      ...group,
      wallets: [...group.wallets.values()],
      walletCount: group.wallets.size,
    }))
    .filter((group) => group.walletCount > 1)
    .sort((a, b) => b.walletCount - a.walletCount || Date.parse(b.latestTimestamp) - Date.parse(a.latestTimestamp));

  const walletCloseSignals = {};
  for (const trade of unresolvedTrades) {
    if (String(trade.side || '').toUpperCase() !== 'SELL') continue;
    const existing = walletCloseSignals[trade.groupKey];
    const wallet = { wallet: trade.wallet, name: trade.walletName, shortWallet: trade.shortWallet };
    if (!existing) {
      walletCloseSignals[trade.groupKey] = {
        key: trade.groupKey,
        title: trade.title,
        outcome: trade.outcome,
        url: trade.url,
        latestTimestamp: trade.timestamp,
        totalSellCash: trade.cash,
        largestSellCash: trade.cash,
        wallets: [wallet],
      };
      continue;
    }
    existing.totalSellCash += trade.cash;
    if (trade.cash > existing.largestSellCash) existing.largestSellCash = trade.cash;
    if (Date.parse(trade.timestamp) > Date.parse(existing.latestTimestamp)) existing.latestTimestamp = trade.timestamp;
    if (!existing.wallets.some((w) => w.wallet === trade.wallet)) existing.wallets.push(wallet);
  }

  const overlapByKey = new Map(overlaps.map((group) => [group.key, group]));
  const distinctTrades = new Map();
  for (const trade of unresolvedTrades) {
    const existing = distinctTrades.get(trade.groupKey);
    if (!existing || trade.cash > existing.cash || (trade.cash === existing.cash && Date.parse(trade.timestamp) > Date.parse(existing.timestamp))) {
      distinctTrades.set(trade.groupKey, trade);
    }
  }
  const decoratedTrades = [...distinctTrades.values()]
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    .map((trade) => {
      const overlap = overlapByKey.get(trade.groupKey);
      return overlap ? { ...trade, overlapCount: overlap.walletCount, overlapWallets: overlap.wallets } : { ...trade, overlapCount: 1, overlapWallets: [] };
    });

  return {
    refreshedAt: new Date().toISOString(),
    wallets: normalizedWallets.map((wallet) => ({ wallet, name: walletNames.get(wallet) || `${wallet.slice(0, 6)}…${wallet.slice(-4)}` })),
    trades: decoratedTrades.slice(0, normalizedWallets.length * WATCHED_RECENT_TRADE_LIMIT),
    overlaps,
    limitPerWallet: WATCHED_RECENT_TRADE_LIMIT,
    historyLimitPerWallet: WATCHED_TRADE_HISTORY_LIMIT,
    maxAgeMinutes: Math.round(WATCHED_MAX_TRADE_AGE_MS / 60000),
    minTradeUsdc: WATCHED_MIN_TRADE_USDC,
    removedOverResolved: trades.length - unresolvedTrades.length,
    walletCloseSignals,
    trackedWalletHoldSignals,
  };
}

function walletFeedToMarkets(walletFeed) {
  return (walletFeed.feed || []).map((x) => ({
    id: `${x.lane || 'copy'}-${x.rawKey || x.key}`,
    platform: 'Polymarket',
    marketId: x.marketId,
    conditionId: x.conditionId,
    title: x.title,
    side: x.side,
    tokenId: x.tokenId || '',
    price: clamp(x.price, 0.001, 0.999),
    previousPrice: clamp(x.price, 0.001, 0.999),
    liquidity: x.currentValue,
    volume24h: x.currentValue,
    volume: x.currentValue,
    openInterest: x.currentValue,
    closeTime: x.closeTime,
    createdAt: x.createdAt,
    url: x.url,
    lane: x.lane || 'copy',
    copySignal: x,
    walletIntel: {
      available: true,
      score: x.strength,
      seasonedCount: x.wallets.length,
      valueBias: 1,
      closeSignal: x.signal === 'OPEN' ? 'supportive: tracked profitable wallets hold this side' : 'neutral',
      wallets: x.wallets.map((w) => ({ wallet: w.wallet, name: w.name, totalPnl: w.cashPnl, currentValue: w.currentValue, avgPrice: w.avgPrice, outcome: x.side, trackRecord: w.trackRecord || { pnl: w.allTimePnl, tradeCount: null, ageDays: null, estimatedWinRate: null } })),
    },
  }));
}

function nextBetQuality(market) {
  const hToClose = hoursUntil(market.closeTime);
  const age = hoursSince(market.createdAt);
  const wallet = market.walletIntel;
  const score = toNum(market.rec?.score);
  const edge = toNum(market.rec?.edge);
  const walletScore = wallet?.available ? toNum(wallet.score) : 0;
  const seasoned = wallet?.available ? toNum(wallet.seasonedCount) : 0;
  const walletSupport = wallet?.available && seasoned > 0 && walletScore > 0;
  const nearExpiry = hToClose < 6;
  const stale = age > 24 * 30;
  const veryStale = age > 24 * 90;
  const exceptional = score >= 42 || (walletSupport && walletScore >= 18 && edge >= 0.02) || edge >= 0.055;
  const eligible = hToClose > 0 && (!nearExpiry || exceptional) && (!veryStale || exceptional) && (!stale || walletSupport || exceptional);
  const freshnessBoost = age < 24 ? 8 : age < 72 ? 5 : age < 24 * 7 ? 2 : stale ? -8 : 0;
  const expiryPenalty = nearExpiry && !exceptional ? -30 : hToClose < 24 ? -7 : hToClose > 24 * 180 ? -5 : 0;
  const copyBoost = walletSupport ? Math.min(35, 8 + seasoned * 3 + walletScore * 0.75) : -4;
  const qualityScore = score + freshnessBoost + expiryPenalty + copyBoost;
  return {
    eligible,
    qualityScore,
    ageHours: age,
    hoursToClose: hToClose,
    nearExpiry,
    stale,
    exceptional,
    walletSupport,
    copyBoost,
  };
}


function openSignalFor(market) {
  const q = market.nextBet || nextBetQuality(market);
  const sportsBlock = liveSportsBlockReason(market);
  if (sportsBlock) return { signal: 'SKIP', strength: toNum(q.qualityScore ?? market.rec?.score), reason: sportsBlock };
  const edge = toNum(market.rec?.edge);
  const score = toNum(q.qualityScore ?? market.rec?.score);
  if (market.copySignal?.signal === 'OPEN' && toNum(market.copySignal.strength) >= 12) return { signal: 'OPEN', strength: toNum(market.copySignal.strength), reason: market.lane === 'crypto' ? 'tracked profitable crypto wallet position' : 'tracked profitable wallet position' };
  const wallet = market.walletIntel;
  const walletOk = wallet?.available ? (wallet.seasonedCount || 0) > 0 && !String(wallet.closeSignal || '').toLowerCase().includes('warning') : true;
  if (!q.eligible || !walletOk) return { signal: 'SKIP', strength: score, reason: !q.eligible ? 'ineligible timing/staleness' : 'wallet flow warning' };
  if (!q.walletSupport && score >= 18 && edge >= 0.0275 && toNum(market.price) >= 0.02) return { signal: 'OPEN', strength: score, reason: 'strong score + edge without wallet backing' };
  if (score >= 22 && edge >= 0.015) return { signal: 'OPEN', strength: score, reason: 'score + edge + wallet filters passed' };
  if (q.exceptional && edge > 0) return { signal: 'OPEN', strength: score, reason: 'exceptional edge/wallet setup' };
  return { signal: 'WATCH', strength: score, reason: 'not enough edge/score' };
}

function closeSignalFor(trade, live) {
  const price = toNum(live?.price ?? trade.lastPrice ?? trade.entryPrice);
  const pct = trade.entryPrice ? (price - trade.entryPrice) / trade.entryPrice : 0;
  const walletWarning = String(live?.walletIntel?.closeSignal || '').toLowerCase().includes('warning');
  const scoreDrop = live?.rec ? toNum(live.rec.score) < toNum(trade.entryScore) - 12 : false;
  const closed = Boolean(live?.closed) || live?.acceptingOrders === false || Boolean(live?.raw?.closed);
  const expired = live ? (closed || hoursUntil(live.closeTime) < 0) : false;
  if (closed) return { signal: 'CLOSE', reason: 'market resolved/closed', price };
  if (pct >= 0.25) return { signal: 'CLOSE', reason: `take profit ${(pct * 100).toFixed(1)}%`, price };
  if (pct <= -0.15) return { signal: 'CLOSE', reason: `stop loss ${(pct * 100).toFixed(1)}%`, price };
  if (walletWarning) return { signal: 'CLOSE', reason: 'wallet flow warning', price };
  if (scoreDrop) return { signal: 'CLOSE', reason: 'score deteriorated', price };
  if (expired) return { signal: 'CLOSE', reason: 'market closed/expired', price };
  return { signal: 'HOLD', reason: `pnl ${(pct * 100).toFixed(1)}%`, price };
}

function rankNextBets(markets) {
  return markets
    .map((m) => ({ ...m, nextBet: nextBetQuality(m) }))
    .map((m) => ({ ...m, tradeSignal: openSignalFor(m) }))
    .filter((m) => m.rec.action !== 'avoid')
    .filter((m) => m.nextBet.eligible)
    .sort((a, b) => {
      const signalRank = { OPEN: 2, WATCH: 1, SKIP: 0 };
      return (signalRank[b.tradeSignal.signal] - signalRank[a.tradeSignal.signal]) || b.nextBet.qualityScore - a.nextBet.qualityScore;
    })
    .slice(0, 10);
}

function snapshotPortfolioMarkets() {
  if (!cachedSnapshot) return [];
  const byKey = new Map();
  for (const m of [...(cachedSnapshot.top || []), ...(cachedSnapshot.active || []), ...(cachedSnapshot.movers || [])]) {
    byKey.set(marketKey(m), m);
  }
  return [...byKey.values()];
}

async function buildSnapshot(query = {}) {
  const portfolio = await loadPortfolio();
  await syncLivePortfolioIfDue(portfolio, { force: query.forceLiveSync === '1' || query.force === '1' });
  const portfolioForSizing = enrichPortfolio(portfolio, []);
  const bankroll = clamp(toNum(query.bankroll, portfolioForSizing.summary.equity || 100), 10, 100_000_000);
  const riskPct = clamp(toNum(query.riskPct, 0.02), 0.001, 0.25);
  const [poly, kalshi, cryptoPoly, openTradeMarkets] = await Promise.allSettled([fetchPolymarket(), fetchKalshi(), fetchCryptoPolymarket(), fetchPolymarketOpenTradeMarkets(portfolio.openTrades || [])]);
  const sources = {
    polymarket: poly.status === 'fulfilled' ? { ok: true, count: poly.value.length } : { ok: false, error: poly.reason.message },
    kalshi: kalshi.status === 'fulfilled' ? { ok: true, count: kalshi.value.length } : { ok: false, error: kalshi.reason.message },
    crypto: cryptoPoly.status === 'fulfilled' ? { ok: true, count: cryptoPoly.value.length } : { ok: false, error: cryptoPoly.reason.message },
    openTrades: openTradeMarkets.status === 'fulfilled' ? { ok: true, count: openTradeMarkets.value.length } : { ok: false, error: openTradeMarkets.reason.message },
  };
  const [walletFeed, cryptoFeed, watchedWalletTrades] = await Promise.all([
    fetchTrackedWalletFeed(),
    fetchTrackedWalletFeed({ cryptoOnly: true }),
    fetchWatchedWalletRecentTrades(),
  ]);
  const markets = [
    ...(openTradeMarkets.status === 'fulfilled' ? openTradeMarkets.value : []),
    ...(walletFeedToMarkets(cryptoFeed)),
    ...(cryptoPoly.status === 'fulfilled' ? cryptoPoly.value : []),
    ...(walletFeedToMarkets(walletFeed)),
    ...(poly.status === 'fulfilled' ? poly.value : []),
    ...(kalshi.status === 'fulfilled' ? kalshi.value : []),
  ];
  const livePortfolio = enrichPortfolio(portfolio, markets, watchedWalletTrades);
  const otherOpenTrades = portfolio.openTrades.filter((t) => (t.mode || 'paper') !== portfolio.currentMode);
  portfolio.openTrades = [...livePortfolio.openTrades, ...otherOpenTrades];
  const baseEnriched = markets.map((m) => ({ ...m, rec: recommendationFor(m, bankroll, riskPct) }));
  const enriched = await attachWalletSignals(baseEnriched.sort((a, b) => b.rec.score - a.rec.score));
  const top = rankNextBets(enriched);
  portfolio.bot.currentCopyKeys = [...walletFeed.openKeys, ...cryptoFeed.openKeys];
  await syncLivePortfolioIfDue(portfolio);
  runPaperBot(portfolio, top, enriched, markets);
  await runLiveBot(portfolio, top, enriched);
  await runLiveAutoClose(portfolio, enriched);
  const finalPortfolio = enrichPortfolio(portfolio, markets, watchedWalletTrades);
  recordEquityPoint(portfolio, finalPortfolio.summary);
  await savePortfolio(portfolio);
  const movers = enriched.sort((a, b) => Math.abs((b.price - b.previousPrice)) - Math.abs((a.price - a.previousPrice))).slice(0, 10);
  const active = enriched.sort((a, b) => (b.volume24h + b.liquidity) - (a.volume24h + a.liquidity)).slice(0, 20);
  return {
    generatedAt: new Date().toISOString(),
    refreshMs: CACHE_TTL_MS,
    assumptions: [
      'Paper and real-money tracking each start at $100 and are stored in data/portfolio.json, so they survive program restarts.',
      'This is an analytics dashboard, not guaranteed profit or financial advice.',
      'Scoring uses market-implied price plus liquidity, volume, momentum, time-to-close, fee, spread, and bankroll constraints.',
      'Live mode, when enabled by local .env credentials, requires manual approval to open real trades and can auto-close tracked live trades using bot close signals.',
    ],
    inputs: { bankroll, riskPct },
    sources,
    counts: { markets: enriched.length, recommendations: top.length },
    portfolio: enrichPortfolio(portfolio, markets, watchedWalletTrades),
    walletFeed,
    cryptoFeed,
    watchedWalletTrades,
    liveStatus: liveConfigStatus(),
    top,
    movers,
    active,
  };
}

async function handlePortfolio(req, res, url) {
  if (url.pathname === '/api/live/status') return json(res, 200, liveConfigStatus());
  if (url.pathname === '/api/live/settings' && req.method === 'GET') return json(res, 200, { settings: liveSettingsFromEnv(await readLocalEnv()), status: liveConfigStatus(), envPath: ENV_PATH });
  if (url.pathname === '/api/live/settings' && req.method === 'POST') {
    try {
      const saved = await saveLiveSettings(await readBody(req));
      return json(res, 200, saved);
    } catch (error) {
      return json(res, 400, { error: error.message });
    }
  }
  if (url.pathname === '/api/live/account' && req.method === 'GET') {
    try { return json(res, 200, await fetchLiveAccountSnapshot()); }
    catch (error) { return json(res, 400, { error: error.message }); }
  }
  const portfolio = await loadPortfolio();
  if (req.method === 'GET') {
    const force = url.searchParams.get('force') === '1';
    const synced = await syncLivePortfolioIfDue(portfolio, { force });
    if (synced) await savePortfolio(portfolio);
    return json(res, 200, enrichPortfolio(portfolio, snapshotPortfolioMarkets()));
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });

  const body = await readBody(req);

  if (url.pathname === '/api/live/sync') {
    try {
      const synced = await syncLivePortfolio(portfolio);
      await savePortfolio(portfolio);
      cachedSnapshot = null;
      return json(res, 200, { ...synced, portfolio: enrichPortfolio(portfolio, snapshotPortfolioMarkets()) });
    } catch (error) {
      return json(res, 400, { error: error.message });
    }
  }

  if (url.pathname === '/api/live/open') {
    try {
      const market = body.market || {};
      const stake = toNum(body.stake, LIVE_MAX_TRADE_USDC);
      const trade = await approveLiveOpen(portfolio, market, stake);
      await savePortfolio(portfolio);
      cachedSnapshot = null;
      return json(res, 200, enrichPortfolio(portfolio, []));
    } catch (error) {
      return json(res, 400, { error: error.message });
    }
  }

  if (url.pathname === '/api/portfolio/reset') {
    const reset = defaultPortfolio();
    reset.currentMode = portfolio.currentMode || 'paper';
    await savePortfolio(reset);
    cachedSnapshot = null;
    return json(res, 200, enrichPortfolio(reset, []));
  }

  if (url.pathname === '/api/live/bot') {
    const liveBot = portfolio.bot.liveBot || defaultBot().liveBot;
    if (body.action === 'start') liveBot.enabled = true;
    if (body.action === 'stop') liveBot.enabled = false;
    if (body.activeProfile && liveBot.profiles[body.activeProfile]) liveBot.activeProfile = body.activeProfile;
    if (body.cooldownMinutes !== undefined) liveBot.cooldownMinutes = clamp(Math.round(toNum(body.cooldownMinutes)), 1, 1440);
    if (body.profile) {
      // Live bot settings are global: apply risk/score/edge to every old profile so profile selection cannot create conflicting settings.
      for (const profile of Object.values(liveBot.profiles || {})) {
        if (body.profile.riskPct !== undefined) profile.riskPct = clamp(toNum(body.profile.riskPct), 0.001, 0.25);
        profile.maxActiveTrades = LIVE_MAX_ACTIVE_TRADES;
        if (body.profile.minScore !== undefined) profile.minScore = toNum(body.profile.minScore, profile.minScore);
        if (body.profile.minEdge !== undefined) profile.minEdge = clamp(toNum(body.profile.minEdge), 0, 0.25);
      }
      liveBot.activeProfile = 'balanced';
    }
    liveBot.lastAction = liveBot.enabled ? 'Live bot is running.' : 'Live bot is stopped.';
    addBotEvent(portfolio, liveBot.enabled ? 'live-bot-start' : 'live-bot-stop', liveBot.lastAction);
    await savePortfolio(portfolio);
    cachedSnapshot = null;
    return json(res, 200, enrichPortfolio(portfolio, []));
  }

  if (url.pathname === '/api/portfolio/bot') {
    const bot = portfolio.bot;
    if (body.action === 'start') bot.enabled = true;
    if (body.action === 'stop') bot.enabled = false;
    if (typeof body.autoTune === 'boolean') bot.autoTune = body.autoTune;
    if (body.activeProfile && bot.profiles[body.activeProfile]) bot.activeProfile = body.activeProfile;
    if (body.profile && bot.profiles[bot.activeProfile]) {
      const profile = bot.profiles[bot.activeProfile];
      if (body.profile.riskPct !== undefined) profile.riskPct = clamp(toNum(body.profile.riskPct), 0.001, 0.25);
      if (body.profile.maxActiveTrades !== undefined) profile.maxActiveTrades = clamp(Math.round(toNum(body.profile.maxActiveTrades)), 1, 20);
      if (body.profile.minScore !== undefined) profile.minScore = toNum(body.profile.minScore, profile.minScore);
      if (body.profile.minEdge !== undefined) profile.minEdge = clamp(toNum(body.profile.minEdge), 0, 0.25);
    }
    if (body.takeProfitPct !== undefined) bot.takeProfitPct = clamp(toNum(body.takeProfitPct), 0.01, 5);
    if (body.stopLossPct !== undefined) bot.stopLossPct = clamp(toNum(body.stopLossPct), 0.01, 0.95);
    if (body.cooldownMinutes !== undefined) bot.cooldownMinutes = clamp(Math.round(toNum(body.cooldownMinutes)), 1, 1440);
    addBotEvent(portfolio, bot.enabled ? 'start' : 'stop', bot.enabled ? 'Paper bot is running.' : 'Paper bot is stopped.');
    await savePortfolio(portfolio);
    cachedSnapshot = null;
    return json(res, 200, enrichPortfolio(portfolio, []));
  }

  if (url.pathname === '/api/portfolio/mode') {
    const mode = body.mode === 'real' ? 'real' : 'paper';
    portfolio.currentMode = mode;
    await savePortfolio(portfolio);
    cachedSnapshot = null;
    return json(res, 200, enrichPortfolio(portfolio, []));
  }

  if (url.pathname === '/api/portfolio/open') {
    const market = body.market || {};
    const mode = portfolio.currentMode || 'paper';
    const account = portfolio.modes[mode];
    const price = clamp(toNum(body.price ?? market.price), 0.001, 0.999);
    if (!market.platform || !market.marketId || !market.title) return json(res, 400, { error: 'missing market' });
    let stake;
    try {
      stake = clampOpenStake(market, body.stake, account.cash);
    } catch (error) {
      return json(res, 400, { error: error.message });
    }
    if (stake > account.cash) return json(res, 400, { error: 'not enough cash' });
    const contracts = stake / price;
    const entryFees = calcFeeAdjusted({ platform: market.platform, price, contracts });
    const totalCost = stake + entryFees;
    if (totalCost > account.cash) return json(res, 400, { error: 'not enough cash after fees' });
    const trade = {
      id: randomUUID(),
      mode,
      openedAt: new Date().toISOString(),
      platform: market.platform,
      marketId: String(market.marketId),
      title: market.title,
      side: market.side || 'YES',
      tokenId: market.tokenId || '',
      url: market.url,
      entryPrice: price,
      lastPrice: price,
      stake,
      contracts,
      entryFees,
      entryCost: totalCost,
      closeRules: market.rec?.closeIf || [],
      closeSignal: { signal: 'HOLD', reason: 'new trade', price },
      note: body.note || '',
    };
    account.cash -= totalCost;
    portfolio.openTrades.unshift(trade);
    await savePortfolio(portfolio);
    cachedSnapshot = null;
    return json(res, 200, enrichPortfolio(portfolio, []));
  }

  if (url.pathname === '/api/portfolio/close') {
    const mode = portfolio.currentMode || 'paper';
    const account = portfolio.modes[mode];
    const tradeId = body.tradeId;
    const index = portfolio.openTrades.findIndex((t) => t.id === tradeId && (t.mode || 'paper') === mode);
    if (index === -1) return json(res, 404, { error: 'trade not found' });
    const [trade] = portfolio.openTrades.splice(index, 1);
    const exitPrice = clamp(toNum(body.exitPrice ?? trade.lastPrice ?? trade.entryPrice), 0.001, 0.999);
    const exitFees = calcFeeAdjusted({ platform: trade.platform, price: exitPrice, contracts: trade.contracts });
    const exitValue = trade.contracts * exitPrice;
    const realizedPnl = exitValue - trade.entryCost - exitFees;
    account.cash += exitValue - exitFees;
    const closedAt = new Date().toISOString();
    const openedMs = Date.parse(trade.openedAt);
    const holdingMinutes = Number.isFinite(openedMs) ? Math.max(0, Math.round((Date.parse(closedAt) - openedMs) / 60000)) : null;
    portfolio.closedTrades.unshift({
      ...trade,
      closedAt,
      holdingMinutes,
      exitPrice,
      exitValue,
      exitFees,
      grossPnl: exitValue - trade.stake,
      realizedPnl,
      closeReason: body.reason || 'manual close',
    });
    await savePortfolio(portfolio);
    cachedSnapshot = null;
    return json(res, 200, enrichPortfolio(portfolio, []));
  }

  return json(res, 404, { error: 'not found' });
}

async function handleApi(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname.startsWith('/api/portfolio') || url.pathname.startsWith('/api/live')) return handlePortfolio(req, res, url);
  if (url.pathname === '/api/wallets') {
    const marketId = url.searchParams.get('marketId');
    const allMarkets = [...(cachedSnapshot?.top || []), ...(cachedSnapshot?.active || []), ...(cachedSnapshot?.movers || [])];
    const market = allMarkets.find((m) => m.id === marketId || m.conditionId === marketId);
    if (!market) return json(res, 404, { error: 'market not found in latest snapshot; refresh first' });
    return json(res, 200, await fetchPolymarketWalletIntel(market));
  }
  if (url.pathname !== '/api/snapshot') return json(res, 404, { error: 'not found' });
  const force = url.searchParams.get('force') === '1';
  const now = Date.now();
  if (!force && cachedSnapshot && now - cachedAt < CACHE_TTL_MS) return json(res, 200, cachedSnapshot);
  try {
    cachedSnapshot = await buildSnapshot(Object.fromEntries(url.searchParams));
    cachedAt = now;
    lastError = null;
    return json(res, 200, cachedSnapshot);
  } catch (error) {
    lastError = error;
    return json(res, cachedSnapshot ? 200 : 502, {
      ...(cachedSnapshot || {}),
      stale: Boolean(cachedSnapshot),
      error: error.message,
      lastErrorAt: new Date().toISOString(),
    });
  }
}

async function serveStatic(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const rel = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
  const safePath = normalize(join(PUBLIC, rel));
  if (!safePath.startsWith(PUBLIC)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    const body = await readFile(safePath);
    res.writeHead(200, { 'content-type': mime[extname(safePath)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
}


async function backgroundBotTick() {
  if (backgroundTickRunning) return;
  backgroundTickRunning = true;
  try {
    const portfolio = await loadPortfolio();
    const status = liveConfigStatus();
    const hasLiveWork = status.canSyncPortfolio || (LIVE_AUTO_CLOSE && status.ready && portfolio.openTrades?.some((t) => (t.mode || 'paper') === 'real' && t.openedBy === 'live-bot'));
    if (portfolio.bot?.enabled || portfolio.bot?.liveBot?.enabled || hasLiveWork) {
      cachedSnapshot = await buildSnapshot({});
      cachedAt = Date.now();
    }
  } catch (error) {
    lastError = error;
    console.error('Background paper bot tick failed:', error.message);
  } finally {
    backgroundTickRunning = false;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.url?.startsWith('/api/')) return await handleApi(req, res);
    return await serveStatic(req, res);
  } catch (error) {
    console.error(error);
    return json(res, 500, { error: error.message, lastError: lastError?.message });
  }
});

server.listen(PORT, () => {
  console.log(`Prediction Market Scout running at http://localhost:${PORT}`);
  console.log('Stop with Ctrl+C. Portfolio data persists in data/portfolio.json.');
  setInterval(backgroundBotTick, CACHE_TTL_MS);
});
