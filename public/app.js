const $ = (id) => document.getElementById(id);
const fmtPct = (n) => `${(n * 100).toFixed(1)}%`;
const fmtMaybePct = (n) => Number.isFinite(Number(n)) ? fmtPct(Number(n)) : '—';
const fmtMoney = (n) => `$${Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;
const fmtCents = (n) => `${(n * 100).toFixed(1)}¢`;
const POLYMARKET_MIN_ORDER_USDC = 1;
let timer;
let latestData = null;
let chartRange = localStorage.getItem('pnlChartRange') || 'all';
let chartHoverX = null;
let scoutRiskPct = Number(localStorage.getItem('scoutRiskPct') || 2);

function sourcePill(name, src) {
  return `<span class="pill">${name}: ${src.ok ? `ok · ${src.count}` : `error · ${src.error}`}</span>`;
}

function renderTopRow(m, i) {
  const r = m.rec;
  const cash = latestData?.portfolio?.summary?.cash || 0;
  const live = latestData?.portfolio?.mode === 'real';
  const liveCap = latestData?.liveStatus?.maxTradeUsdc || cash;
  const minStake = m.platform === 'Polymarket' ? POLYMARKET_MIN_ORDER_USDC : 0.01;
  const suggested = Math.max(minStake, Math.min(r.stake || minStake, cash, live ? liveCap : cash));
  const walletBacked = Boolean(m.copySignal || (m.walletIntel?.available && (m.walletIntel.seasonedCount || 0) > 0));
  const liveReady = Boolean(latestData?.liveStatus?.ready);
  const openLabel = live ? 'Approve live' : 'Open';
  const openAttr = live ? 'data-live-open' : 'data-open';
  const disabled = live && (!liveReady || !walletBacked || !m.tokenId) ? 'disabled title="Live requires .env ready, token ID, and wallet support"' : '';
  return `<div class="top-row">
    <div class="rank">${i + 1}</div>
    <div class="top-name">
      <a href="${m.url}" target="_blank" rel="noreferrer">${escapeHtml(m.title)}</a>
      <div class="meta">${m.platform} · ${m.lane === 'crypto' ? 'crypto · ' : ''}${m.side} · ${m.closeTime ? new Date(m.closeTime).toLocaleDateString() : 'unknown close'}</div>
    </div>
    <div><b class="sig sig-${(m.tradeSignal?.signal || 'WATCH').toLowerCase()}">${m.tradeSignal?.signal || 'WATCH'}</b><span>signal</span></div>
    <div><b>${fmtCents(r.implied)}</b><span>price</span></div>
    <div><b>${fmtPct(r.edge)}</b><span>edge</span></div>
    <div><b>${fmtMoney(r.expectedValue)}</b><span>EV</span></div>
    <div><b>${m.walletIntel?.available ? fmtPct(m.walletIntel.valueBias) : '—'}</b><span>wallets</span></div>
    <div><b>${m.nextBet ? m.nextBet.qualityScore.toFixed(0) : '—'}</b><span>next</span></div>
    <div class="stake-cell"><input id="stake-${m.id}" type="number" min="${minStake.toFixed(2)}" step="0.50" value="${suggested.toFixed(2)}" title="${m.platform === 'Polymarket' ? 'Polymarket minimum order is $1.00' : ''}" /></div>
    <button class="small ghost" data-wallets="${m.id}">Wallets</button>
    <button class="small" ${openAttr}="${m.id}" ${disabled}>${openLabel}</button>
  </div>`;
}


function renderWalletFeedItem(x) {
  const names = (x.wallets || []).slice(0, 3).map((w) => w.name || `${String(w.wallet).slice(0,6)}…`).join(', ');
  const best = x.wallets?.[0]?.trackRecord;
  const smartMeta = best ? ` · win ${fmtMaybePct(best.estimatedWinRate)} · vol ${fmtMoney(best.volume)}` : '';
  return `<div class="compact-item">
    <div><a href="${x.url}" target="_blank" rel="noreferrer">${escapeHtml(x.title)}</a><div class="meta">${escapeHtml(x.side)} · ${names}${smartMeta}</div></div>
    <div class="meta"><b class="sig sig-${String(x.signal).toLowerCase()}">${escapeHtml(x.signal)}</b><br>${x.strength.toFixed(0)}</div>
  </div>`;
}

function fmtTradeTime(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return 'unknown';
  const minutes = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h ago`;
  return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function renderWatchedWalletOverlap(x) {
  const wallets = (x.wallets || []).map((w) => escapeHtml(w.name || w.shortWallet)).slice(0, 5).join(', ');
  const openValue = Number(x.totalOpenValue || 0) > 0 ? ` · open ${fmtMoney(x.totalOpenValue)}` : '';
  return `<div class="compact-item overlap-hit">
    <div><a href="${x.url}" target="_blank" rel="noreferrer">${escapeHtml(x.title)}</a><div class="meta">${escapeHtml(x.outcome)} · ${wallets}</div></div>
    <div class="meta"><b>${x.walletCount} wallets</b><br>${fmtMoney(x.totalCash)} recent${openValue}</div>
  </div>`;
}

function renderWatchedWalletTrade(t) {
  const overlap = Number(t.overlapCount || 1) > 1;
  const overlapLabel = overlap ? `<span class="pill overlap-pill">${t.overlapCount} wallets in this</span>` : '';
  const pos = t.openPosition;
  const positionMeta = pos
    ? ` · holding ${fmtDuration(pos.openMinutes)} · in now ${fmtMoney(pos.currentValue)} · avg ${fmtCents(pos.avgPrice)} · PnL ${fmtMoney(pos.cashPnl)}`
    : ' · no current open position found';
  return `<div class="trade-item wallet-trade ${overlap ? 'multi-wallet' : ''}">
    <div>
      <a href="${t.url}" target="_blank" rel="noreferrer">${escapeHtml(t.title)}</a>
      <div class="meta">${escapeHtml(t.walletName || t.shortWallet)} · ${escapeHtml(t.shortWallet)} · ${fmtTradeTime(t.timestamp)}</div>
      <div class="meta"><b class="sig sig-${String(t.side).toLowerCase()}">${escapeHtml(t.side)}</b> ${escapeHtml(t.outcome)} @ ${fmtCents(t.price)} · trade ${fmtMoney(t.cash)}${positionMeta} ${overlapLabel}</div>
    </div>
    <div class="meta">${new Date(t.timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</div>
  </div>`;
}

function compactItem(m) {
  const change = (m.price - (m.previousPrice || m.price));
  return `<div class="compact-item">
    <div><a href="${m.url}" target="_blank" rel="noreferrer">${escapeHtml(m.title)}</a><div class="meta">${m.platform} · ${m.side}</div></div>
    <div class="meta">${fmtCents(m.price)}<br>${change >= 0 ? '+' : ''}${fmtPct(change)}</div>
  </div>`;
}

function renderPortfolioSummary(p) {
  const s = p?.summary || {};
  const totalClass = (s.totalPnl || 0) >= 0 ? 'pos' : 'neg';
  return [
    ['Mode', p?.mode === 'real' ? 'REAL' : 'PAPER'],
    ['Equity', fmtMoney(s.equity)],
    ['Cash', fmtMoney(s.cash)],
    ['Open value', fmtMoney(s.openValue)],
    ['Total PnL', `<b class="${totalClass}">${fmtMoney(s.totalPnl)}</b>`],
    ['Open / closed', `${s.openCount || 0} / ${s.closedCount || 0}`],
  ].map(([k, v]) => `<div class="metric big"><b>${v}</b><span>${k}</span></div>`).join('');
}


function renderBot(bot = {}) {
  const profile = bot.profiles?.[bot.activeProfile] || {};
  $('botState').textContent = bot.enabled ? `RUNNING · ${bot.activeProfile}` : `STOPPED · ${bot.activeProfile || 'balanced'}`;
  $('botState').className = bot.enabled ? 'micro pos' : 'micro neg';
  $('botProfile').value = bot.activeProfile || 'balanced';
  $('botMaxTrades').value = profile.maxActiveTrades ?? 3;
  $('botRisk').value = ((profile.riskPct ?? 0.02) * 100).toFixed(1);
  $('botMinScore').value = profile.minScore ?? 14;
  $('botMinEdge').value = ((profile.minEdge ?? 0.015) * 100).toFixed(1);
  $('botAutoTune').checked = Boolean(bot.autoTune);
  $('botCooldown').value = bot.cooldownMinutes ?? 10;
  const lastRun = bot.lastRunAt ? Date.parse(bot.lastRunAt) : null;
  const cooldownMs = Number(bot.cooldownMinutes || 10) * 60000;
  const remainingMs = lastRun ? Math.max(0, cooldownMs - (Date.now() - lastRun)) : 0;
  const remaining = bot.enabled ? Math.ceil(remainingMs / 60000) : 0;
  $('botLastAction').textContent = `${bot.lastAction || 'Idle'}${bot.enabled ? ` · next ${remaining || '<1'}m` : ''}`;
}



function renderLiveBot(bot = {}) {
  const liveBot = bot.liveBot || {};
  const profile = liveBot.profiles?.[liveBot.activeProfile] || {};
  const globalMax = latestData?.liveStatus?.maxActiveTrades ?? profile.maxActiveTrades ?? 1;
  $('liveBotState').textContent = liveBot.enabled ? 'RUNNING · global settings' : 'STOPPED · global settings';
  $('liveBotState').className = liveBot.enabled ? 'micro pos' : 'micro neg';
  $('liveBotProfile').value = 'balanced';
  $('liveBotMaxTrades').value = globalMax;
  $('liveBotRisk').value = ((profile.riskPct ?? 0.05) * 100).toFixed(1);
  $('liveBotMinScore').value = profile.minScore ?? 14;
  $('liveBotMinEdge').value = ((profile.minEdge ?? 0.015) * 100).toFixed(1);
  $('liveBotCooldown').value = liveBot.cooldownMinutes ?? 10;
  const lastRun = liveBot.lastRunAt ? Date.parse(liveBot.lastRunAt) : null;
  const cooldownMs = Number(liveBot.cooldownMinutes || 10) * 60000;
  const remainingMs = lastRun ? Math.max(0, cooldownMs - (Date.now() - lastRun)) : 0;
  const remaining = liveBot.enabled ? Math.ceil(remainingMs / 60000) : 0;
  $('liveBotLastAction').textContent = `${liveBot.lastAction || 'Idle'}${liveBot.enabled ? ` · next ${remaining || '<1'}m` : ''}`;
}

async function loadLiveSettings() {
  const res = await fetch('/api/live/settings');
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  const x = data.settings || {};
  $('liveEnabled').checked = x.POLY_LIVE_TRADING === '1';
  $('liveAutoClose').checked = x.POLY_LIVE_AUTO_CLOSE !== '0';
  $('liveSignature').value = x.POLY_SIGNATURE_TYPE || 'POLY_PROXY';
  $('liveMaxTrade').value = x.POLY_MAX_TRADE_USDC || 2;
  $('liveMaxActive').value = x.POLY_MAX_ACTIVE_TRADES || 3;
  $('liveDailyLoss').value = x.POLY_MAX_DAILY_LOSS || 10;
  $('liveSlippage').value = x.POLY_SLIPPAGE_BPS || 150;
  $('liveSyncMs').value = x.POLY_ACCOUNT_SYNC_MS || 60000;
  $('liveHost').value = x.POLY_CLOB_HOST || 'https://clob.polymarket.com';
  $('liveFunder').value = x.POLY_FUNDER_ADDRESS || '';
  $('liveWallet').value = x.POLY_WALLET_ADDRESS || '';
  const missing = data.status?.missing?.length ? `missing ${data.status.missing.join(', ')}` : 'configured';
  $('livePanelStatus').textContent = data.status?.ready ? 'ready after restart/currently ready' : `${data.status?.enabled ? missing : 'disabled'} · ${data.envPath || '.env'}`;
  $('livePrivateKey').placeholder = x.POLY_PRIVATE_KEY ? `saved ${x.POLY_PRIVATE_KEY}` : 'paste private key';
  $('liveApiKey').placeholder = x.POLY_API_KEY ? `saved ${x.POLY_API_KEY}` : 'paste API key';
  $('liveApiSecret').placeholder = x.POLY_API_SECRET ? `saved ${x.POLY_API_SECRET}` : 'paste API secret';
  $('liveApiPassphrase').placeholder = x.POLY_API_PASSPHRASE ? `saved ${x.POLY_API_PASSPHRASE}` : 'paste API passphrase';
}


async function syncLivePortfolio() {
  const ok = confirm('Sync existing Polymarket live positions into REAL mode?\n\nSynced positions become visible to the bot and may be auto-closed if live auto-close is enabled.');
  if (!ok) return;
  const data = await postJson('/api/live/sync', {});
  $('liveHelp').textContent = `Synced ${data.openPositions || 0} live positions · added ${data.added || 0}, updated ${data.updated || 0}.`;
  await load(true);
}

async function saveLiveSettings() {
  const ok = confirm('Save live trading credentials to local .env?\n\nThis gives the bot access to buy/sell with your Polymarket account when live mode is enabled. Keep max trade limits tiny until verified.');
  if (!ok) return;
  const payload = {
    POLY_LIVE_TRADING: $('liveEnabled').checked ? '1' : '0',
    POLY_LIVE_AUTO_CLOSE: $('liveAutoClose').checked ? '1' : '0',
    POLY_SIGNATURE_TYPE: $('liveSignature').value,
    POLY_MAX_TRADE_USDC: $('liveMaxTrade').value,
    POLY_MAX_ACTIVE_TRADES: $('liveMaxActive').value,
    POLY_MAX_DAILY_LOSS: $('liveDailyLoss').value,
    POLY_SLIPPAGE_BPS: $('liveSlippage').value,
    POLY_ACCOUNT_SYNC_MS: $('liveSyncMs').value,
    POLY_CLOB_HOST: $('liveHost').value,
    POLY_FUNDER_ADDRESS: $('liveFunder').value,
    POLY_WALLET_ADDRESS: $('liveWallet').value,
    POLY_PRIVATE_KEY: $('livePrivateKey').value,
    POLY_API_KEY: $('liveApiKey').value,
    POLY_API_SECRET: $('liveApiSecret').value,
    POLY_API_PASSPHRASE: $('liveApiPassphrase').value,
  };
  const data = await postJson('/api/live/settings', payload);
  ['livePrivateKey', 'liveApiKey', 'liveApiSecret', 'liveApiPassphrase'].forEach((id) => $(id).value = '');
  await loadLiveSettings();
  $('liveHelp').textContent = data.restartRequired ? 'Saved to local .env. Restart with ./stop.sh && ./start.sh before live trading uses these values.' : 'Saved.';
}


async function saveLiveBot(action) {
  const activeProfile = 'balanced';
  if (action === 'start') {
    const ok = confirm('Start LIVE BOT with real money?\n\nIt can auto-open and auto-close Polymarket trades using your account. Keep max trade limits tiny while testing.');
    if (!ok) return;
  }
  const payload = {
    action,
    activeProfile,
    cooldownMinutes: Number($('liveBotCooldown').value || 10),
    profile: {
      maxActiveTrades: Number(latestData?.liveStatus?.maxActiveTrades || $('liveBotMaxTrades').value || 1),
      riskPct: Number($('liveBotRisk').value || 5) / 100,
      minScore: Number($('liveBotMinScore').value || 14),
      minEdge: Number($('liveBotMinEdge').value || 1.5) / 100,
    },
  };
  await postJson('/api/live/bot', payload);
  await load(true);
}

async function saveBot(action) {
  const activeProfile = $('botProfile').value;
  const payload = {
    action,
    activeProfile,
    autoTune: $('botAutoTune').checked,
    cooldownMinutes: Number($('botCooldown').value || 10),
    profile: {
      maxActiveTrades: Number($('botMaxTrades').value || 3),
      riskPct: Number($('botRisk').value || 2) / 100,
      minScore: Number($('botMinScore').value || 14),
      minEdge: Number($('botMinEdge').value || 1.5) / 100,
    },
  };
  await postJson('/api/portfolio/bot', payload);
  await load(true);
}

function renderOpenTrade(t) {
  const pnlClass = (t.unrealizedPnl || 0) >= 0 ? 'pos' : 'neg';
  const closeRules = (t.closeRules || []).slice(-2).map(escapeHtml).join('<br>');
  const sig = t.closeSignal || { signal: 'HOLD', reason: '' };
  const walletExit = t.walletExitSignal;
  const trackedWallets = t.trackedWalletHoldSignal;
  const walletExitMeta = walletExit ? `<div class="meta signal wallet-exit"><b>WALLETS closed the trade</b> · ${escapeHtml((walletExit.wallets || []).map((w) => w.name || w.shortWallet).slice(0, 3).join(', '))} sold/closed · largest ${fmtMoney(walletExit.largestSellCash)} · ${fmtTradeTime(walletExit.latestTimestamp)}</div>` : '';
  const trackedWalletMeta = trackedWallets ? `<div class="meta tracked-wallets"><b>Tracked wallets still in:</b> ${escapeHtml((trackedWallets.wallets || []).map((w) => `${w.name || w.shortWallet} ${fmtMoney(w.currentValue)}`).slice(0, 4).join(', '))} · total ${fmtMoney(trackedWallets.totalCurrentValue)}</div>` : '<div class="meta tracked-wallets muted">No tracked wallets currently found in this side.</div>';
  return `<div class="trade-item ${walletExit ? 'wallet-exit-trade' : ''}">
    <div>
      <a href="${t.url}" target="_blank" rel="noreferrer">${escapeHtml(t.title)}</a>
      <div class="meta">${t.platform} · ${escapeHtml(t.side || 'YES')} · opened ${new Date(t.openedAt).toLocaleString()}${t.stale ? ' · stale price' : ''}</div>
      <div class="meta"><b class="sig sig-${String(sig.signal).toLowerCase()}">${escapeHtml(sig.signal)}</b> ${escapeHtml(sig.reason || '')}</div>
      <div class="meta">Entry ${fmtCents(t.entryPrice)} · Live ${fmtCents(t.lastPrice)} · Stake ${fmtMoney(t.stake)}</div>
      ${trackedWalletMeta}
      ${walletExitMeta}
      ${closeRules ? `<div class="meta signal">${closeRules}</div>` : ''}
    </div>
    <div class="trade-actions">
      <b class="${pnlClass}">${fmtMoney(t.unrealizedPnl)}</b>
      <button class="small ghost" data-close="${t.id}">Close</button>
    </div>
  </div>`;
}

function renderClosedTrade(t) {
  const pnlClass = (t.realizedPnl || 0) >= 0 ? 'pos' : 'neg';
  const totalFees = Number(t.entryFees || 0) + Number(t.exitFees || 0);
  return `<div class="trade-item closed">
    <div>
      <a href="${t.url}" target="_blank" rel="noreferrer">${escapeHtml(t.title)}</a>
      <div class="meta">${t.platform} · ${escapeHtml(t.side || 'YES')} · opened ${new Date(t.openedAt).toLocaleString()} · closed ${new Date(t.closedAt).toLocaleString()} · held ${fmtDuration(t.holdingMinutes)}</div>
      <div class="meta">Entry ${fmtCents(t.entryPrice)} · Exit ${fmtCents(t.exitPrice)} · Stake ${fmtMoney(t.stake)} · Fees ${fmtMoney(totalFees)}</div>
      <div class="meta">Gross PnL ${fmtMoney(t.grossPnl)} · PnL after fees ${fmtMoney(t.realizedPnl)}</div>
    </div>
    <b class="${pnlClass}">${fmtMoney(t.realizedPnl)}</b>
  </div>`;
}

function chartRangeStart(range, now = Date.now()) {
  if (range === 'day') return now - 24 * 60 * 60_000;
  if (range === 'month') return now - 30 * 24 * 60 * 60_000;
  return 0;
}

function rangeLabel(range) {
  return range === 'day' ? '24h' : range === 'month' ? '30d' : 'all time';
}

function filterChartPoints(history = []) {
  const sorted = [...history]
    .filter((p) => Number.isFinite(Date.parse(p.at)) && Number.isFinite(Number(p.equity)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const start = chartRangeStart(chartRange);
  if (!start) return sorted;
  const filtered = sorted.filter((p) => Date.parse(p.at) >= start);
  const previous = [...sorted].reverse().find((p) => Date.parse(p.at) < start);
  return previous && filtered.length ? [previous, ...filtered] : filtered;
}

function fmtChartTime(iso, detailed = false) {
  const d = new Date(iso);
  if (chartRange === 'day' || detailed) return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function drawChart(history = []) {
  const canvas = $('pnlChart');
  const ctx = canvas.getContext('2d');
  const rect = canvas.getBoundingClientRect();
  const scale = window.devicePixelRatio || 1;
  canvas.width = Math.max(400, rect.width * scale);
  canvas.height = 170 * scale;
  ctx.scale(scale, scale);
  const w = canvas.width / scale;
  const h = canvas.height / scale;
  const left = 58;
  const right = 14;
  const top = 18;
  const bottom = 30;
  const plotW = w - left - right;
  const plotH = h - top - bottom;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#08131d';
  ctx.fillRect(0, 0, w, h);
  const points = filterChartPoints(history);
  if (points.length < 2) {
    ctx.fillStyle = '#95a9b8';
    ctx.font = '13px system-ui';
    ctx.fillText(`No ${rangeLabel(chartRange)} chart yet. Let the bot run or switch range.`, 16, 88);
    $('chartLabel').textContent = `${rangeLabel(chartRange)} · waiting for data`;
    return;
  }
  const values = points.map((p) => Number(p.equity));
  const min = Math.min(...values, 100);
  const max = Math.max(...values, 100);
  const pad = Math.max(1, (max - min) * 0.15);
  const lo = min - pad;
  const hi = max + pad;
  const x = (i) => left + (i / (points.length - 1)) * plotW;
  const y = (v) => top + (1 - ((v - lo) / (hi - lo || 1))) * plotH;

  ctx.strokeStyle = '#172838';
  ctx.lineWidth = 1;
  ctx.fillStyle = '#95a9b8';
  ctx.font = '11px system-ui';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < 4; i++) {
    const value = hi - i * ((hi - lo) / 3);
    const gy = y(value);
    ctx.beginPath();
    ctx.moveTo(left, gy);
    ctx.lineTo(w - right, gy);
    ctx.stroke();
    ctx.fillText(fmtMoney(value), left - 8, gy);
  }
  ctx.strokeStyle = '#24394a';
  ctx.beginPath();
  ctx.moveTo(left, y(100));
  ctx.lineTo(w - right, y(100));
  ctx.stroke();

  const tickIdx = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])];
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#7f93a3';
  tickIdx.forEach((idx) => ctx.fillText(fmtChartTime(points[idx].at), x(idx), h - bottom + 9));

  const grad = ctx.createLinearGradient(left, 0, w - right, 0);
  const up = values.at(-1) >= values[0];
  grad.addColorStop(0, up ? '#38bdf8' : '#f59e0b');
  grad.addColorStop(1, up ? '#6ee7b7' : '#fb7185');
  ctx.strokeStyle = grad;
  ctx.lineWidth = 3;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  points.forEach((p, i) => i ? ctx.lineTo(x(i), y(Number(p.equity))) : ctx.moveTo(x(i), y(Number(p.equity))));
  ctx.stroke();

  let hoverPoint = null;
  if (chartHoverX !== null) {
    const clamped = Math.max(left, Math.min(w - right, chartHoverX));
    const idx = Math.max(0, Math.min(points.length - 1, Math.round(((clamped - left) / plotW) * (points.length - 1))));
    hoverPoint = points[idx];
    const hx = x(idx);
    const hy = y(Number(hoverPoint.equity));
    ctx.strokeStyle = 'rgba(238,247,255,.55)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(hx, top);
    ctx.lineTo(hx, h - bottom);
    ctx.stroke();
    ctx.fillStyle = '#eef7ff';
    ctx.beginPath();
    ctx.arc(hx, hy, 4, 0, Math.PI * 2);
    ctx.fill();
    const label = `${fmtChartTime(hoverPoint.at, true)} · ${fmtMoney(hoverPoint.equity)}`;
    ctx.font = '12px system-ui';
    const tw = ctx.measureText(label).width + 18;
    const bx = Math.max(left, Math.min(w - right - tw, hx - tw / 2));
    const by = h - 24;
    ctx.fillStyle = '#0d1b27';
    ctx.strokeStyle = '#31506a';
    ctx.beginPath();
    ctx.roundRect(bx, by, tw, 20, 8);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#eef7ff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, bx + tw / 2, by + 10);
  }

  ctx.fillStyle = '#eef7ff';
  ctx.font = '12px system-ui';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(fmtMoney(hoverPoint?.equity ?? values.at(-1)), left, 14);
  const change = values.at(-1) - values[0];
  const first = fmtChartTime(points[0].at);
  const last = fmtChartTime(points.at(-1).at);
  $('chartLabel').textContent = `${rangeLabel(chartRange)} · ${points.length} pts · ${first}–${last} · ${change >= 0 ? '+' : ''}${fmtMoney(change)}`;
}

function setChartRange(range) {
  chartRange = ['all', 'month', 'day'].includes(range) ? range : 'all';
  localStorage.setItem('pnlChartRange', chartRange);
  document.querySelectorAll('[data-range]').forEach((btn) => {
    const active = btn.dataset.range === chartRange;
    btn.classList.toggle('active', active);
    btn.classList.toggle('ghost', !active);
  });
  drawChart(latestData?.portfolio?.equityHistory || []);
}

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
}

async function postJson(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}


function fmtAge(days) {
  if (!Number.isFinite(Number(days))) return 'unknown';
  if (days < 1) return `${Math.round(days * 24)}h`;
  return `${Math.round(days)}d`;
}

function fmtDuration(minutes) {
  if (!Number.isFinite(Number(minutes))) return 'unknown';
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}h ${m}m`;
}

function renderWalletPanel(market, intel) {
  const panel = $('walletPanel');
  if (!intel.available) {
    panel.className = 'wallet-panel';
    panel.innerHTML = `<div class="section-title"><h2>Wallet intelligence</h2><button class="small ghost" id="closeWalletPanel">Close</button></div><p class="meta">${escapeHtml(intel.reason || 'No wallet data available.')}</p>`;
    $('closeWalletPanel').addEventListener('click', () => panel.className = 'wallet-panel hidden');
    return;
  }
  const rows = (intel.wallets || []).map((w, i) => `<div class="wallet-row">
    <div><b>#${i + 1} ${escapeHtml(w.name)}</b><div class="meta">${escapeHtml(w.wallet)} · ${escapeHtml(w.outcome)} ${w.verified ? '· verified' : ''}</div></div>
    <div><b>${fmtMoney(w.trackRecord?.pnl)}</b><span>All-time PnL</span></div>
    <div><b>${w.trackRecord?.tradeCount || 0}</b><span>Trades</span></div>
    <div><b>${fmtMaybePct(w.trackRecord?.estimatedWinRate)}</b><span>Est. win</span></div>
    <div><b>${fmtMoney(w.totalPnl)}</b><span>This bet PnL</span></div>
    <div><b>${fmtMoney(w.currentValue)}</b><span>Position</span></div>
    <div><b>${fmtCents(w.avgPrice)}</b><span>Avg</span></div>
  </div>`).join('');
  panel.className = 'wallet-panel';
  panel.innerHTML = `<div class="section-title"><h2>Most profitable wallets on this bet</h2><button class="small ghost" id="closeWalletPanel">Close</button></div>
    <p><a href="${market.url}" target="_blank" rel="noreferrer">${escapeHtml(market.title)}</a></p>
    <div class="status mini-status">
      <span class="pill">Wallet score: ${intel.score.toFixed(1)}</span>
      <span class="pill">Seasoned wallets: ${intel.seasonedCount || 0}</span>
      <span class="pill">Filters: ${intel.filters?.minAgeDays || 14}d · ${intel.filters?.minTrades || 20} trades · ${fmtMoney(intel.filters?.minPnl || 100)} PnL · win-rate scored</span>
      <span class="pill">Position bias: ${fmtPct(intel.valueBias)}</span>
      <span class="pill">Recent buys: ${fmtMoney(intel.recentBuyCash)}</span>
      <span class="pill">Recent sells: ${fmtMoney(intel.recentSellCash)}</span>
      <span class="pill">${escapeHtml(intel.closeSignal)}</span>
    </div>
    <div class="wallet-list">${rows || '<p class="meta">No profitable wallets currently found on this side.</p>'}</div>
    <p class="meta">${escapeHtml(intel.note)}</p>`;
  $('closeWalletPanel').addEventListener('click', () => panel.className = 'wallet-panel hidden');
  panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function showWallets(marketId) {
  const market = [...(latestData?.top || []), ...(latestData?.active || [])].find((m) => m.id === marketId);
  if (!market) return;
  const panel = $('walletPanel');
  panel.className = 'wallet-panel';
  panel.innerHTML = '<p class="meta">Loading profitable-wallet data…</p>';
  const res = await fetch(`/api/wallets?marketId=${encodeURIComponent(marketId)}`);
  const intel = await res.json();
  if (!res.ok) throw new Error(intel.error || `HTTP ${res.status}`);
  renderWalletPanel(market, intel);
}

async function openTrade(marketId) {
  const market = [...(latestData?.top || []), ...(latestData?.active || [])].find((m) => m.id === marketId);
  if (!market) return;
  const minStake = market.platform === 'Polymarket' ? POLYMARKET_MIN_ORDER_USDC : 0.01;
  const stake = Math.max(minStake, Number($(`stake-${marketId}`)?.value || market.rec.stake || minStake));
  await postJson('/api/portfolio/open', { market, stake, price: market.price });
  await load(true);
}

async function approveLiveOpen(marketId) {
  const market = [...(latestData?.top || []), ...(latestData?.active || [])].find((m) => m.id === marketId);
  if (!market) return;
  const minStake = market.platform === 'Polymarket' ? POLYMARKET_MIN_ORDER_USDC : 0.01;
  const stake = Math.max(minStake, Number($(`stake-${marketId}`)?.value || latestData?.liveStatus?.maxTradeUsdc || minStake));
  const ok = confirm(`Approve LIVE Polymarket order?\n\n${market.title}\nSide: ${market.side}\nMax stake: ${fmtMoney(stake)}\n\nOpens with real funds. Auto-close may sell later without confirmation.`);
  if (!ok) return;
  await postJson('/api/live/open', { market, stake, price: market.price });
  await load(true);
}

async function closeTrade(tradeId) {
  const trade = latestData?.portfolio?.openTrades?.find((t) => t.id === tradeId);
  if (!trade) return;
  await postJson('/api/portfolio/close', { tradeId, exitPrice: trade.lastPrice, reason: 'manual close from dashboard' });
  await load(true);
}

async function toggleMode() {
  const next = latestData?.portfolio?.mode === 'real' ? 'paper' : 'real';
  await postJson('/api/portfolio/mode', { mode: next });
  await load(true);
}

function bindButtons() {
  document.querySelectorAll('[data-open]').forEach((btn) => btn.addEventListener('click', () => openTrade(btn.dataset.open).catch(showError)));
  document.querySelectorAll('[data-live-open]').forEach((btn) => btn.addEventListener('click', () => approveLiveOpen(btn.dataset.liveOpen).catch(showError)));
  document.querySelectorAll('[data-close]').forEach((btn) => btn.addEventListener('click', () => closeTrade(btn.dataset.close).catch(showError)));
  document.querySelectorAll('[data-wallets]').forEach((btn) => btn.addEventListener('click', () => showWallets(btn.dataset.wallets).catch(showError)));
}

async function load(force = false) {
  clearTimeout(timer);
  $('status').innerHTML = '<span class="pill">Refreshing…</span>';
  const bankroll = Number($('bankroll').value || 100);
  const riskInput = Number($('risk').value || scoutRiskPct || 2);
  scoutRiskPct = Number.isFinite(riskInput) ? riskInput : 2;
  localStorage.setItem('scoutRiskPct', String(scoutRiskPct));
  const riskPct = scoutRiskPct / 100;
  if (force) {
    try { await postJson('/api/live/sync', {}); } catch {}
  }
  const res = await fetch(`/api/snapshot?bankroll=${bankroll}&riskPct=${riskPct}${force ? '&force=1&forceLiveSync=1' : ''}`);
  const data = await res.json();
  if (data.error && !data.top) throw new Error(data.error);
  // Snapshot can be busy with market scanning; use the lightweight portfolio API
  // as the source of truth for live cash/equity shown in the dashboard.
  try {
    const portfolioRes = await fetch(`/api/portfolio${force ? '?force=1' : ''}`);
    const portfolio = await portfolioRes.json();
    if (portfolioRes.ok && portfolio?.summary) data.portfolio = portfolio;
  } catch {}
  latestData = data;
  loadLiveSettings().catch(() => {});
  if (data.portfolio?.summary?.equity) $('bankroll').value = data.portfolio.summary.equity.toFixed(2);
  const isRealMode = data.portfolio?.mode === 'real';
  $('modeToggle').textContent = isRealMode ? 'REAL' : 'Paper';
  $('modeToggle').classList.toggle('real', isRealMode);
  $('paperBotPanel').classList.toggle('hidden', isRealMode);
  $('liveBotPanel').classList.toggle('hidden', !isRealMode);
  $('status').innerHTML = [
    `<span class="pill">${data.counts?.markets ?? 0} markets</span>`,
    `<span class="pill">Risk ${fmtPct(data.inputs?.riskPct ?? riskPct)}</span>`,
    `<span class="pill">${new Date(data.generatedAt).toLocaleTimeString()}</span>`,
    sourcePill('Polymarket', data.sources?.polymarket || { ok: false, error: 'missing' }),
    sourcePill('Kalshi', data.sources?.kalshi || { ok: false, error: 'missing' }),
    `<span class="pill ${data.liveStatus?.ready ? 'pos' : ''}">Live: ${data.liveStatus?.ready ? `ready · max ${fmtMoney(data.liveStatus.maxTradeUsdc)} · active ${data.liveStatus.maxActiveTrades} · sync ${Math.round((data.liveStatus.accountSyncMs || 60000)/1000)}s · auto-close ${data.liveStatus.autoClose ? 'on' : 'off'}` : data.liveStatus?.enabled ? `missing ${data.liveStatus.missing?.join(', ')}` : 'off'}</span>`,
  ].join('');
  $('updated').textContent = new Date(data.generatedAt).toLocaleTimeString();
  $('portfolioSummary').innerHTML = renderPortfolioSummary(data.portfolio);
  renderBot(data.portfolio?.bot || {});
  renderLiveBot(data.portfolio?.bot || {});
  drawChart(data.portfolio?.equityHistory || []);
  $('openTrades').innerHTML = data.portfolio?.openTrades?.length ? data.portfolio.openTrades.map(renderOpenTrade).join('') : '<p class="meta empty">None</p>';
  $('closedTrades').innerHTML = data.portfolio?.closedTrades?.length ? data.portfolio.closedTrades.slice(0, 12).map(renderClosedTrade).join('') : '<p class="meta empty">None</p>';
  $('cryptoFeedMeta').textContent = data.cryptoFeed?.refreshedAt ? new Date(data.cryptoFeed.refreshedAt).toLocaleTimeString() : '';
  $('cryptoFeed').innerHTML = data.cryptoFeed?.feed?.length ? data.cryptoFeed.feed.slice(0, 6).map(renderWalletFeedItem).join('') : '<p class="meta empty">None</p>';
  $('walletFeedMeta').textContent = data.walletFeed?.refreshedAt ? new Date(data.walletFeed.refreshedAt).toLocaleTimeString() : '';
  $('walletFeed').innerHTML = data.walletFeed?.feed?.length ? data.walletFeed.feed.slice(0, 6).map(renderWalletFeedItem).join('') : '<p class="meta empty">None</p>';
  const watched = data.watchedWalletTrades || {};
  $('watchedWalletTradesMeta').textContent = watched.refreshedAt ? `${(watched.wallets || []).length} wallets · ${(watched.trades || []).length} live/unresolved trades ≥${fmtMoney(watched.minTradeUsdc || 500)} and ≤${watched.maxAgeMinutes || 60}m old${watched.removedOverResolved ? ` · ${watched.removedOverResolved} over/resolved hidden` : ''} · ${new Date(watched.refreshedAt).toLocaleTimeString()}` : '';
  $('watchedWalletOverlap').innerHTML = watched.overlaps?.length ? watched.overlaps.slice(0, 6).map(renderWatchedWalletOverlap).join('') : '<p class="meta empty">No multi-wallet overlaps above the trade-size threshold in the recent window.</p>';
  $('watchedWalletTrades').innerHTML = watched.trades?.length ? watched.trades.map(renderWatchedWalletTrade).join('') : '<p class="meta empty">No recent watched-wallet trades above the trade-size threshold.</p>';
  $('top').innerHTML = data.top?.length ? data.top.map(renderTopRow).join('') : '<p class="meta">None</p>';
  $('active').innerHTML = (data.active || []).slice(0, 8).map(compactItem).join('');
  bindButtons();
  timer = setTimeout(() => load(false).catch(showError), data.portfolio?.mode === 'real' ? 15000 : (data.refreshMs || 60000));
}

function showError(error) {
  $('status').innerHTML = `<span class="pill error">Error: ${escapeHtml(error.message)}</span>`;
  timer = setTimeout(() => load(false).catch(showError), 15000);
}

$('refresh').addEventListener('click', () => load(true).catch(showError));
$('botStart').addEventListener('click', () => saveBot('start').catch(showError));
$('botStop').addEventListener('click', () => saveBot('stop').catch(showError));
$('botSave').addEventListener('click', () => saveBot('save').catch(showError));
$('botProfile').addEventListener('change', () => saveBot('save').catch(showError));
$('liveBotStart').addEventListener('click', () => saveLiveBot('start').catch(showError));
$('liveBotStop').addEventListener('click', () => saveLiveBot('stop').catch(showError));
$('liveBotSave').addEventListener('click', () => saveLiveBot('save').catch(showError));
// Live bot uses one global settings set; profile dropdown is intentionally hidden.
$('saveLiveSettings').addEventListener('click', () => saveLiveSettings().catch(showError));
$('syncLivePortfolio').addEventListener('click', () => syncLivePortfolio().catch(showError));
$('modeToggle').addEventListener('click', () => toggleMode().catch(showError));
$('bankroll').addEventListener('change', () => load(true).catch(showError));
$('risk').value = scoutRiskPct;
$('risk').addEventListener('change', () => load(true).catch(showError));
document.querySelectorAll('[data-range]').forEach((btn) => {
  btn.addEventListener('click', () => setChartRange(btn.dataset.range));
});
$('pnlChart').addEventListener('mousemove', (event) => {
  const rect = event.currentTarget.getBoundingClientRect();
  chartHoverX = event.clientX - rect.left;
  drawChart(latestData?.portfolio?.equityHistory || []);
});
$('pnlChart').addEventListener('mouseleave', () => {
  chartHoverX = null;
  drawChart(latestData?.portfolio?.equityHistory || []);
});
window.addEventListener('resize', () => drawChart(latestData?.portfolio?.equityHistory || []));
setChartRange(chartRange);
load(true).catch(showError);
