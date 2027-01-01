// XBTC Node + Solo Mining dashboard — mirrors HashMax Solo (BCH) in XBTC gold-on-navy.
// Reads the XBTC node over RPC and the DATUM gateway over its API. Full multi-section
// layout: Overview, Miners, Node (globe peer map), Rent to mine, Network.
import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const PORT = parseInt(process.env.PORT || '3336', 10)
const RPC_URL  = (process.env.XBTC_RPC || 'http://hashmax-xbtc_node_1:8556').replace(/\/+$/, '')
const RPC_USER = process.env.XBTC_RPC_USER || 'xbtc'
const RPC_PASS = process.env.XBTC_RPC_PASS || 'xbtc_internal_rpc'
const WALLET   = process.env.XBTC_WALLET || 'hashmax-payout'
const GW_URL   = (process.env.XBTC_GATEWAY || 'http://hashmax-xbtc_gateway_1:7152').replace(/\/+$/, '')
const PROXY_URL = (process.env.XBTC_PROXY || 'http://hashmax-xbtc_proxy_1:23342').replace(/\/+$/, '')
const STRATUM_HINT = process.env.XBTC_STRATUM_HINT || '<your-umbrel-ip>:23337'
// ── Public XBTC leaderboard reporting (mirrors HashMax Solo BCH) ──
const REPORT_URL = (process.env.HM_REPORT_URL || 'https://www.hashmaximizer.com/api/xbtc/report').replace(/\/+$/, '')
const LEADERBOARD_URL = process.env.HM_LEADERBOARD_URL || 'https://www.hashmaximizer.com/xbtc/leaderboard'
const INSTANCE_ID = process.env.HM_INSTANCE_ID || 'hashmax-xbtc-1'
const COINBASE_MATURITY = parseInt(process.env.XBTC_COINBASE_MATURITY || '100', 10)
const SEND_FEE_RATE = parseFloat(process.env.XBTC_SEND_FEE_RATE || '0.00002') // XBTC/kvB (~2 sat/vB), fixed so sends don't depend on fee estimation on a thin mempool
const GEO_BASE = process.env.XBTC_GEO_BASE || 'http://ip-api.com'
const AUTH = 'Basic ' + Buffer.from(RPC_USER + ':' + RPC_PASS).toString('base64')

// ── MiningRigRentals (rent-to-mine) ──
const STATE_DIR = process.env.XBTC_STATE_DIR || '/state'
const CRED_FILE = path.join(STATE_DIR, 'mrr.json')
const MRR_BASE = 'https://www.miningrigrentals.com/api/v2'
const MRR_REF = '2755749'
const RIG_ALGO = process.env.XBTC_MRR_ALGO || 'blake2b'   // MRR "Blake (2b-Sia)" — Sia/Blake2b ASICs
const REWARD = parseFloat(process.env.XBTC_REWARD || '50') // XBTC block subsidy

async function rpc(method, params = [], wallet = null) {
  const url = wallet ? RPC_URL + '/wallet/' + encodeURIComponent(wallet) : RPC_URL
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), 9000)
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: AUTH },
      body: JSON.stringify({ jsonrpc: '1.0', id: 'hm', method, params }),
      signal: ctrl.signal,
    })
    const j = await r.json()
    if (j.error) throw new Error(j.error.message || 'rpc error')
    return j.result
  } finally { clearTimeout(t) }
}

async function gatewayStats() {
  const out = { up: false, workers: 0, hashps: 0 }
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), 6000)
  try {
    const r = await fetch(GW_URL + '/threads', { signal: ctrl.signal })
    const html = await r.text()
    out.up = true
    for (const row of html.split(/<tr>/i)) {
      const parts = row.split(/<td[^>]*>/i).slice(1)
      if (parts.length < 4) continue
      const cells = parts.map(c => { const e = c.search(/<\/td>/i); return (e >= 0 ? c.slice(0, e) : c).replace(/<[^>]*>/g, '').trim() })
      const conn = parseInt(cells[1], 10)
      if (!Number.isFinite(conn)) continue
      out.workers += conn
      const h = parseHashrate(cells[3])
      if (Number.isFinite(h)) out.hashps += h
    }
  } catch (e) { out.up = false } finally { clearTimeout(t) }
  return out
}
function parseHashrate(s) {
  if (!s) return 0
  const m = String(s).match(/([\d.]+)\s*([a-zA-Z]*)/)
  if (!m) return 0
  const v = parseFloat(m[1]); if (!Number.isFinite(v)) return 0
  const key = (m[2] || '').toLowerCase().replace('/s', '')
  const mult = { '': 1, h: 1, kh: 1e3, mh: 1e6, gh: 1e9, th: 1e12, ph: 1e15, eh: 1e18 }
  return v * (mult[key] != null ? mult[key] : 1)
}

const EMPTY_SHARES = { miners: 0, poolHashrate: 0, bestDiff: 0, bestDiff24h: 0, accepted: 0, rejected: 0, workers: [], feed: [] }
async function proxyShares() {
  try { const r = await fetch(PROXY_URL + '/shares.json', { signal: AbortSignal.timeout(5000) }); if (!r.ok) return EMPTY_SHARES; const d = await r.json(); return d && typeof d === 'object' ? d : EMPTY_SHARES } catch (e) { return EMPTY_SHARES }
}

// ── Leaderboard reporting (profile + per-instance secret + 60s heartbeat) ──
let LAST_SNAP = null
const PROFILE_FILE = path.join(STATE_DIR, 'profile.json')
const SECRET_FILE = path.join(STATE_DIR, 'report-secret')
function loadProfile() { try { return JSON.parse(fs.readFileSync(PROFILE_FILE, 'utf8')) || {} } catch (e) { return {} } }
function saveProfileObj(p) {
  const clean = (v, m = 80) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, m)
  const prof = { display_name: clean(p.display_name, 40), youtube: clean(p.youtube), x: clean(p.x), discord: clean(p.discord, 60) }
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(PROFILE_FILE, JSON.stringify(prof)) } catch (e) {}
  return prof
}
function initReportSecret() {
  let s = process.env.HM_REPORT_SECRET || '', src = s ? 'env' : 'none'
  if (!s) { try { s = fs.readFileSync(SECRET_FILE, 'utf8').trim() } catch (e) {} if (s) src = 'file' }
  if (!s) { s = crypto.randomBytes(24).toString('hex'); try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(SECRET_FILE, s) } catch (e) {} src = 'generated' }
  return { secret: s, source: src }
}
const RS = initReportSecret()
const reportStatus = { on: !!RS.secret, source: RS.source }
function splitWorker(nm) { nm = String(nm || ''); const d = nm.indexOf('.'); return d > 0 ? { address: nm.slice(0, d), worker: nm.slice(d + 1) } : { address: nm, worker: nm } }
async function reportHeartbeat() {
  if (!RS.secret) return
  try {
    const px = await proxyShares()
    // worker names can collide (rented rigs all authorize with the payout address), so make
    // each unique per proxy connection id — keeps the (instance,worker) primary key distinct.
    const workers = (px.workers || []).map(w => { const sw = splitWorker(w.name); return { worker: (sw.worker || 'rig') + '#' + w.id, address: sw.address || null, best_diff: w.bestDiff || 0, accepted: w.acc || 0, rejected: w.rej || 0, hashrate: w.hr1h || w.hr5m || 0, miner_type: null } })
    const body = { instance_id: INSTANCE_ID, blocks_found: (LAST_SNAP && LAST_SNAP.blocksFound) || 0, network_difficulty: (LAST_SNAP && LAST_SNAP.difficulty) || 0, country: (homeGeo && homeGeo.cc) || null, workers, profile: loadProfile() }
    const r = await fetch(REPORT_URL, { method: 'POST', headers: { authorization: 'Bearer ' + RS.secret, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) })
    reportStatus.lastStatus = r.status; reportStatus.lastAt = Date.now(); reportStatus.workers = workers.length; delete reportStatus.lastError
  } catch (e) { reportStatus.lastError = e.message; reportStatus.lastAt = Date.now() }
}

async function ensureWallet() {
  try { const l = await rpc('listwallets'); if (!l.includes(WALLET)) { try { await rpc('loadwallet', [WALLET]) } catch (e) {} } } catch (e) {}
}
async function payoutAddress() {
  try { const b = await rpc('getaddressesbylabel', ['mining'], WALLET); const k = Object.keys(b || {}); if (k.length) return k[0] } catch (e) {}
  try { return await rpc('getnewaddress', ['mining', 'legacy'], WALLET) } catch (e) { return null }
}

// ── Peer geolocation for the globe (getpeerinfo → ip-api) ───────────────────────────
const geoCache = new Map()
let homeGeo = null
function peerIp(addr) { if (!addr) return null; let h; if (addr[0] === '[') h = addr.slice(1, addr.indexOf(']')); else { const p = addr.split(':'); h = p.length === 2 ? p[0] : addr.replace(/:\d+$/, '') } return h }
async function pullPeers() {
  try {
    const peers = await rpc('getpeerinfo')
    const need = []
    for (const p of peers) { const ip = peerIp(p.addr); if (ip && !geoCache.has(ip) && !/^(10\.|192\.168\.|127\.|172\.(1[6-9]|2\d|3[01])\.|::1|fd|fe80)/.test(ip)) need.push(ip) }
    const uniq = [...new Set(need)].slice(0, 90)
    if (uniq.length) {
      try {
        const r = await fetch(GEO_BASE + '/batch?fields=status,lat,lon,city,country,countryCode,query', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(uniq), signal: AbortSignal.timeout(9000),
        })
        if (r.ok) { const arr = await r.json(); for (const g of arr) if (g && g.status === 'success') geoCache.set(g.query, { lat: g.lat, lon: g.lon, city: g.city, country: g.country, cc: g.countryCode }) }
      } catch (e) {}
    }
    if (!homeGeo) { try { const r = await fetch(GEO_BASE + '/json/?fields=status,lat,lon,city,country,countryCode', { signal: AbortSignal.timeout(9000) }); if (r.ok) { const g = await r.json(); if (g.status === 'success') homeGeo = { lat: g.lat, lon: g.lon, city: g.city, country: g.country, cc: g.countryCode } } } catch (e) {} }
    let inbound = 0, outbound = 0, located = 0, subversion = ''
    const pts = []
    for (const p of peers) {
      if (p.inbound) inbound++; else outbound++
      if (!subversion && p.subver) subversion = p.subver
      const ip = peerIp(p.addr); const geo = ip ? geoCache.get(ip) : null
      if (geo) located++
      pts.push({ inbound: !!p.inbound, lat: geo ? geo.lat : null, lon: geo ? geo.lon : null, city: geo ? geo.city : null, country: geo ? geo.country : null })
    }
    return { ok: true, total: peers.length, inbound, outbound, located, subversion, home: homeGeo, peers: pts }
  } catch (e) { return { ok: false } }
}

// ── Recent blocks + history (for Network graphs + Node chain) ───────────────────────
async function pullBlocks(n = 24) {
  try {
    const info = await rpc('getblockchaininfo')
    const tip = info.blocks
    const out = []
    for (let h = tip; h > tip - n && h >= 0; h--) {
      try { const hash = await rpc('getblockhash', [h]); const hdr = await rpc('getblockheader', [hash]); out.push({ height: h, time: hdr.time, ntx: hdr.nTx, difficulty: hdr.difficulty }) } catch (e) { break }
    }
    return out
  } catch (e) { return [] }
}

async function snapshot() {
  const s = { ok: false }
  try {
    const [chain, net, mining, mem] = await Promise.all([
      rpc('getblockchaininfo'), rpc('getnetworkinfo').catch(() => ({})),
      rpc('getmininginfo').catch(() => ({})), rpc('getmempoolinfo').catch(() => ({})),
    ])
    s.ok = true; s.chain = chain.chain; s.blocks = chain.blocks; s.headers = chain.headers
    s.progress = chain.verificationprogress; s.ibd = chain.initialblockdownload
    s.difficulty = chain.difficulty; s.size = chain.size_on_disk
    s.conn = net.connections; s.cin = net.connections_in; s.cout = net.connections_out; s.subver = net.subversion
    s.nethps = mining.networkhashps; s.mem = mem.size
  } catch (e) { s.ok = false; return s }
  try { await ensureWallet(); s.address = await payoutAddress(); const bal = await rpc('getbalances', [], WALLET).catch(() => null); if (bal && bal.mine) { s.balance = bal.mine.trusted; s.immature = bal.mine.immature } } catch (e) {}
  try {
    const txns = await rpc('listtransactions', ['*', 300], WALLET).catch(() => [])
    const arr = Array.isArray(txns) ? txns : []
    s.blocksFound = arr.filter(t => t.category === 'immature' || t.category === 'generate' || t.generated).length
    s.immatureList = arr.filter(t => t.category === 'immature').map(t => ({ height: t.blockheight, amount: t.amount, conf: t.confirmations })).sort((a, b) => (b.conf || 0) - (a.conf || 0))
    s.maturity = COINBASE_MATURITY
  } catch (e) {}
  try { const g = await gatewayStats(); s.gw = g.up; s.workers = g.workers; s.minerhps = g.hashps } catch (e) { s.gw = false }
  s.stratum = STRATUM_HINT
  s.leaderboard = LEADERBOARD_URL
  s.profile = loadProfile()
  s.report = { on: reportStatus.on, source: reportStatus.source, lastStatus: reportStatus.lastStatus, lastAt: reportStatus.lastAt, workers: reportStatus.workers, lastError: reportStatus.lastError }
  LAST_SNAP = s
  return s
}

async function walletBackup() { return await rpc('listdescriptors', [true], WALLET) }

// ── MiningRigRentals API v2 client (ported from HashMax Solo mrr.ts, Blake2b/Sia) ───
function loadCreds() { try { return JSON.parse(fs.readFileSync(CRED_FILE, 'utf8')) } catch (e) { return null } }
function saveCreds(c) { try { fs.mkdirSync(STATE_DIR, { recursive: true }) } catch (e) {} ; try { fs.writeFileSync(CRED_FILE, JSON.stringify(c), { mode: 0o600 }) } catch (e) {} }
function clearCreds() { try { fs.unlinkSync(CRED_FILE) } catch (e) {} }

let nonceCounter = 0n
function nextNonce() { const base = BigInt(Date.now()) * 10000n; nonceCounter = nonceCounter >= base ? nonceCounter + 1n : base; return nonceCounter.toString() }
function mrrSign(key, secret, nonce, endpoint) { return crypto.createHmac('sha1', secret).update(String(key) + String(nonce) + String(endpoint)).digest('hex') }
function flatten(obj, prefix = '') { const out = {}; for (const k of Object.keys(obj)) { const v = obj[k]; const key = prefix ? `${prefix}[${k}]` : k; if (v == null) continue; if (typeof v === 'object' && !Array.isArray(v)) Object.assign(out, flatten(v, key)); else out[key] = String(v) } return out }

async function mrrCall(creds, method, endpoint, params) {
  const nonce = nextNonce()
  const sig = mrrSign(creds.key, creds.secret, nonce, endpoint)
  const qs = params && Object.keys(params).length ? '?' + new URLSearchParams(flatten(params)).toString() : ''
  const r = await fetch(MRR_BASE + endpoint + qs, { method, headers: { 'x-api-key': creds.key, 'x-api-nonce': String(nonce), 'x-api-sign': sig }, signal: AbortSignal.timeout(20000) })
  const txt = await r.text(); let json; try { json = JSON.parse(txt) } catch (e) { json = { success: false, message: txt.slice(0, 300) } }
  if (!r.ok || json?.success === false) throw new Error(json?.data?.message || json?.message || 'MRR HTTP ' + r.status)
  return json?.data !== undefined ? json.data : json
}
const whoami = (c) => mrrCall(c, 'GET', '/whoami')
const getBalance = (c) => mrrCall(c, 'GET', '/account/balance')

const RIG_SORTS = [['hashrate', 'desc'], ['hashrate', 'asc'], ['price', 'desc'], ['price', 'asc'], ['rpi', 'desc'], ['rpi', 'asc'], ['name', 'asc']]
async function searchRigs(opts = {}) {
  const fetchPage = async (orderby, orderdir) => {
    const qs = new URLSearchParams(); qs.set('type', RIG_ALGO); qs.set('count', '100'); qs.set('rented', 'false'); qs.set('offline', 'false')
    if (orderby) { qs.set('orderby', orderby); qs.set('orderdir', orderdir || 'desc') }
    if (opts.minhours) qs.set('minhours', String(opts.minhours))
    try { const r = await fetch(MRR_BASE + '/rig?' + qs.toString(), { signal: AbortSignal.timeout(20000) }); const txt = await r.text(); let json; try { json = JSON.parse(txt) } catch (e) { json = {} } const data = json?.data ?? json; return Array.isArray(data) ? data : (data?.records || data?.rigs || []) } catch (e) { return [] }
  }
  const pages = await Promise.all([fetchPage(), ...RIG_SORTS.map(([ob, od]) => fetchPage(ob, od))])
  const byId = new Map()
  for (const page of pages) for (const rig of page) { const id = String(rig?.id ?? rig?.rigid ?? ''); if (id && !byId.has(id)) byId.set(id, rig) }
  return [...byId.values()]
}
const TO_TH = { h: 1e-12, kh: 1e-9, mh: 1e-6, gh: 1e-3, th: 1, ph: 1e3, eh: 1e6 }
function normRig(r) {
  if (!r) return null
  const id = Number(r.id ?? r.rigid); if (!id) return null
  const name = String(r.name ?? ('rig ' + id))
  let hash = r.hashrate?.advertised ?? r.hashrate ?? r.hash
  let hv = Number(hash?.hash ?? hash?.advertised ?? hash) || 0
  let ht = String(hash?.type ?? r.hashrate?.type ?? 'th').toLowerCase()
  const th = hv * (TO_TH[ht] ?? 1)
  const pb = r.price?.BTC ?? r.price?.btc ?? r.price ?? {}
  let perUnit = Number(pb?.price ?? pb?.hour ?? pb ?? 0)
  const unitTh = (TO_TH[ht] ?? 1)
  const btcPerThDay = unitTh > 0 && hv > 0 ? perUnit / unitTh : perUnit
  const st = r.status || {}
  const online = (typeof st.online !== 'undefined') ? !!st.online : !!r.online
  const rented = !!st.rented
  const available = (typeof st.status !== 'undefined') ? (String(st.status).toLowerCase() === 'available') : true
  return { id, name, th, btcPerThDay: isFinite(btcPerThDay) ? btcPerThDay : 0, minhours: Number(r.minhours ?? r.minhrs ?? 0) || 0, maxhours: Number(r.maxhours ?? r.maxhrs ?? 0) || 0, online, rented, available, region: String(r.region ?? '').toLowerCase() }
}
const listRentals = (c) => mrrCall(c, 'GET', '/rental', { type: 'renter', history: false, limit: 100 })
function normRental(r) {
  if (!r) return null
  const id = Number(r.id ?? r.rentalid); if (!id) return null
  const name = String(r.rig?.name ?? r.name ?? ('rental ' + id))
  const adv = r.hashrate?.advertised || {}, avg = r.hashrate?.average || {}
  const advTh = (Number(adv.hash) || 0) * (TO_TH[String(adv.type || 'th').toLowerCase()] ?? 1)
  const avgTh = (Number(avg.hash) || 0) * (TO_TH[String(avg.type || 'th').toLowerCase()] ?? 1)
  const percent = Number(avg.percent) || (advTh > 0 ? (avgTh / advTh) * 100 : 0)
  const status = (r.status && typeof r.status === 'object') ? String(r.status.status ?? r.status.rental ?? '') : String(r.status ?? '')
  let endUnix = Number(r.end_unix) || 0
  if (!endUnix && r.end) { const ms = Date.parse(String(r.end).replace(' UTC', 'Z').replace(' ', 'T')); if (isFinite(ms)) endUnix = Math.round(ms / 1000) }
  return { id, name, advTh, avgTh, percent, status, endUnix, region: String(r.region ?? '').toLowerCase() }
}

// Ensure a saved pool + profile pointed at THIS node's gateway exist on MRR; cache ids on creds.
async function ensureProfile(creds, payoutAddr) {
  const worker = (creds.workerName && creds.workerName.trim()) || payoutAddr || 'xbtc'
  if (creds.profileId && creds.profileAlgo === RIG_ALGO && creds.profileWorker === worker) return creds.profileId
  const host = creds.stratumHost, port = creds.stratumPort
  if (!host || !port) throw new Error('set your public stratum endpoint first')
  const pool = await mrrCall(creds, 'PUT', '/account/pool', { type: RIG_ALGO, name: 'HashMax Solo', host, port, user: worker, pass: 'x', notes: 'HashMax Solo \u2014 solo XBTC' })
  const poolId = Number(pool?.id ?? pool?.poolid ?? pool?.poolId)
  const prof = await mrrCall(creds, 'PUT', '/account/profile', { name: 'HashMax Solo', algo: RIG_ALGO })
  const profileId = Number(prof?.id ?? prof?.profileid ?? prof?.profileId)
  if (!profileId) throw new Error('could not create MRR pool profile')
  if (poolId) { try { await mrrCall(creds, 'PUT', '/account/profile/' + profileId, { poolid: poolId, priority: 0, algo: RIG_ALGO, name: 'HashMax Solo' }) } catch (e) {} }
  creds.poolId = poolId || undefined; creds.profileId = profileId; creds.profileAlgo = RIG_ALGO; creds.profileWorker = worker
  saveCreds(creds)
  return profileId
}
const createRental = (c, rigId, hours, profileId) => mrrCall(c, 'PUT', '/rental', { rig: rigId, length: hours, profile: profileId, currency: 'BTC' })

// Status payload for the dashboard
async function mrrStatus() {
  const creds = loadCreds()
  if (!creds || !creds.key) return { connected: false }
  const out = { connected: true, stratum: (creds.stratumHost && creds.stratumPort) ? (creds.stratumHost + ':' + creds.stratumPort) : null, worker: creds.workerName || '' }
  try { const w = await whoami(creds); out.username = w?.username || w?.email || null } catch (e) { out.authError = e.message }
  try { const b = await getBalance(creds); out.balance = b } catch (e) {}
  return out
}
async function readBody(req) { return await new Promise((res) => { let d = ''; req.on('data', c => d += c); req.on('end', () => { try { res(JSON.parse(d || '{}')) } catch (e) { res({}) } }) }) }

async function mrrQuote(ph, hours, regions) {
  const needTh = ph * 1000
  const rigs = (await searchRigs({ minhours: hours })).map(normRig).filter(Boolean)
    .filter(r => r.online && r.available && !r.rented && r.btcPerThDay > 0 && r.th > 0 && (!r.minhours || r.minhours <= hours))
  const inRegion = (regions && regions.length) ? rigs.filter(r => regions.includes(r.region)) : rigs
  inRegion.sort((a, b) => a.btcPerThDay - b.btcPerThDay)
  const picked = []; let gotTh = 0, totalBtc = 0
  for (const r of inRegion) { if (gotTh >= needTh) break; picked.push(r); gotTh += r.th; totalBtc += r.btcPerThDay * r.th * (hours / 24) }
  const minHoursAll = inRegion.map(r => r.minhours || 0).filter(x => x > 0)
  return { rigs: picked.map(r => ({ id: r.id, th: r.th })), gotTh, totalBtc, hours, enough: gotTh >= needTh, minHours: picked.length ? 0 : (minHoursAll.length ? Math.min(...minHoursAll) : 0) }
}
async function mrrRegions() {
  const rigs = (await searchRigs({})).map(normRig).filter(Boolean).filter(r => r.online && r.available && !r.rented)
  const counts = {}; for (const r of rigs) { if (!r.region) continue; counts[r.region] = (counts[r.region] || 0) + 1 }
  return { regions: Object.keys(counts).map(code => ({ code, count: counts[code] })).sort((a, b) => b.count - a.count) }
}

const APP_JS = String.raw`
function fh(h){if(!h||!isFinite(h)||h<=0)return '\u2014';var u=['H/s','kH/s','MH/s','GH/s','TH/s','PH/s','EH/s'],i=0;while(h>=1000&&i<u.length-1){h/=1000;i++}return h.toFixed(2)+' '+u[i]}
function fd(d){if(!d||!isFinite(d))return '\u2014';var u=['','k','M','G','T','P','E'],i=0;while(d>=1000&&i<u.length-1){d/=1000;i++}return d.toFixed(2)+u[i]}
function fb(b){if(!b||!isFinite(b))return '\u2014';var u=['B','KB','MB','GB','TB'],i=0;while(b>=1024&&i<u.length-1){b/=1024;i++}return b.toFixed(1)+' '+u[i]}
function fn(n){return (n==null||!isFinite(n))?'\u2014':Number(n).toLocaleString()}
function g(id){return document.getElementById(id)}
function t(id,v){var e=g(id);if(e)e.textContent=v}
function ta(sel,v){var e=document.querySelectorAll(sel);for(var i=0;i<e.length;i++)e[i].textContent=v}
function esc(s){return String(s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function age(ts){var s=Math.max(0,Math.floor(Date.now()/1000-ts));if(s<60)return s+'s';var m=Math.floor(s/60);if(m<60)return m+'m';var h=Math.floor(m/60);if(h<48)return h+'h';return Math.floor(h/24)+'d'}
function fgap(s){s=Math.max(0,Math.round(s));if(s<60)return s+'s';var m=Math.floor(s/60),r=s%60;if(m<60)return m+'m'+(r?(' '+(r<10?'0':'')+r+'s'):'');var h=Math.floor(m/60);m=m%60;return h+'h'+(m?(' '+m+'m'):'')}
function ivClass(s){if(s<300)return 'fast';if(s<900)return 'norm';if(s<1800)return 'slow';return 'vslow'}
function card(k,v,vs){return '<div class=card><div class=k>'+k+'</div><div class=v>'+v+'</div>'+(vs?'<div class=vs>'+vs+'</div>':'')+'</div>'}
var ADDR='',LASTPEERS=null,NETDIFF=0,LASTSHARES=null,SHARESORT={key:'hr5m',dir:-1},LASTAVAIL=0,SEND_MAX=false,SEND_PENDING=null;
function fx(n){if(n==null||!isFinite(n))return '0';var s=Number(n).toFixed(8);return s.indexOf('.')>=0?s.replace(/\.?0+$/,''):s}

// ── Globe peer map (globe.gl) ──
var GLOBE=null,GLOBE_READY=false;
function initGlobe(){
  if(GLOBE||typeof Globe==='undefined')return;
  var el=g('globe');if(!el||!el.clientWidth)return;
  try{
    GLOBE=Globe()(el).width(el.clientWidth).height(el.clientHeight).backgroundColor('rgba(0,0,0,0)')
      .showGlobe(true).showAtmosphere(true).atmosphereColor('#4da3ff').atmosphereAltitude(.2)
      .pointLat('lat').pointLng('lon').pointColor('color').pointAltitude('alt').pointRadius('r').pointResolution(14).pointsMerge(false)
      .arcColor('color').arcStroke(.68).arcAltitudeAutoScale(.55).arcDashLength(.5).arcDashGap(.22).arcDashInitialGap(function(){return Math.random()}).arcDashAnimateTime(2400)
      .ringColor(function(){return function(q){return 'rgba(77,163,255,'+(1-q)+')'}}).ringMaxRadius(6.5).ringPropagationSpeed(3).ringRepeatPeriod(1100);
    var mat=GLOBE.globeMaterial();if(mat){if(mat.color)mat.color.set('#0c1326');if(mat.emissive)mat.emissive.set('#0a1430');mat.emissiveIntensity=.5;mat.shininess=4;mat.transparent=true;mat.opacity=.96}
    var c=GLOBE.controls();c.autoRotate=true;c.autoRotateSpeed=.75;c.enableZoom=false;
    GLOBE.pointOfView({lat:22,lng:-20,altitude:2.35});
    GLOBE_READY=true;
    if(typeof topojson!=='undefined'){fetch('https://cdn.jsdelivr.net/npm/world-atlas@2.0.2/countries-110m.json',{cache:'force-cache'}).then(function(r){return r.json()}).then(function(l){var f=topojson.feature(l,l.objects.countries);GLOBE.hexPolygonsData(f.features).hexPolygonResolution(3).hexPolygonMargin(.3).hexPolygonUseDots(true).hexPolygonColor(function(){return 'rgba(247,179,43,.30)'}).hexPolygonAltitude(.01)}).catch(function(){})}
    window.addEventListener('resize',function(){if(GLOBE){var e=g('globe');if(e&&e.clientWidth)GLOBE.width(e.clientWidth).height(e.clientHeight)}});
  }catch(e){GLOBE=null}
}
function updateGlobe(pi){
  if(!GLOBE_READY)initGlobe();
  if(!GLOBE||!pi)return;
  var home=pi.home,pts=[],arcs=[];
  (pi.peers||[]).forEach(function(p){
    if(p.lat==null||p.lon==null)return;
    pts.push({lat:p.lat,lon:p.lon,color:p.inbound?'#ff7a6b':'#f7b32b',alt:.015,r:.42});
    if(home)arcs.push({startLat:home.lat,startLng:home.lon,endLat:p.lat,endLng:p.lon,color:[p.inbound?'rgba(255,122,107,.2)':'rgba(247,179,43,.2)',p.inbound?'rgba(255,122,107,.95)':'rgba(247,179,43,.98)']});
  });
  if(home)pts.push({lat:home.lat,lon:home.lon,color:'#4da3ff',alt:.032,r:.82});
  GLOBE.pointsData(pts).arcsData(arcs);
  if(home)GLOBE.ringsData([{lat:home.lat,lng:home.lon}]);
}

// ── SVG sparkline ──
function spark(lineId,areaId,vals,baseH){
  var ln=g(lineId),ar=g(areaId);if(!ln||!vals||!vals.length)return;
  var n=vals.length,mn=Math.min.apply(null,vals),mx=Math.max.apply(null,vals);if(mx===mn)mx=mn+1;
  var W=640,H=120,pad=6,d='';
  for(var i=0;i<n;i++){var x=(i/(n-1))*W;var y=H-pad-((vals[i]-mn)/(mx-mn))*(H-2*pad);d+=(i?'L':'M')+x.toFixed(1)+' '+y.toFixed(1)+' '}
  ln.setAttribute('d',d.trim());
  if(ar)ar.setAttribute('d',d.trim()+'L'+W+' '+H+' L0 '+H+' Z');
}

// ── Chain timing strip ──
function renderChain(cb){
  var el=g('chain');if(!el)return;
  if(!cb||!cb.length){el.innerHTML='<div class=empty style="padding:14px">waiting for blocks\u2026</div>';return}
  var a=cb.slice().sort(function(x,y){return y.height-x.height}),h='';
  for(var i=0;i<a.length;i++){var b=a[i];
    if(i>0){var iv=a[i-1].time-b.time;if(iv<0)iv=0;h+='<div class="clink '+ivClass(iv)+'"><span class=clbl>'+fgap(iv)+'</span><span class=cline></span></div>'}
    h+='<div class="blk'+(i===0?' tip':'')+'"><div class=bh>#'+b.height+'</div><div class=bt>'+(b.ntx||0)+' tx</div><div class=ba>'+age(b.time)+'</div></div>'}
  el.innerHTML=h;el.scrollLeft=0;
  if(a.length>1)t('chainavg','avg '+fgap(Math.abs(a[0].time-a[a.length-1].time)/(a.length-1))+' / block')
}

// ── Nav ──
function showSec(name){
  var s=document.querySelectorAll('.section');for(var i=0;i<s.length;i++)s[i].classList.toggle('on',s[i].id==='sec-'+name);
  var n=document.querySelectorAll('.navitem');for(var j=0;j<n.length;j++)n[j].classList.toggle('active',n[j].getAttribute('data-sec')===name);
  if(name==='node'){initGlobe();if(LASTPEERS)updateGlobe(LASTPEERS);setTimeout(function(){if(GLOBE){var e=g('globe');if(e&&e.clientWidth)GLOBE.width(e.clientWidth).height(e.clientHeight)}},60)}
  try{history.replaceState(null,'','#'+name)}catch(e){}
}
function setupNav(){
  var n=document.querySelectorAll('.navitem');
  for(var i=0;i<n.length;i++){(function(b){b.addEventListener('click',function(){showSec(b.getAttribute('data-sec'))})})(n[i])}
  var ok=['overview','miners','node','rent','network','leaderboard','wallet'],hsh=(location.hash||'').replace('#','');
  showSec(ok.indexOf(hsh)>=0?hsh:'overview')
}

// ── Data ──
async function tick(){
  var s;try{s=await (await fetch('status.json',{cache:'no-store'})).json()}catch(e){s={ok:false}}
  var dot=g('dot'),txt=g('statustxt');
  if(!s.ok){if(dot)dot.style.background='var(--warn)';if(txt)txt.textContent='Node starting\u2026';return}
  var pct=Math.min(100,Math.round((s.progress||0)*1000)/10);
  var synced=!s.ibd&&s.blocks>0&&s.blocks>=s.headers-2;
  if(dot)dot.style.background=synced?'var(--ph)':'var(--warn)';
  if(txt)txt.textContent=synced?'Synced':('Syncing '+pct+'%');
  t('ovheight',fn(s.blocks));t('ovsync',synced?'100%':pct+'%');t('ovdiff',fd(s.difficulty));t('ovnethr',fh(s.nethps));
  var gwtxt=s.gw?(s.workers>0?(s.workers+' connected'):'online \u2014 waiting for your miner'):'gateway offline';
  t('ovworkers',s.gw?fn(s.workers):'\u2014');t('ovworkerss',gwtxt);
  t('ovmhr',s.gw?fh(s.minerhps):'\u2014');
  t('ovblocks',fn(s.blocksFound||0));t('mblocks',fn(s.blocksFound||0));
  if(s.immature>0)t('ovblockss',s.immature+' XBTC maturing');
  ta('.j-nodever',s.subver?String(s.subver).split('/').join(' '):'\u2014');
  NETDIFF=s.difficulty||NETDIFF;
  renderReport(s.report);fillProfile(s.profile);
  t('ndiff',fd(s.difficulty));t('nnethr',fh(s.nethps));t('nmem',fn(s.mem));t('nsize',fb(s.size));t('nblocks',fn(s.blocks));
  var cd=g('cDiff');if(cd&&!cd.value&&s.difficulty){cd.value=Math.round(s.difficulty);if(typeof calc==='function')calc()}
  // Miners
  t('mworkers',s.gw?fn(s.workers):'\u2014');t('mhr',s.gw?fh(s.minerhps):'\u2014');
  // Wallet
  if(s.address){ADDR=s.address;var w=g('wallet');if(w)w.style.display='';t('waddr',s.address)}
  var av=(s.balance!=null?s.balance:0),im=s.immature||0;LASTAVAIL=av;
  t('wavail',fx(av)+' XBTC');t('wmat',fx(im)+' XBTC');t('wtotal',fx(av+im)+' XBTC');
  t('wmatsub',(s.blocksFound||0)+' block'+(s.blocksFound===1?'':'s')+' found');
  t('sendAvail','Available to send: '+fx(av)+' XBTC'+(im>0?(' \u00b7 '+fx(im)+' still maturing'):''));
  renderMaturation(s.immatureList,s.maturity||100);
}
async function tickPeers(){
  var pi;try{pi=await (await fetch('peers.json',{cache:'no-store'})).json()}catch(e){return}
  if(!pi||!pi.ok)return;LASTPEERS=pi;
  t('peern',pi.total);t('peerio',pi.outbound+' / '+pi.inbound);t('peerloc',pi.located+' of '+pi.total+' mapped');
  var gl=g('gloading');if(gl)gl.style.display=(pi.located>0?'none':'flex');
  if(document.querySelector('#sec-node.on'))updateGlobe(pi);
}
async function tickBlocks(){
  var b;try{b=await (await fetch('blocks.json',{cache:'no-store'})).json()}catch(e){return}
  if(!b||!b.length)return;
  renderChain(b);
  var byH=b.slice().sort(function(x,y){return x.height-y.height});
  var times=[],gaps=[],diffs=[];
  for(var i=0;i<byH.length;i++){diffs.push(byH[i].difficulty||0);if(i>0){var gp=byH[i].time-byH[i-1].time;gaps.push(gp>0?gp:0)}}
  spark('dline','darea',diffs);
  if(gaps.length){spark('btline','btarea',gaps);var avg=gaps.reduce(function(a,c){return a+c},0)/gaps.length;t('mblk',fgap(avg));}
  t('mdiff',fd(diffs[diffs.length-1]));
  // recent blocks table
  var rows=b.slice().sort(function(x,y){return y.height-x.height}).slice(0,12).map(function(x){return '<tr><td>#'+x.height+'</td><td>'+(x.ntx||0)+'</td><td>'+age(x.time)+'</td></tr>'}).join('');
  var tb=g('blkrows');if(tb)tb.innerHTML=rows||'<tr><td class=empty colspan=3>no blocks</td></tr>';
}
// ── Miners (live shares from the stratum proxy) ──
function shortWorker(w){w=String(w||'');if(w.length>18)return w.slice(0,6)+'\u2026'+w.slice(-4);return w||'rig'}
function renderShareBars(feed){var el=g('sharebars');if(!el)return;var a=(feed||[]).slice().reverse();if(!a.length){el.innerHTML='';return}
  var mx=0;a.forEach(function(f){var l=f.diff>0?Math.log(f.diff):0;if(l>mx)mx=l});if(mx<=0)mx=1;
  el.innerHTML=a.map(function(f){var l=f.diff>0?Math.log(f.diff):0;var h=f.accepted?Math.max(6,Math.round(l/mx*100)):8;var c=f.accepted?'var(--ph)':'var(--warn)';return '<div class=sbar style="height:'+h+'%;background:'+c+'" title="'+esc(shortWorker(f.worker))+' \u00b7 '+(f.diff>0?fd(f.diff):'rejected')+'"></div>'}).join('')}
function renderShareFeed(feed){var el=g('sharefeed');if(!el)return;var a=feed||[];if(!a.length){el.innerHTML='<div class=empty style="padding:14px">waiting for shares\u2026</div>';return}
  el.innerHTML=a.slice(0,18).map(function(f){var c=f.accepted?'var(--ph)':'var(--warn)';return '<div class=sfrow><span class=sfw>'+esc(shortWorker(f.worker))+'</span><span class=sfd style="color:'+c+'">'+(f.diff>0?fd(f.diff):'rej')+'</span><span class=sfa>'+age(Math.floor(f.ts/1000))+'</span></div>'}).join('')}
function renderWorkers(ws){var el=g('wkrrows');if(!el)return;ws=(ws||[]).slice();
  if(!ws.length){el.innerHTML='<tr><td class=empty colspan=9>waiting for miners\u2026</td></tr>';return}
  var k=SHARESORT.key,dir=SHARESORT.dir;
  ws.sort(function(a,b){var x=a[k],y=b[k];if(typeof x==='string'||typeof y==='string')return dir*String(x==null?'':x).localeCompare(String(y==null?'':y));return dir*((x||0)-(y||0))});
  el.innerHTML=ws.map(function(w){return '<tr><td>'+esc(shortWorker(w.name))+' <span style="color:var(--dim);font-size:11px">#'+w.id+'</span></td>'
    +'<td>'+fh(w.hr5m)+'</td><td>'+fh(w.hr10m)+'</td><td>'+fh(w.hr1h)+'</td><td>'+fh(w.hr24h)+'</td>'
    +'<td style="color:var(--ph)">'+fn(w.acc)+'</td><td style="color:'+(w.rej>0?'var(--warn)':'var(--dim)')+'">'+fn(w.rej)+'</td>'
    +'<td>'+(w.bestDiff24h>0?fd(w.bestDiff24h):'\u2014')+'</td><td>'+(w.bestDiff>0?fd(w.bestDiff):'\u2014')+'</td></tr>'}).join('')}
function sortWorkers(key){if(SHARESORT.key===key)SHARESORT.dir*=-1;else{SHARESORT.key=key;SHARESORT.dir=-1}if(LASTSHARES)renderWorkers(LASTSHARES.workers)}
async function tickShares(){var d;try{d=await (await fetch('api/shares',{cache:'no-store'})).json()}catch(e){return}
  if(!d)return;LASTSHARES=d;
  t('mson',fn(d.miners));t('msons','accepted '+fn(d.accepted)+' \u00b7 rejected '+fn(d.rejected));
  t('mphr',fh(d.poolHashrate));
  var eta=(NETDIFF>0&&d.poolHashrate>0)?(NETDIFF*4294967296/d.poolHashrate):0;
  t('meta',eta>0?('~'+fgap(eta)+' to a block'):'point a miner to start');
  t('mbest',d.bestDiff>0?fd(d.bestDiff):'\u2014');t('mbests','24h best '+(d.bestDiff24h>0?fd(d.bestDiff24h):'\u2014'));
  var fe=d.feed||[];t('sharerate',fe.length?(fn(d.accepted)+' accepted \u00b7 '+fn(d.rejected)+' rejected'):'waiting');
  renderShareBars(fe);renderShareFeed(fe);renderWorkers(d.workers);}

// ── Leaderboard reporting + public profile ──
var PROFILE_LOADED=false;
function renderReport(rep){if(!rep)return;var ok=rep.on&&rep.lastStatus===200;var rs=g('repstat');
  if(rs){rs.textContent=ok?'reporting':(rep.on?'connecting':'off');rs.className='pill '+(ok?'ok':'wait')}
  var rm=g('repmsg');if(rm)rm.textContent=ok?'Reporting to the XBTC leaderboard \u2014 your miners show up there within a minute.':(rep.on?'Connecting to the leaderboard \u2014 your node registers itself automatically; miners appear within a minute of mining.':'Reporting is off on this node.')}
function fillProfile(p){if(PROFILE_LOADED||!p)return;PROFILE_LOADED=true;if(g('pfName'))g('pfName').value=p.display_name||'';if(g('pfYt'))g('pfYt').value=p.youtube||'';if(g('pfX'))g('pfX').value=p.x||'';if(g('pfDc'))g('pfDc').value=p.discord||''}
function setupProfile(){var b=g('pfSave');if(!b)return;b.addEventListener('click',function(){b.disabled=true;b.textContent='Saving\u2026';
  fetch('profile',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({display_name:(g('pfName')||{}).value||'',youtube:(g('pfYt')||{}).value||'',x:(g('pfX')||{}).value||'',discord:(g('pfDc')||{}).value||''})}).then(function(r){return r.json()}).then(function(res){b.disabled=false;b.textContent='Save profile';var m=g('pfMsg');if(m)m.textContent=(res&&res.ok)?'Saved \u2014 your profile appears on the leaderboard within a minute.':'Could not save.';setTimeout(function(){if(m)m.textContent=''},4000)}).catch(function(){b.disabled=false;b.textContent='Save profile';var m=g('pfMsg');if(m)m.textContent='Could not save.'})})}

// ── Wallet: maturation + send ──
function renderMaturation(list,mat){var el=g('matrows');if(!el)return;list=list||[];mat=mat||100;
  if(!list.length){el.innerHTML='<tr><td class=empty colspan=4>no maturing coins</td></tr>';return}
  el.innerHTML=list.map(function(c){var conf=c.conf||0;var left=Math.max(0,mat-conf);var pct=Math.min(100,Math.max(2,Math.round(conf/mat*100)));
    var eta=left>0?('~'+left+' block'+(left===1?'':'s')):'ready';
    return '<tr><td>#'+(c.height||'\u2014')+'</td><td>'+fx(c.amount)+' XBTC</td><td style="color:'+(left>0?'var(--ph)':'var(--ph2)')+'">'+eta+'</td>'
      +'<td><div style="display:flex;align-items:center;gap:8px"><div style="flex:1;height:7px;border-radius:4px;background:rgba(255,255,255,.08);overflow:hidden"><div style="height:100%;width:'+pct+'%;background:var(--ph);border-radius:4px"></div></div><span style="color:var(--dim);font-size:11px;width:58px;text-align:right">'+conf+' / '+mat+'</span></div></td></tr>'}).join('')}
function reviewSend(){var addr=((g('sendAddr')||{}).value||'').trim(),amt=parseFloat((g('sendAmt')||{}).value);t('sendMsg','');
  if(!addr){t('sendMsg','Enter a recipient address.');return}
  if(!SEND_MAX&&!(amt>0)){t('sendMsg','Enter an amount greater than 0.');return}
  if(!SEND_MAX&&amt>LASTAVAIL){t('sendMsg','That is more than your available balance ('+fx(LASTAVAIL)+' XBTC). Maturing coins cannot be sent yet.');return}
  var shown=SEND_MAX?('your full available balance ('+fx(LASTAVAIL)+' XBTC, less a small fee)'):(fx(amt)+' XBTC');
  SEND_PENDING={address:addr,amount:amt,max:SEND_MAX};
  t('sendConfirmTxt','Send '+shown+' to '+addr+' ? This broadcasts an on-chain transaction and cannot be undone.');
  var c=g('sendConfirm');if(c)c.style.display='';}
function doSend(){if(!SEND_PENDING)return;var b=g('sendGo');if(b){b.disabled=true;b.textContent='Sending\u2026'}
  fetch('send',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(SEND_PENDING)}).then(function(r){return r.json()}).then(function(res){
    if(b){b.disabled=false;b.textContent='Confirm send \u2014 cannot be undone'}var c=g('sendConfirm');if(c)c.style.display='none';SEND_PENDING=null;SEND_MAX=false;
    if(res.error){t('sendMsg',res.error);return}
    t('sendMsg','Sent \u2713  txid '+res.txid);var a=g('sendAmt');if(a)a.value='';var ad=g('sendAddr');if(ad)ad.value='';
  }).catch(function(){if(b){b.disabled=false;b.textContent='Confirm send \u2014 cannot be undone'}t('sendMsg','Send failed \u2014 try again.')})}
function setupSend(){var mx=g('sendMaxBtn');if(mx)mx.addEventListener('click',function(){var a=g('sendAmt');if(a)a.value=fx(LASTAVAIL);SEND_MAX=true});
  var am=g('sendAmt');if(am)am.addEventListener('input',function(){SEND_MAX=false});
  var sb=g('sendBtn');if(sb)sb.addEventListener('click',reviewSend);
  var sc=g('sendCancel');if(sc)sc.addEventListener('click',function(){var c=g('sendConfirm');if(c)c.style.display='none';SEND_PENDING=null});
  var sg=g('sendGo');if(sg)sg.addEventListener('click',doSend);}

// ── MRR rent-to-mine ──
var MRRCONN=false,MRRBAL=null,SIZED=null,PLAN=null;
function mrrStatus(){fetch('mrr/status',{cache:'no-store'}).then(function(r){return r.json()}).then(function(s){var st=g('mrrstat');if(!st)return;
  if(s.connected){MRRCONN=true;st.textContent=s.authError?'auth error':'connected';st.className='pill '+(s.authError?'wait':'ok');
    if(g('mrrconn'))g('mrrconn').style.display='none';if(g('mrracct'))g('mrracct').style.display='';
    t('mrruser',s.username||(s.authError?s.authError:'\u2014'));
    MRRBAL=null;var bal='\u2014';if(s.balance){var bb=s.balance.BTC||s.balance.btc;if(bb!=null){var cv=(bb&&typeof bb==='object')?(bb.confirmed!=null?bb.confirmed:bb.balance):bb;if(cv!=null){bal=cv+' BTC';var nv=Number(cv);if(isFinite(nv))MRRBAL=nv}}}
    t('mrrbal',bal);t('mrrep',s.stratum||'not set \u2014 add it to rent');loadRentals();
  }else{MRRCONN=false;st.textContent='not connected';st.className='pill wait';if(g('mrrconn'))g('mrrconn').style.display='';if(g('mrracct'))g('mrracct').style.display='none';}
}).catch(function(){})}
function mrrConnect(){var k=((g('mrrkey')||{}).value||'').trim(),s=((g('mrrsecret')||{}).value||'').trim(),ep=((g('mrrstratum')||{}).value||'').trim();if(!k||!s){t('mrrconnmsg','Enter your API key and secret.');return}
  var btn=g('mrrconnect');if(btn){btn.disabled=true;btn.textContent='Connecting\u2026'}
  fetch('mrr/connect',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({key:k,secret:s,stratum:ep,worker:mrrFullWorker()})}).then(function(r){return r.json()}).then(function(res){if(btn){btn.disabled=false;btn.textContent='Connect MiningRigRentals'}
    if(res.error){t('mrrconnmsg','Connection failed: '+res.error);return}t('mrrconnmsg','');mrrStatus();
  }).catch(function(){if(btn){btn.disabled=false;btn.textContent='Connect MiningRigRentals'}t('mrrconnmsg','Connection failed.')})}
function mrrDisconnect(){fetch('mrr/disconnect',{method:'POST'}).then(function(){mrrStatus()}).catch(function(){})}
function mrrFullWorker(){var a=((g('mrraddr')||{}).value||'').trim(),w=((g('mrrworker')||{}).value||'').trim();return w?(a?a+'.'+w:w):a}
function mrrWorkerSave(){var b=g('mrrworkersave');if(b){b.disabled=true;b.textContent='Saving\u2026'}fetch('mrr/worker',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({worker:mrrFullWorker()})}).then(function(r){return r.json()}).then(function(){if(b){b.disabled=false;b.textContent='Saved';setTimeout(function(){b.textContent='Save'},1500)}}).catch(function(){if(b){b.disabled=false;b.textContent='Save'}})}
function calc(){
  var t2=(parseFloat((g('cDur')||{}).value)||0)*parseFloat((g('cDurU')||{}).value||1);
  var D=parseFloat((g('cDiff')||{}).value)||0;
  var p=parseFloat((g('cProb')||{}).value)||0.9;
  if(t2<=0||D<=0||!(p>0&&p<1)){t('cVerdict','Set a target chance and a duration to size the rental.');t('oHr','\u2014');SIZED=null;t('oNote','\u2014');return}
  var Hneed=-Math.log(1-p)*D*4294967296/t2,ph=Hneed/1e15;
  t('oHr',fh(Hneed));
  var cv=g('cVerdict');if(cv)cv.innerHTML='For a <b>'+Math.round(p*100)+'%</b> shot at a block within <b>'+fgap(t2)+'</b>, rent about <b>'+fh(Hneed)+'</b>.';
  SIZED={ph:ph,hours:t2/3600,prob:p};
  var note='The plan finds Blake2b/Sia rigs and points them at your gateway. Any block pays your node wallet.';
  if(t2>0&&t2<10800)note='MiningRigRentals\u2019 minimum rental is 3 hours \u2014 set at least 3h or the plan finds no rigs. '+note;
  t('oNote',note);
}
function getPlan(){
  if(!MRRCONN){t('oNote','Connect your MiningRigRentals account above first.');var cn=g('mrrconnect');if(cn&&cn.scrollIntoView)cn.scrollIntoView({behavior:'smooth',block:'center'});return}
  if(!SIZED||!(SIZED.ph>0)||!(SIZED.hours>0)){t('oNote','Set a target chance and a duration first.');return}
  var one=g('onerent');if(one)one.style.display='';if(g('planout'))g('planout').style.display='';if(g('rentresult'))g('rentresult').style.display='none';t('planmsg','Finding rigs\u2026');
  fetch('mrr/quote',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ph:SIZED.ph,hours:SIZED.hours,regions:[]})}).then(function(r){return r.json()}).then(function(q){
    if(q.error){t('planmsg','Quote failed: '+q.error);PLAN=null;return}
    PLAN={rigIds:(q.rigs||[]).map(function(r){return r.id}),hours:q.hours};
    t('plrigs',(q.rigs||[]).length+' rig'+((q.rigs||[]).length===1?'':'s'));t('plth',fh(q.gotTh*1e12));t('plhours',fgap(q.hours*3600));t('plcost',Number(q.totalBtc||0).toFixed(6)+' BTC');
    var E=(q.gotTh*1e12*q.hours*3600)/((parseFloat((g('cDiff')||{}).value)||1)*4294967296),P=1-Math.exp(-E);
    t('plprob','~'+(P>=0.995?'99+':Math.round(P*100))+'%'+(E>=1.3?' ('+E.toFixed(1)+' blocks)':''));
    if(!q.rigs||!q.rigs.length)t('planmsg',q.minHours?('No rigs under '+q.minHours+'h \u2014 raise the duration.'):'No matching rigs available right now \u2014 try a longer duration.');
    else t('planmsg',q.enough?'Covers your target. Confirm below places the rental and charges your MRR BTC balance.':'Only '+fh(q.gotTh*1e12)+' available right now \u2014 a partial fill. Confirm to rent it, or raise the duration.');
  }).catch(function(){t('planmsg','Quote failed.');PLAN=null})}
function doRent(){if(!PLAN||!PLAN.rigIds.length){t('planmsg','No rigs to rent \u2014 get a plan first.');return}var b=g('confirmbtn');if(b){b.disabled=true;b.textContent='Placing\u2026'}
  fetch('mrr/rent',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({rigIds:PLAN.rigIds,hours:PLAN.hours,worker:mrrFullWorker()})}).then(function(r){return r.json()}).then(function(res){if(b){b.disabled=false;b.textContent='Confirm & rent \u2014 spends your BTC'}var rr=g('rentresult');if(rr)rr.style.display='';
    if(res.error){if(rr)rr.innerHTML='<p class=hint style="color:var(--warn)">Rent failed: '+esc(res.error)+'</p>';return}
    if(rr)rr.innerHTML='<p class=hint style="color:var(--ph)">Placed '+res.placed+' rental'+(res.placed===1?'':'s')+'. The rented hashrate connects to your gateway; any block pays your node wallet.</p>';mrrStatus();
  }).catch(function(){if(b){b.disabled=false;b.textContent='Confirm & rent \u2014 spends your BTC'}var rr=g('rentresult');if(rr){rr.style.display='';rr.innerHTML='<p class=hint style="color:var(--warn)">Rent request failed.</p>'}})}
function fmtLeft(u){if(!u)return '\u2014';var s=u-Date.now()/1000;if(s<=0)return 'ending';var h=Math.floor(s/3600),m=Math.floor((s%3600)/60);return h>0?h+'h '+m+'m':m+'m'}
function loadRentals(){fetch('mrr/rentals',{cache:'no-store'}).then(function(r){return r.json()}).then(function(d){var box=g('rentalsrows'),pan=g('rentalspanel');if(!box)return;var list=d.rentals||[];if(!list.length){box.innerHTML='<p class=hint style="margin:0">No active rentals.</p>';t('rentalssum','none active');if(pan)pan.style.display=MRRCONN?'':'none';return}if(pan)pan.style.display='';var tot=0;list.forEach(function(r){tot+=r.avgTh||0});t('rentalssum',list.length+' rental'+(list.length===1?'':'s')+' \u00b7 '+fh(tot*1e12)+' now');box.innerHTML=list.map(function(r){var pct=Math.round(r.percent||0),live=pct>=50,col=live?'var(--ph)':(pct>=15?'var(--warn)':'#ff5a5a');return '<div style="padding:8px 0;border-top:1px solid var(--grid)"><div style="display:flex;justify-content:space-between"><span class=k><span style="display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:7px;background:'+(live?'var(--ph)':'#4a4a4a')+'"></span>'+esc(r.name)+'</span><span style="color:'+col+'">'+pct+'% of hired</span></div><div style="display:flex;justify-content:space-between;font-size:11px;color:var(--dim);margin-top:2px"><span>'+fh((r.avgTh||0)*1e12)+' now \u00b7 '+esc(r.status||'active')+'</span><span>ends in '+fmtLeft(r.endUnix)+'</span></div></div>'}).join('')}).catch(function(){})}
function setupMrr(){var a=g('mrrconnect');if(a)a.addEventListener('click',mrrConnect);var b=g('mrrdisc');if(b)b.addEventListener('click',mrrDisconnect);var ws=g('mrrworkersave');if(ws)ws.addEventListener('click',mrrWorkerSave);var rb=g('rentbtn');if(rb)rb.addEventListener('click',getPlan);var cb=g('confirmbtn');if(cb)cb.addEventListener('click',doRent);['cProb','cDur','cDurU','cDiff'].forEach(function(id){var e=g(id);if(e){e.addEventListener('input',calc);e.addEventListener('change',calc)}});mrrStatus();setInterval(mrrStatus,30000)}
function bindCopy(id,getval){var b=g(id);if(!b)return;b.addEventListener('click',function(){var v=getval();if(!v)return;navigator.clipboard.writeText(v);var o=b.textContent;b.textContent='Copied';setTimeout(function(){b.textContent=o},1500)})}
window.addEventListener('DOMContentLoaded',function(){
  setupNav();setupMrr();setupProfile();setupSend();
  bindCopy('copyaddr',function(){return ADDR});
  bindCopy('copystratum',function(){return g('stratumval').textContent});
  var bb=g('backupbtn');if(bb)bb.addEventListener('click',function(){if(!confirm('This downloads your wallet private keys (the seed). Save the file somewhere safe and offline, and never share it. Continue?'))return;window.location='backup'});
  tick();tickPeers();tickBlocks();tickShares();
  setInterval(tick,4000);setInterval(tickPeers,20000);setInterval(tickBlocks,15000);setInterval(tickShares,5000);
})
`

const SEC = {
  overview: `<section class="section on" id=sec-overview><div class=sectitle>Overview</div><div class=sub>Full node \u00b7 solo mining \u00b7 wallet</div>
    <div class=grid>
      ${['Block height|ovheight','Sync|ovsync','Difficulty|ovdiff','Network hashrate|ovnethr'].map(x=>{const [k,id]=x.split('|');return `<div class=card><div class=k>${k}</div><div class=v id=${id}>\u2014</div></div>`}).join('')}
    </div>
    <h2>Solo mining</h2>
    <div class=mgrid>
      <div class=card><div class=k>Your miners</div><div class=v id=ovworkers>\u2014</div><div class=vs id=ovworkerss>\u2014</div></div>
      <div class=card><div class=k>Your hashrate</div><div class=v id=ovmhr>\u2014</div><div class=vs>live, on your gateway</div></div>
      <div class="card" style="border-color:rgba(247,179,43,.5)"><div class=k>Blocks found</div><div class=v id=ovblocks style="color:var(--ph)">\u2014</div><div class=vs id=ovblockss>50 XBTC each \u2192 your wallet</div></div>
    </div>
    <a href="https://renttomine.com/?src=xbtc-node" target=_blank rel="noopener" style="display:block;text-decoration:none;margin:22px 0 0;padding:15px 17px;border-radius:12px;border:1px solid rgba(77,163,255,.5);background:linear-gradient(90deg,rgba(77,163,255,.14),transparent)">
      <div style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--ph2)">RentToMine \u00b7 live</div>
      <div style="font-weight:700;font-size:15px;color:var(--txt);margin-top:3px">Does renting hashrate to mine beat buying the coin?</div>
      <div style="font-size:12px;color:var(--dim);margin-top:3px;line-height:1.5">Live MiningRigRentals &amp; Clore prices vs what the hardware actually mines \u2014 one honest ROI number per coin, refreshed every 5 minutes. <span style="color:var(--ph2)">See the live board \u2192</span></div>
    </a></section>`,

  miners: `<section class=section id=sec-miners><div class=sectitle>Miners</div><div class=sub>Live shares \u00b7 per-worker \u00b7 recorded by the stratum proxy</div>
    <div class=grid>
      <div class=card><div class=k>Miners online</div><div class=v id=mson>\u2014</div><div class=vs id=msons>\u2014</div></div>
      <div class=card><div class=k>Pool hashrate</div><div class=v id=mphr>\u2014</div><div class=vs id=meta>\u2014</div></div>
      <div class="card" style="border-color:rgba(247,179,43,.5)"><div class=k>Best share</div><div class=v id=mbest style="color:var(--ph)">\u2014</div><div class=vs id=mbests>24h best \u2014</div></div>
      <div class=card><div class=k>Blocks found</div><div class=v id=mblocks style="color:var(--ph)">\u2014</div><div class=vs>50 XBTC each</div></div>
    </div>
    <div class=panel>
      <div class=row style="border-bottom:1px solid var(--grid);padding-top:0"><span class=k>Live shares</span><span class=v id=sharerate style="color:var(--dim);font-weight:400">\u2014</span></div>
      <div class=sharebars id=sharebars></div>
      <div class=sharefeed id=sharefeed><div class=empty style="padding:14px">waiting for shares\u2026</div></div>
    </div>
    <h2>Workers</h2>
    <div class=tbl><table><thead><tr>
      <th onclick="sortWorkers('name')">Worker</th>
      <th onclick="sortWorkers('hr5m')">5m</th><th onclick="sortWorkers('hr10m')">10m</th><th onclick="sortWorkers('hr1h')">1h</th><th onclick="sortWorkers('hr24h')">24h</th>
      <th onclick="sortWorkers('acc')">Acc</th><th onclick="sortWorkers('rej')">Rej</th>
      <th onclick="sortWorkers('bestDiff24h')">Best 24h</th><th onclick="sortWorkers('bestDiff')">ATH</th>
    </tr></thead><tbody id=wkrrows><tr><td class=empty colspan=9>waiting for miners\u2026</td></tr></tbody></table></div>
    <div class=panel><div class=k>Point your miner here (Blake2b / Sia ASIC)</div>
      <div class=crow><code id=stratumval>stratum+tcp://${STRATUM_HINT}</code><button class=btn id=copystratum>Copy</button></div>
      <div class=kv><span class=kk>Worker / username</span><span class=vv><code>your XBTC address</code></span></div>
      <div class=kv><span class=kk>Password</span><span class=vv><code>x</code></span></div>
      <div class=hint>Every share flows through a local proxy that records each submit \u2014 so this shows true per-worker hashrate, accepted vs rejected, and best-share difficulty, just like the BCH pool. The gateway still does all the mining; a solved block pays the full <b>50 XBTC</b> to your node wallet.</div>
    </div></section>`,

  node: `<section class=section id=sec-node><div class=sectitle>Node</div>
    <div class=panel>
      <div class=herotop><div><div class=big id=peern>\u2014</div><div class=biglbl>Live connections</div></div>
        <div style="text-align:right"><div class=big id=peerio style="color:var(--ph2)">\u2014</div><div class=biglbl>Out / in</div></div></div>
      <div class=globe id=globe><div class=gloading id=gloading>mapping the network\u2026</div></div>
      <div class=legend><span><i style="background:#4da3ff;box-shadow:0 0 8px #4da3ff"></i>this node</span><span><i style="background:#f7b32b;box-shadow:0 0 7px rgba(247,179,43,.7)"></i>outbound peer</span><span><i style="background:#ff7a6b;box-shadow:0 0 7px rgba(255,122,107,.6)"></i>inbound peer</span></div>
      <div class=kv style="border-top:1px solid var(--grid)"><span class=kk>Node</span><span class="vv j-nodever">\u2014</span></div>
      <div class=kv><span class=kk>Peers mapped</span><span class=vv id=peerloc>\u2014</span></div>
    </div>
    <h2>Node stats</h2>
    <div class=grid>
      <div class=card><div class=k>Difficulty</div><div class=v id=ndiff>\u2014</div></div>
      <div class=card><div class=k>Network hashrate</div><div class=v id=nnethr>\u2014</div></div>
      <div class=card><div class=k>Mempool</div><div class=v id=nmem>\u2014</div><div class=vs>txs</div></div>
      <div class=card><div class=k>Chain size</div><div class=v id=nsize>\u2014</div><div class=vs>on disk</div></div>
    </div>
    <h2>Block chain</h2>
    <div class=panel>
      <div class=kv style="border-bottom:1px solid var(--grid)"><span class=kk>Latest blocks \u00b7 time between</span><span class=vv id=chainavg style="color:var(--dim)">\u2014</span></div>
      <div id=chain><div class=empty style="padding:14px">waiting for blocks\u2026</div></div>
      <p class=hint>Each gap is how long that block took to find. Target ~10 min \u2014 <b style="color:var(--ph)">gold</b> faster, <span style="color:var(--warn)">red</span> slower.</p>
    </div></section>`,

  rent: `<section class=section id=sec-rent><div class=sectitle>Rent to mine</div>
    <a href="https://renttomine.com/?src=xbtc-rent" target=_blank rel="noopener" style="display:block;text-decoration:none;margin:0 0 14px;padding:14px 16px;border-radius:12px;border:1px solid rgba(77,163,255,.5);background:linear-gradient(90deg,rgba(77,163,255,.14),transparent)">
      <div style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--ph2)">RentToMine \u00b7 live</div>
      <div style="font-weight:700;font-size:15px;color:var(--txt);margin-top:3px">Will renting beat buying the coin today?</div>
      <div style="font-size:12px;color:var(--dim);margin-top:3px;line-height:1.5">Before you rent: RentToMine scores live MiningRigRentals &amp; Clore prices against mining returns \u2014 one honest ROI number per coin. <span style="color:var(--ph2)">Check the live board \u2192</span></div>
    </a>
    <a href="https://hashrate.powermining.io/?ref=ER1RNPJS" target=_blank rel="noopener sponsored" style="display:block;text-decoration:none;margin:0 0 14px;padding:14px 16px;border-radius:12px;border:1px solid rgba(247,179,43,.5);background:linear-gradient(90deg,rgba(247,179,43,.14),transparent)">
      <div style="font-weight:700;font-size:15px;color:var(--txt)">10% off your first PowerMining rental</div>
      <div style="font-size:12px;color:var(--dim);margin-top:3px;line-height:1.4">Rent hashrate across multiple coins \u2014 come through here for 10% off your first order. <span style="color:var(--ph)">Claim 10% off \u2192</span></div>
    </a>
    <div class=panel>
      <div class=row><span class=k>MiningRigRentals</span><span id=mrrstat class="pill wait">not connected</span></div>
      <div id=mrrconn>
        <p class=hint style="margin:4px 0 12px">Connect your MiningRigRentals account to rent Blake2b/Sia hashrate and point it at this node in one click. Your API key stays on this box \u2014 never sent anywhere but MiningRigRentals.</p>
        <div class=calc>
          <label>API key<div class=inrow><input id=mrrkey type=text autocomplete=off spellcheck=false></div></label>
          <label>API secret<div class=inrow><input id=mrrsecret type=password autocomplete=off></div></label>
          <label style="grid-column:1/-1">Public stratum endpoint \u2014 where rented rigs connect<div class=inrow><input id=mrrstratum type=text autocomplete=off spellcheck=false placeholder="your-public-ip-or-domain:23337"></div></label>
        </div>
        <button class=btn id=mrrconnect type=button>Connect MiningRigRentals</button>
        <p class=hint id=mrrconnmsg style="margin-top:10px"></p>
      </div>
      <div id=mrracct style="display:none">
        <div class=row><span class=k>Account</span><span class=v id=mrruser>\u2014</span></div>
        <div class=row><span class=k>BTC balance</span><span class=v id=mrrbal>\u2014</span></div>
        <div class=row><span class=k>Rigs connect to</span><span class=v id=mrrep>\u2014</span></div>
        <label style="display:block;margin:10px 0 2px;color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.08em">XBTC payout address</label>
        <input id=mrraddr class=pfin type=text autocomplete=off spellcheck=false placeholder="1\u2026 (blank = node wallet)" value="">
        <label style="display:block;margin:10px 0 2px;color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.08em">Worker name \u2014 optional label</label>
        <div class=inrow style="margin-top:4px"><input id=mrrworker class=pfin type=text autocomplete=off spellcheck=false placeholder="e.g. RayYork_MRR" value=""><button class=btn id=mrrworkersave type=button style="white-space:nowrap">Save</button></div>
        <p class=hint style="margin:4px 0 12px;font-size:11px">A found block pays to the <b>XBTC address</b> \u2014 blank uses your node wallet. The worker name is just a label. Rented rigs connect as <b>address.worker</b>.</p>
        <button class=btn id=mrrdisc type=button style="border-color:var(--warn);color:var(--warn);text-shadow:none">Disconnect</button>
      </div>
    </div>
    <div class=panel>
      <div class=row><span class=k>Size a rental</span><span class=v style="color:var(--dim);font-weight:400">odds or budget</span></div>
      <p class=hint style="margin:4px 0 10px">Pick how sure you want to be and how long you'll run it \u2014 we size the rental to live XBTC difficulty and find Blake2b/Sia rigs, cheapest first.</p>
      <div class=calc>
        <label id=lblProb>Chance of a block<div class=inrow><select id=cProb><option value="0.5">50% \u2014 coin flip</option><option value="0.6321">63%</option><option value="0.9" selected>90% \u2014 high</option><option value="0.95">95%</option><option value="0.99">99%</option></select></div></label>
        <label>Run it for<div class=inrow><input id=cDur type=number min=0 step=any value=3><select id=cDurU><option value="60">minutes</option><option value="3600" selected>hours</option><option value="86400">days</option></select></div></label>
        <label style="grid-column:1/-1">Network difficulty<div class=inrow><input id=cDiff type=number min=0 step=any></div></label>
      </div>
      <div class=verdict id=cVerdict>\u2014</div>
      <div class=row><span class=k>Hashrate to rent</span><span class=v id=oHr>\u2014</span></div>
      <div class=row><span class=k>A block pays</span><span class=v id=oPrize>${REWARD} XBTC</span></div>
      <button class=btn id=rentbtn type=button style="margin-top:12px">Get rental plan \u2192</button>
      <p class=hint id=oNote style="margin-top:10px">\u2014</p>
    </div>
    <div class=panel id=onerent style="display:none">
      <div class=row><span class=k>Rental plan</span><span class=v style="color:var(--dim);font-weight:400">sized from your target</span></div>
      <div id=planout style="display:none;margin-top:4px">
        <div class=row><span class=k>Rigs</span><span class=v id=plrigs>\u2014</span></div>
        <div class=row><span class=k>Total hashrate</span><span class=v id=plth>\u2014</span></div>
        <div class=row><span class=k>Duration</span><span class=v id=plhours>\u2014</span></div>
        <div class=row><span class=k>Total cost</span><span class=v id=plcost>\u2014</span></div>
        <div class=row><span class=k>Chance of a block</span><span class=v id=plprob style="color:var(--ph)">\u2014</span></div>
        <p class=hint id=planmsg style="margin:10px 0"></p>
        <button class=btn id=confirmbtn type=button style="border-color:var(--warn);color:var(--warn);text-shadow:none">Confirm &amp; rent \u2014 spends your BTC</button>
      </div>
      <div id=rentresult style="display:none;margin-top:4px"></div>
    </div>
    <div class=panel id=rentalspanel style="display:none">
      <div class=row><span class=k>Your rented miners</span><span class=v id=rentalssum style="color:var(--dim);font-weight:400">\u2014</span></div>
      <div id=rentalsrows style="margin-top:6px"><p class=hint style="margin:0">No active rentals.</p></div>
    </div></section>`,

  network: `<section class=section id=sec-network><div class=sectitle>Network</div>
    <div class=panel><div class=herotop><div><div class=big id=mblk style="color:var(--warn)">\u2014</div><div class=biglbl>Block time \u00b7 recent</div></div><div style="text-align:right"><div class=biglbl>target 10:00</div></div></div>
      <svg class=graph id=btgraph viewBox="0 0 640 120" preserveAspectRatio=none><defs><linearGradient id=btfill x1=0 y1=0 x2=0 y2=1><stop offset=0 stop-color="#ff7a6b" stop-opacity=.18></stop><stop offset=1 stop-color="#ff7a6b" stop-opacity=0></stop></linearGradient></defs><path id=btarea fill="url(#btfill)"></path><path id=btline fill=none stroke="#f7b32b" stroke-width=1.7 stroke-linejoin=round></path></svg>
      <p class=hint>How long recent blocks took to find.</p></div>
    <div class=panel><div class=herotop><div><div class=big id=mdiff>\u2014</div><div class=biglbl>Difficulty</div></div></div>
      <svg class=graph id=dgraph viewBox="0 0 640 120" preserveAspectRatio=none><defs><linearGradient id=dfill x1=0 y1=0 x2=0 y2=1><stop offset=0 stop-color="#f7b32b" stop-opacity=.3></stop><stop offset=1 stop-color="#f7b32b" stop-opacity=0></stop></linearGradient></defs><path id=darea fill="url(#dfill)"></path><path id=dline fill=none stroke="#f7b32b" stroke-width=1.6 stroke-linejoin=round></path></svg></div>
    <h2>Recent blocks</h2>
    <div class=tbl><table><thead><tr><th>Height</th><th>Txs</th><th>Age</th></tr></thead><tbody id=blkrows><tr><td class=empty colspan=3>loading\u2026</td></tr></tbody></table></div></section>`,

  leaderboard: `<section class=section id=sec-leaderboard><div class=sectitle>Leaderboard</div><div class=sub>Report this node to the public XBTC leaderboard</div>
    <a href="${LEADERBOARD_URL}" target=_blank rel=noopener style="display:block;text-decoration:none;margin:2px 0 14px;padding:14px 16px;border-radius:12px;border:1px solid rgba(247,179,43,.5);background:linear-gradient(90deg,rgba(247,179,43,.14),transparent)">
      <div style="font-weight:700;font-size:15px;color:var(--txt)">\u{1F3C6} Live XBTC leaderboard \u2014 see where you rank</div>
      <div style="font-size:12px;color:var(--dim);margin-top:3px;line-height:1.4">Every node reports its miners, best shares and blocks found. <span style="color:var(--ph)">Open the leaderboard \u2192</span></div>
    </a>
    <div class=panel>
      <div class=row><span class=k>Reporting</span><span id=repstat class="pill wait">\u2014</span></div>
      <p class=hint id=repmsg style="margin:4px 0 0">\u2014</p>
    </div>
    <h2>Public profile</h2>
    <div class=panel>
      <p class=hint style="margin:2px 0 12px">Add your creator handles so your miners show on the leaderboard as <b>you</b>, not just a wallet address.</p>
      <label style="display:block;margin:4px 0 2px;color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.08em">Display name</label>
      <input id=pfName class=pfin type=text autocomplete=off spellcheck=false placeholder="e.g. Ray York" maxlength=40 value="">
      <label style="display:block;margin:10px 0 2px;color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.08em">YouTube</label>
      <input id=pfYt class=pfin type=text autocomplete=off spellcheck=false placeholder="@handle or channel link" value="">
      <label style="display:block;margin:10px 0 2px;color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.08em">X (Twitter)</label>
      <input id=pfX class=pfin type=text autocomplete=off spellcheck=false placeholder="@handle" value="">
      <label style="display:block;margin:10px 0 2px;color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.08em">Discord</label>
      <input id=pfDc class=pfin type=text autocomplete=off spellcheck=false placeholder="username or invite link" value="">
      <button class=btn id=pfSave type=button style="margin-top:14px">Save profile</button>
      <p class=hint id=pfMsg style="margin-top:8px"></p>
    </div></section>`,

  wallet: `<section class=section id=sec-wallet><div class=sectitle>Wallet</div><div class=sub>Your XBTC wallet \u2014 held on this node</div>
    <div class=mgrid>
      <div class=card><div class=k>Available</div><div class=v id=wavail>\u2014</div><div class=vs>spendable now</div></div>
      <div class="card" style="border-color:rgba(247,179,43,.5)"><div class=k>Maturing</div><div class=v id=wmat style="color:var(--ph)">\u2014</div><div class=vs id=wmatsub>from mined blocks</div></div>
      <div class=card><div class=k>Total</div><div class=v id=wtotal>\u2014</div><div class=vs>available + maturing</div></div>
    </div>
    <div class=panel id=wallet style="display:none">
      <div class=k>Your XBTC address</div>
      <div class=crow style="margin-top:8px"><code id=waddr>\u2014</code><button class=btn id=copyaddr>Copy</button></div>
    </div>
    <h2>Send XBTC</h2>
    <div class=panel>
      <label style="display:block;margin:2px 0 2px;color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.08em">Recipient address</label>
      <input id=sendAddr class=pfin type=text autocomplete=off spellcheck=false placeholder="1\u2026 XBTC address">
      <label style="display:block;margin:12px 0 2px;color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.08em">Amount (XBTC)</label>
      <div class=inrow><input id=sendAmt class=pfin type=number min=0 step=any placeholder="0.00"><button class=btn id=sendMaxBtn type=button style="white-space:nowrap">Max</button></div>
      <div class=vs id=sendAvail style="margin-top:6px">\u2014</div>
      <button class=btn id=sendBtn type=button style="margin-top:14px;border-color:var(--warn);color:var(--warn);text-shadow:none">Review &amp; send \u2192</button>
      <div id=sendConfirm style="display:none;margin-top:12px;padding:13px 15px;border:1px solid var(--warn);border-radius:10px;background:linear-gradient(180deg,rgba(255,122,107,.09),transparent)">
        <div class=hint id=sendConfirmTxt style="margin:0 0 10px;color:var(--txt);word-break:break-all"></div>
        <button class=btn id=sendGo type=button style="border-color:var(--warn);color:var(--warn);text-shadow:none">Confirm send \u2014 cannot be undone</button>
        <button class=btn id=sendCancel type=button style="margin-left:8px">Cancel</button>
      </div>
      <p class=hint id=sendMsg style="margin-top:10px;word-break:break-all"></p>
    </div>
    <h2>Maturing coins</h2>
    <div class=panel>
      <p class=hint style="margin:2px 0 10px">Each mined block pays 50 XBTC, spendable after ${COINBASE_MATURITY} confirmations. Newest first.</p>
      <div class=tbl><table><thead><tr><th>Block</th><th>Amount</th><th>Matures in</th><th style="width:40%">Confirmations</th></tr></thead><tbody id=matrows><tr><td class=empty colspan=4>no maturing coins</td></tr></tbody></table></div>
    </div>
    <div class=panel>
      <div class=crow><button class="btn blue" id=backupbtn>Download wallet backup</button></div>
      <div class=warnbox>Hot wallet on your Umbrel. Mining rewards pay here. Back it up and keep the file offline \u2014 anyone with it controls the coins. Move large balances to cold storage.</div>
    </div></section>`,
}

const PAGE = `<!doctype html><html lang=en><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>XBTC Node</title><meta name="theme-color" content="#0a0f1e">
<style>
:root{--bg:#0a0f1e;--grid:rgba(247,179,43,.08);--line:rgba(247,179,43,.22);--ph:#f7b32b;--ph2:#4da3ff;--dim:#7c89ad;--txt:#e9eefb;--warn:#ff7a6b}
*{box-sizing:border-box}
body{margin:0;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;min-height:100vh;color:var(--txt);background:radial-gradient(1200px 600px at 82% -12%,rgba(77,163,255,.10),transparent 60%),radial-gradient(900px 520px at 8% 112%,rgba(247,179,43,.09),transparent 60%),var(--bg);background-attachment:fixed}
.app{display:flex;min-height:100vh}
.side{width:210px;flex:none;border-right:1px solid var(--line);padding:22px 14px;display:flex;flex-direction:column;gap:5px;position:sticky;top:0;height:100vh;background:linear-gradient(180deg,rgba(247,179,43,.05),transparent)}
.brand{display:flex;align-items:center;gap:12px;margin-bottom:18px;padding:0 4px}
.logo{width:40px;height:40px;flex:none;border-radius:11px;border:1px solid var(--line);display:flex;align-items:center;justify-content:center;background:radial-gradient(circle,rgba(247,179,43,.14),transparent 72%);color:var(--ph);font-weight:800;font-size:19px;text-shadow:0 0 14px rgba(247,179,43,.6)}
.bname{font-size:15px;letter-spacing:.11em;color:var(--ph);text-transform:uppercase;text-shadow:0 0 14px rgba(247,179,43,.4);line-height:1.15}
.bsub{color:var(--dim);font-size:9px;letter-spacing:.18em;text-transform:uppercase;margin-top:3px}
.nav{display:flex;flex-direction:column;gap:3px;margin-top:6px}
.navitem{appearance:none;background:none;border:1px solid transparent;border-radius:9px;color:var(--dim);font:inherit;font-size:13px;letter-spacing:.05em;text-align:left;padding:10px 13px;cursor:pointer;transition:.15s;text-transform:uppercase}
.navitem:hover{color:var(--txt);background:rgba(247,179,43,.06)}
.navitem.active{color:var(--ph);border-color:var(--line);background:linear-gradient(180deg,rgba(247,179,43,.14),rgba(247,179,43,.03))}
.sidefoot{margin-top:auto;padding:6px 4px}
.pill{border:1px solid var(--line);border-radius:999px;padding:4px 12px;font-size:12px;letter-spacing:.1em;text-transform:uppercase;white-space:nowrap;display:inline-flex;align-items:center}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:8px;background:var(--dim)}
.main{flex:1;min-width:0;max-width:1000px;padding:28px 30px 70px}
.section{display:none}.section.on{display:block}
.sectitle{font-size:18px;letter-spacing:.14em;color:var(--ph);text-transform:uppercase;text-shadow:0 0 14px rgba(247,179,43,.4);margin:0 0 4px}
.sub{color:var(--ph2);font-size:12px;letter-spacing:.05em;margin-bottom:14px}
h2{color:var(--ph2);font-size:12px;letter-spacing:.2em;text-transform:uppercase;margin:26px 0 10px;opacity:.9}
.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin:6px 0}
.mgrid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin:6px 0}
@media(max-width:820px){.grid{grid-template-columns:1fr 1fr}.mgrid{grid-template-columns:1fr}}
.card{border:1px solid var(--line);border-radius:12px;padding:15px 16px;background:linear-gradient(180deg,rgba(247,179,43,.05),transparent)}
.k{color:var(--dim);letter-spacing:.06em;font-size:11px;text-transform:uppercase}
.v{color:#fff;font-weight:700;font-size:21px;font-variant-numeric:tabular-nums;margin-top:5px}
.vs{color:var(--ph2);font-size:11px;margin-top:6px;letter-spacing:.03em}
.panel{border:1px solid var(--line);border-radius:12px;background:linear-gradient(180deg,rgba(247,179,43,.04),transparent);padding:16px 18px;margin:10px 0}
.herotop{display:flex;justify-content:space-between;align-items:flex-end}
.big{font-size:30px;color:#fff;font-weight:700;letter-spacing:.02em}
.biglbl{color:var(--dim);font-size:11px;letter-spacing:.14em;text-transform:uppercase;margin-top:3px}
.btn{display:inline-block;background:linear-gradient(180deg,rgba(247,179,43,.22),rgba(247,179,43,.06));border:1px solid var(--ph);color:var(--ph);border-radius:9px;padding:8px 14px;font:inherit;font-size:12px;letter-spacing:.05em;text-transform:uppercase;cursor:pointer;text-decoration:none;text-shadow:0 0 8px rgba(247,179,43,.4)}
.btn:hover{background:linear-gradient(180deg,rgba(247,179,43,.34),rgba(247,179,43,.1))}
.btn.blue{border-color:var(--ph2);color:var(--ph2);background:linear-gradient(180deg,rgba(77,163,255,.2),rgba(77,163,255,.05));text-shadow:none}
code{color:var(--ph2);word-break:break-all}
.crow{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:8px}
.warnbox{color:var(--warn);font-size:12px;margin-top:10px;line-height:1.6}
.hint{color:var(--dim);font-size:12px;line-height:1.7;margin-top:8px}
.kv{display:flex;justify-content:space-between;gap:10px;padding:9px 0;border-bottom:1px solid var(--grid);font-size:13px}
.kv:last-child{border-bottom:none}.kv .kk{color:var(--dim)}.kv .vv{color:#fff;font-variant-numeric:tabular-nums}
.globe{position:relative;width:100%;height:440px;margin:14px 0 6px}
.globe canvas{display:block;outline:none}
.gloading{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--dim);font-size:12px;letter-spacing:.14em;text-transform:uppercase;pointer-events:none}
.legend{display:flex;gap:18px;flex-wrap:wrap;font-size:11px;color:var(--dim);letter-spacing:.08em;padding:2px 2px 10px}
.legend span{display:inline-flex;align-items:center;gap:7px}.legend i{width:9px;height:9px;border-radius:50%;display:inline-block}
#chain{display:flex;align-items:center;overflow-x:auto;padding:18px 2px 14px}
.blk{flex:none;width:76px;text-align:center;border:1px solid var(--line);border-radius:10px;padding:10px 6px;background:linear-gradient(180deg,rgba(247,179,43,.08),transparent)}
.blk.tip{border-color:var(--ph);box-shadow:0 0 14px rgba(247,179,43,.35)}
.bh{color:#fff;font-weight:600;font-size:13px}.bt{color:var(--dim);font-size:10px;margin-top:3px}.ba{color:var(--ph2);font-size:10px;margin-top:4px}
.clink{flex:none;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;width:60px}
.clink .cline{width:100%;height:2px;border-radius:2px}.clink .clbl{font-size:10px;white-space:nowrap}
.clink.fast .cline{background:var(--ph)}.clink.fast .clbl{color:var(--ph)}
.clink.norm .cline{background:#4a7a9a}.clink.norm .clbl{color:var(--dim)}
.clink.slow .cline{background:var(--warn)}.clink.slow .clbl{color:var(--warn)}
.clink.vslow .cline{background:#ff5a5a}.clink.vslow .clbl{color:#ff5a5a}
.graph{width:100%;height:120px;display:block}
.sharebars{display:flex;align-items:flex-end;gap:2px;height:92px;margin:12px 0 10px;padding:0 1px}
.sbar{flex:1 1 0;min-width:2px;border-radius:2px 2px 0 0;opacity:.85;transition:height .3s ease}
.sharefeed{max-height:200px;overflow-y:auto;border-top:1px solid var(--grid)}
.sfrow{display:flex;justify-content:space-between;gap:10px;padding:6px 2px;border-bottom:1px solid var(--grid);font-size:12px}
.sfrow:last-child{border-bottom:none}
.sfw{color:var(--dim);flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sfd{font-variant-numeric:tabular-nums;font-weight:600}.sfa{color:var(--dim);width:46px;text-align:right;flex:none}
th[onclick]{cursor:pointer;user-select:none;white-space:nowrap}th[onclick]:hover{color:var(--ph)}
.tbl{width:100%;overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;color:var(--dim);font-weight:500;letter-spacing:.05em;padding:8px;border-bottom:1px solid var(--line);font-size:11px;text-transform:uppercase}
td{padding:9px 8px;border-bottom:1px solid var(--grid);font-variant-numeric:tabular-nums}
.empty{text-align:center;color:var(--dim);padding:16px}
.row{display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid var(--grid);font-size:13px}
.row:last-child{border-bottom:none}.row .k{color:var(--dim)}.row .v{color:#fff;font-size:14px;font-weight:600;margin:0}
.pill.ok{color:var(--ph);border-color:var(--ph)}.pill.wait{color:var(--warn);border-color:var(--warn)}
.calc{display:grid;grid-template-columns:1fr 1fr;gap:12px 16px;margin:10px 0 6px}
@media(max-width:560px){.calc{grid-template-columns:1fr}}
.calc label{display:flex;flex-direction:column;gap:6px;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--dim)}
.inrow{display:flex;gap:6px}
.calc input,.calc select,.pfin{background:rgba(0,0,0,.35);border:1px solid var(--line);color:var(--txt);border-radius:8px;padding:9px 10px;font:inherit;font-size:14px;font-variant-numeric:tabular-nums;width:100%;min-width:0}
.calc input:focus,.calc select:focus,.pfin:focus{outline:none;border-color:var(--ph)}
.calc select{flex:0 0 auto;width:auto}
.verdict{margin:14px 0 4px;padding:13px 15px;border:1px solid var(--line);border-radius:10px;background:linear-gradient(180deg,rgba(247,179,43,.07),transparent);font-size:14px;line-height:1.55;color:#fff}
.verdict b{color:var(--ph)}
@media(max-width:760px){.app{flex-direction:column}.side{width:auto;height:auto;position:static;border-right:none;border-bottom:1px solid var(--line);flex-direction:row;flex-wrap:wrap;align-items:center;gap:8px;padding:12px 14px}.brand{margin:0 10px 0 0}.nav{flex-direction:row;flex-wrap:wrap}.sidefoot{margin:0 0 0 auto}.main{padding:20px 16px 60px}.grid{grid-template-columns:1fr 1fr}}
</style></head><body>
<div class=app>
<aside class=side>
  <div class=brand><div class=logo>X</div><div><div class=bname>XBTC</div><div class=bsub>Bitcoin Knots Cash</div></div></div>
  <nav class=nav>
    <button class="navitem active" data-sec=overview>Overview</button>
    <button class=navitem data-sec=miners>Miners</button>
    <button class=navitem data-sec=node>Node</button>
    <button class=navitem data-sec=rent>Rent to mine</button>
    <button class=navitem data-sec=network>Network</button>
    <button class=navitem data-sec=leaderboard>Leaderboard</button>
    <button class=navitem data-sec=wallet>Wallet</button>
  </nav>
  <div class=sidefoot><span class=pill><span class=dot id=dot></span><span id=statustxt>Connecting\u2026</span></span></div>
</aside>
<main class=main>
${SEC.overview}
${SEC.miners}
${SEC.node}
${SEC.rent}
${SEC.network}
${SEC.leaderboard}
${SEC.wallet}
<div style="color:var(--dim);font-size:11px;margin-top:26px;border-top:1px solid var(--grid);padding-top:14px;line-height:1.7">P2P 8555 \u00b7 RPC 8556 (internal) \u00b7 Stratum 23337. Node, gateway &amp; wallet all run on your Umbrel. Solo mining via a DATUM gateway, with a stratum proxy recording live per-worker shares.</div>
</main>
</div>
<script defer src="https://cdn.jsdelivr.net/npm/globe.gl@2.46.2/dist/globe.gl.min.js"></script>
<script defer src="https://cdn.jsdelivr.net/npm/topojson-client@3.1.0/dist/topojson-client.min.js"></script>
<script src="app.js"></script>
</body></html>`

const server = http.createServer(async (req, res) => {
  const path = (req.url || '/').split('?')[0]
  const json = (o) => { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)) }
  if (path === '/app.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' }); res.end(APP_JS); return }
  if (path === '/status.json') { return json(await snapshot()) }
  if (path === '/peers.json') { return json(await pullPeers()) }
  if (path === '/blocks.json') { return json(await pullBlocks(24)) }
  if (path === '/api/shares') { return json(await proxyShares()) }
  if (path === '/profile' && req.method === 'POST') { const b = await readBody(req); return json({ ok: true, profile: saveProfileObj(b || {}) }) }
  if (path === '/mrr/status') { return json(await mrrStatus()) }
  if (path === '/mrr/regions') { try { return json(await mrrRegions()) } catch (e) { return json({ regions: [] }) } }
  if (path === '/mrr/rentals') { const c = loadCreds(); if (!c || !c.key) return json({ rentals: [] }); try { const d = await listRentals(c); const arr = Array.isArray(d) ? d : (d?.rentals || d?.records || []); return json({ rentals: arr.map(normRental).filter(Boolean).filter(r => !r.status || !/complet|expire|cancel|finish/i.test(r.status)) }) } catch (e) { return json({ rentals: [] }) } }
  if (path === '/mrr/connect' && req.method === 'POST') {
    const b = await readBody(req); if (!b.key || !b.secret) return json({ error: 'need API key and secret' })
    const c = loadCreds() || {}; c.key = String(b.key).trim(); c.secret = String(b.secret).trim()
    if (b.stratum) { const m = String(b.stratum).trim(); const i = m.lastIndexOf(':'); if (i > 0) { c.stratumHost = m.slice(0, i); c.stratumPort = parseInt(m.slice(i + 1), 10) } }
    if (b.worker != null) c.workerName = String(b.worker).trim()
    delete c.profileId; delete c.poolId
    try { await whoami(c); saveCreds(c); return json({ ok: true }) } catch (e) { return json({ error: e.message }) }
  }
  if (path === '/mrr/disconnect' && req.method === 'POST') { clearCreds(); return json({ ok: true }) }
  if (path === '/mrr/worker' && req.method === 'POST') { const b = await readBody(req); const c = loadCreds(); if (c) { c.workerName = String(b.worker || '').trim(); delete c.profileId; saveCreds(c) } return json({ ok: true }) }
  if (path === '/mrr/quote' && req.method === 'POST') { const b = await readBody(req); try { return json(await mrrQuote(Number(b.ph) || 0, Number(b.hours) || 0, b.regions || [])) } catch (e) { return json({ error: e.message }) } }
  if (path === '/mrr/rent' && req.method === 'POST') {
    const b = await readBody(req); const c = loadCreds(); if (!c || !c.key) return json({ error: 'not connected' })
    try {
      if (b.worker != null) c.workerName = String(b.worker).trim()
      const addr = await payoutAddress().catch(() => null)
      const prof = await ensureProfile(c, addr)
      let placed = 0
      for (const rigId of (b.rigIds || [])) { try { await createRental(c, Number(rigId), Number(b.hours), prof); placed++ } catch (e) {} }
      saveCreds(c); return json({ placed })
    } catch (e) { return json({ error: e.message }) }
  }
  if (path === '/backup') {
    try { const d = await walletBackup(); res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="xbtc-hashmax-payout-wallet-backup.json"', 'cache-control': 'no-store' }); res.end(JSON.stringify(d, null, 2)); return }
    catch (e) { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('backup failed: ' + (e && e.message ? e.message : 'error')); return }
  }
  if (path === '/send' && req.method === 'POST') {
    const b = await readBody(req)
    const addr = String((b && b.address) || '').trim()
    const sendMax = !!(b && b.max)
    const amount = Number(b && b.amount)
    if (!addr) return json({ error: 'Enter a recipient XBTC address.' })
    if (!sendMax && !(amount > 0)) return json({ error: 'Enter an amount greater than 0.' })
    try {
      const va = await rpc('validateaddress', [addr]).catch(() => null)
      if (!va || !va.isvalid) return json({ error: 'That is not a valid XBTC address.' })
      const bals = await rpc('getbalances', [], WALLET).catch(() => null)
      const spendable = (bals && bals.mine && bals.mine.trusted) || 0
      if (!(spendable > 0)) return json({ error: 'No spendable balance yet \u2014 your mined coins are still maturing.' })
      if (!sendMax && amount > spendable) return json({ error: 'Amount exceeds your spendable balance of ' + spendable + ' XBTC.' })
      try { await rpc('settxfee', [SEND_FEE_RATE], WALLET) } catch (e) {}
      const txid = sendMax
        ? await rpc('sendtoaddress', [addr, spendable, '', '', true], WALLET)
        : await rpc('sendtoaddress', [addr, amount], WALLET)
      return json({ ok: true, txid })
    } catch (e) { return json({ error: (e && e.message) || 'send failed' }) }
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(PAGE)
})
server.listen(PORT, () => console.log('XBTC dashboard on :' + PORT))
// keep LAST_SNAP fresh even with no dashboard open, so the heartbeat reports accurate blocks/difficulty
setTimeout(() => snapshot().catch(() => {}), 3000); setInterval(() => snapshot().catch(() => {}), 60000)
// leaderboard reporting heartbeat
if (RS.secret) { setTimeout(reportHeartbeat, 9000); setInterval(reportHeartbeat, 60000) }
