// proxy.mjs — transparent stratum proxy/observer for XBTC. Rigs connect here; it forwards
// to the DATUM gateway (which does ALL real mining) and watches every share to feed the
// rich Miners dashboard. If anything in the observer throws, bytes still relay — mining
// never stops.
import net from 'node:net'
import http from 'node:http'
import { workRoot, buildWorkFromSiaPrev, shareDiffFromWork } from './pow.mjs'

const PROXY_PORT = parseInt(process.env.PROXY_PORT || '23337', 10)
const GW_HOST = process.env.GATEWAY_HOST || 'hashmax-xbtc_gateway_1'
const GW_PORT = parseInt(process.env.GATEWAY_PORT || '23337', 10)
const API_PORT = parseInt(process.env.API_PORT || '23342', 10)
const ZERO16 = Buffer.alloc(16)
const hex = (h) => { try { return Buffer.from(String(h || ''), 'hex') } catch (e) { return Buffer.alloc(0) } }

let connSeq = 0
const conns = new Map()         // connId -> state
const feed = []                 // recent shares {ts, worker, diff, accepted}
let poolBestDiff = 0, poolBestDiff24h = 0

function pruneWindows(st) {
  const cut = Date.now() - 24 * 3600 * 1000
  while (st.shares.length && st.shares[0].ts < cut) st.shares.shift()
}
function winStats(shares, secs) {
  const cut = Date.now() - secs * 1000
  let n = 0, work = 0
  for (let i = shares.length - 1; i >= 0; i--) { if (shares[i].ts < cut) break; n++; work += shares[i].setDiff }
  // hashrate ~ sum(share difficulty)*2^32 / window
  const hr = (work * 4294967296) / secs
  return { n, hr }
}

function computeShareDiff(st, sub) {
  try {
    const job = st.job; if (!job) return 0
    const coinb1 = hex(job.coinb1); if (coinb1.length < 35) return 0
    const commitment = coinb1.subarray(3, 35)
    const en = Buffer.concat([st.extranonce1 || Buffer.alloc(0), hex(sub.extranonce2)])
    if (en.length < 12) return 0
    const root = workRoot(commitment, en.subarray(0, 12))
    const prevhash = hex(job.prevhash).subarray(0, 32); if (prevhash.length < 32) return 0
    let nonce = hex(sub.nonce); if (nonce.length < 8) { const n = Buffer.alloc(8); nonce.copy(n); nonce = n } nonce = nonce.subarray(0, 8)
    const ntRaw = hex(sub.ntime); const ntime = Buffer.alloc(8); ntRaw.copy(ntime, 0, 0, Math.min(8, ntRaw.length))
    // notify prevhash is ALREADY sia form (6 leading zero bytes) -> use directly, no re-transform
    const work = buildWorkFromSiaPrev(prevhash, nonce, ntime, root)
    return shareDiffFromWork(work, ZERO16, 0)
  } catch (e) { return 0 }
}

function recordShare(st, accepted) {
  const sub = st.lastSub; if (!sub) return
  const diff = computeShareDiff(st, sub)        // precise (best-effort; calibrate)
  const setDiff = st.diff || 1                   // reliable, for hashrate
  const rec = { ts: Date.now(), setDiff, diff, accepted }
  st.shares.push(rec); pruneWindows(st)
  if (accepted) { st.acc++; if (diff > st.bestDiff) st.bestDiff = diff; if (diff > poolBestDiff) poolBestDiff = diff }
  else st.rej++
  feed.push({ ts: rec.ts, worker: st.worker || ('rig-' + st.id), diff, setDiff, accepted })
  while (feed.length > 60) feed.shift()
}

// Parse one JSON line in a given direction. Never throws out to the relay.
function observe(st, line, fromGateway) {
  let o; try { o = JSON.parse(line) } catch (e) { return }
  try {
    if (fromGateway) {
      if (o.method === 'mining.set_difficulty' && Array.isArray(o.params)) { st.diff = Number(o.params[0]) || st.diff }
      else if (o.method === 'mining.notify' && Array.isArray(o.params)) {
        const p = o.params
        st.job = { job_id: p[0], prevhash: p[1], coinb1: p[2], coinb2: p[3], version: p[5], nbits: p[6], ntime: p[7] }
      } else if (o.id != null && o.result !== undefined) {
        // response to a rig request
        if (st.subscribeId != null && o.id === st.subscribeId && Array.isArray(o.result)) {
          st.extranonce1 = hex(o.result[1]); st.en2size = Number(o.result[2]) || 8
        } else if (st.pendingSubmits.has(o.id)) {
          st.lastSub = st.pendingSubmits.get(o.id); st.pendingSubmits.delete(o.id)
          recordShare(st, o.result === true)
        }
      }
    } else {
      if (o.method === 'mining.subscribe') { st.subscribeId = o.id }
      else if (o.method === 'mining.authorize' && Array.isArray(o.params)) { st.worker = String(o.params[0] || '').trim() || st.worker }
      else if (o.method === 'mining.submit' && Array.isArray(o.params)) {
        const p = o.params
        const sub = { worker: p[0], job_id: p[1], extranonce2: p[2], ntime: p[3], nonce: p[4], version: p[5] }
        if (!st.worker) st.worker = String(sub.worker || '').trim()
        if (o.id != null) st.pendingSubmits.set(o.id, sub); else { st.lastSub = sub; recordShare(st, true) }
      }
    }
  } catch (e) { /* observer error never affects relay */ }
}

function makeLineTap(st, fromGateway) {
  let buf = ''
  return (chunk) => {
    try {
      buf += chunk.toString('latin1')
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
        if (line) observe(st, line, fromGateway)
      }
      if (buf.length > 65536) buf = ''   // safety
    } catch (e) {}
  }
}

const server = net.createServer((rig) => {
  const id = ++connSeq
  const st = { id, worker: '', diff: 0, job: null, extranonce1: null, shares: [], acc: 0, rej: 0, bestDiff: 0, subscribeId: null, pendingSubmits: new Map(), lastSub: null, ip: rig.remoteAddress }
  conns.set(id, st)
  rig.setNoDelay(true)
  const gw = net.connect({ host: GW_HOST, port: GW_PORT }, () => gw.setNoDelay(true))
  const tapUp = makeLineTap(st, false)   // rig -> gateway
  const tapDown = makeLineTap(st, true)  // gateway -> rig
  rig.on('data', (d) => { tapUp(d); if (!gw.destroyed) gw.write(d) })
  gw.on('data', (d) => { tapDown(d); if (!rig.destroyed) rig.write(d) })
  const cleanup = () => { conns.delete(id); try { rig.destroy() } catch (e) {} try { gw.destroy() } catch (e) {} }
  rig.on('close', cleanup); rig.on('error', cleanup)
  gw.on('close', cleanup); gw.on('error', cleanup)
})
server.on('error', (e) => console.error('proxy listen error', e.message))
server.listen(PROXY_PORT, () => console.log('XBTC stratum proxy on :' + PROXY_PORT + ' -> ' + GW_HOST + ':' + GW_PORT))

// ── API for the dashboard ──
function snapshot() {
  const workers = []
  let poolHr = 0
  for (const st of conns.values()) {
    pruneWindows(st)
    const w5 = winStats(st.shares, 300), w10 = winStats(st.shares, 600), w1h = winStats(st.shares, 3600), w24 = winStats(st.shares, 86400)
    let best24 = 0; const cut = Date.now() - 86400000; for (const s of st.shares) if (s.ts >= cut && s.diff > best24) best24 = s.diff
    poolHr += w5.hr
    workers.push({ name: st.worker || ('rig-' + st.id), id: st.id, hr5m: w5.hr, hr10m: w10.hr, hr1h: w1h.hr, hr24h: w24.hr, acc: st.acc, rej: st.rej, bestDiff: st.bestDiff, bestDiff24h: best24, live: w5.n > 0, diff: st.diff })
  }
  let acc = 0, rej = 0; for (const st of conns.values()) { acc += st.acc; rej += st.rej }
  let best24 = 0; const cut = Date.now() - 86400000; for (const f of feed) if (f.ts >= cut && f.diff > best24) best24 = f.diff
  return { miners: conns.size, poolHashrate: poolHr, bestDiff: poolBestDiff, bestDiff24h: best24, accepted: acc, rejected: rej, workers, feed: feed.slice(-40).reverse() }
}
http.createServer((req, res) => {
  if ((req.url || '').startsWith('/shares.json')) { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(snapshot())); return }
  res.writeHead(200, { 'content-type': 'text/plain' }); res.end('xbtc stratum proxy')
}).listen(API_PORT, () => console.log('proxy API on :' + API_PORT))
