// XBTC Node dashboard — live status + the node's own wallet (payout address + balance).
// Talks to xbtcd over JSON-RPC. No npm deps (Node 22 built-ins).
import http from 'node:http'

const PORT = Number(process.env.PORT || 3336)
const RPC_URL = (process.env.XBTC_RPC || 'http://hashmax-xbtc_node_1:8556').replace(/\/$/, '')
const AUTH = 'Basic ' + Buffer.from((process.env.XBTC_RPC_USER || 'xbtc') + ':' + (process.env.XBTC_RPC_PASS || 'xbtc_internal_rpc')).toString('base64')
const WALLET = process.env.XBTC_WALLET || 'hashmax'
const PAYOUT_LABEL = 'hashmax-payout'
let createTried = false

async function rpcAt(path, method, params = []) {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), 8000)
  try {
    const res = await fetch(RPC_URL + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: AUTH },
      body: JSON.stringify({ jsonrpc: '1.0', id: 'hm', method, params }),
      signal: ctrl.signal,
    })
    const txt = await res.text()
    if (!res.ok) throw new Error(method + ' ' + res.status)
    const j = JSON.parse(txt)
    if (j.error) throw new Error(j.error.message || method)
    return j.result
  } finally { clearTimeout(t) }
}
const rpc = (m, p) => rpcAt('', m, p)
const wrpc = (m, p) => rpcAt('/wallet/' + encodeURIComponent(WALLET), m, p)

async function ensureWallet() {
  try { const l = await rpc('listwallets'); if (Array.isArray(l) && l.includes(WALLET)) return true } catch { return false }
  try { await rpc('loadwallet', [WALLET]); return true } catch {}
  if (!createTried) { createTried = true; try { await rpc('createwallet', [WALLET]); return true } catch {} }
  try { const l = await rpc('listwallets'); return Array.isArray(l) && l.includes(WALLET) } catch { return false }
}
async function payoutAddress() {
  try { const byLabel = await wrpc('getaddressesbylabel', [PAYOUT_LABEL]); const a = Object.keys(byLabel || {}); if (a.length) return a[0] } catch {}
  try { return await wrpc('getnewaddress', [PAYOUT_LABEL]) } catch { return null }
}

async function snapshot() {
  try {
    const [c, n] = await Promise.all([rpc('getblockchaininfo'), rpc('getnetworkinfo')])
    let m = null, mp = null
    try { m = await rpc('getmininginfo') } catch {}
    try { mp = await rpc('getmempoolinfo') } catch {}
    let addr = null, bal = null, walletOk = false
    try { if (await ensureWallet()) { walletOk = true; addr = await payoutAddress(); try { bal = await wrpc('getbalance') } catch {} } } catch {}
    return {
      ok: true, chain: c.chain, blocks: c.blocks, headers: c.headers,
      progress: c.verificationprogress, ibd: c.initialblockdownload,
      difficulty: c.difficulty, size: c.size_on_disk,
      conn: n.connections, cin: n.connections_in, cout: n.connections_out,
      subver: n.subversion, hashps: m ? m.networkhashps : null, mem: mp ? mp.size : null,
      walletOk, address: addr, balance: bal,
    }
  } catch (e) { return { ok: false, err: String(e && e.message || e) } }
}

const PAGE = `<!doctype html>
<html lang=en><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>XBTC Node</title>
<style>
:root{--bg:#0b0e11;--card:#11171d;--line:#1e2730;--txt:#e7edf2;--dim:#7b8a97;--ph:#35ffb0;--ph2:#49e0ff;--gold:#E8951B}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font:15px/1.5 -apple-system,Segoe UI,Roboto,sans-serif}
.wrap{max-width:900px;margin:0 auto;padding:28px 20px 60px}
h1{font-size:26px;margin:0}.sub{color:var(--ph2);font-size:13px;margin-top:2px}
.pill{display:inline-flex;align-items:center;gap:7px;padding:5px 12px;border-radius:999px;font-size:13px;font-weight:600;border:1px solid var(--line)}
.dot{width:8px;height:8px;border-radius:50%}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-top:22px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px}
.k{color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.08em}
.v{font-size:24px;font-weight:700;margin-top:4px;font-variant-numeric:tabular-nums}
.vs{font-size:12px;color:var(--dim);margin-top:2px}
.bar{height:8px;border-radius:999px;background:#0a0d10;border:1px solid var(--line);overflow:hidden;margin-top:10px}
.barf{height:100%;background:linear-gradient(90deg,var(--ph2),var(--ph))}
.btn{background:transparent;border:1px solid var(--line);color:var(--txt);border-radius:999px;padding:4px 12px;font-size:12px;cursor:pointer}
.btn:hover{border-color:var(--ph2)}
.foot{color:var(--dim);font-size:12px;margin-top:26px;border-top:1px solid var(--line);padding-top:14px}
</style></head><body><div class=wrap>
<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap">
<div><h1>XBTC Node</h1><div class=sub>Bitcoin Knots Cash &middot; full node &amp; wallet</div></div>
<div id=status class=pill><span class=dot style="background:var(--dim)"></span><span id=statustxt>Connecting&hellip;</span></div>
</div>
<div class=grid id=grid></div>
<div id=wallet class=card style="margin-top:12px;display:none">
<div class=k>Your XBTC wallet &mdash; held on this node</div>
<div style="display:flex;align-items:center;gap:10px;margin-top:7px;flex-wrap:wrap">
<code id=waddr style="font-size:13px;color:var(--ph2);word-break:break-all">&mdash;</code>
<button class=btn id=wcopy>Copy address</button>
</div>
<div class=vs id=wbal style="margin-top:8px">Balance: &mdash;</div>
<div class=vs style="margin-top:8px;color:var(--gold)">Mining rewards pay to this address. It&rsquo;s a hot wallet on your Umbrel &mdash; back it up, and move large balances to cold storage.</div>
</div>
<div class=foot>P2P <b>8555</b> &middot; RPC <b>8556</b> (internal). Forward port 8555 on your router to accept inbound peers. All node &amp; wallet data stays on your Umbrel.</div>
</div>
<script>
function fmtH(h){if(!h||!isFinite(h))return '\u2014';const u=['H/s','kH/s','MH/s','GH/s','TH/s','PH/s','EH/s'];let i=0;while(h>=1000&&i<u.length-1){h/=1000;i++}return h.toFixed(2)+' '+u[i]}
function fmtB(b){if(!b||!isFinite(b))return '\u2014';const u=['B','KB','MB','GB','TB'];let i=0;while(b>=1024&&i<u.length-1){b/=1024;i++}return b.toFixed(1)+' '+u[i]}
function fmtN(n){return (n==null||!isFinite(n))?'\u2014':Number(n).toLocaleString()}
function fmtD(d){if(d==null||!isFinite(d))return '\u2014';if(d>=1e9)return (d/1e9).toFixed(2)+'G';if(d>=1e6)return (d/1e6).toFixed(2)+'M';if(d>=1e3)return (d/1e3).toFixed(2)+'K';return (+d).toFixed(2)}
function card(k,v,vs,pct){return '<div class=card><div class=k>'+k+'</div><div class=v>'+v+'</div>'+(vs?'<div class=vs>'+vs+'</div>':'')+(pct!=null?'<div class=bar><div class=barf style="width:'+Math.min(100,pct)+'%"></div></div>':'')+'</div>'}
let ADDR='';
document.getElementById('wcopy').addEventListener('click',function(){ if(ADDR){ navigator.clipboard.writeText(ADDR); this.textContent='Copied'; var b=this; setTimeout(function(){b.textContent='Copy address'},1500) } });
async function tick(){
 let s; try{ s=await (await fetch('/status.json',{cache:'no-store'})).json() }catch(e){ s={ok:false} }
 const st=document.getElementById('status'),dot=st.querySelector('.dot'),txt=document.getElementById('statustxt'),grid=document.getElementById('grid'),w=document.getElementById('wallet')
 if(!s.ok){ dot.style.background='var(--gold)'; txt.textContent='Node starting\u2026'; grid.innerHTML='<div class=card style="grid-column:1/-1"><div class=k>Status</div><div class=v style="font-size:17px">Waiting for the node</div><div class=vs>The node is still starting or downloading its headers. This can take a minute or two after install \u2014 this page updates on its own.</div></div>'; w.style.display='none'; return }
 const pct=Math.min(100,Math.round((s.progress||0)*1000)/10)
 const synced=!s.ibd && s.blocks>0 && s.blocks>=s.headers-2
 dot.style.background= synced?'var(--ph)':'var(--ph2)'
 txt.textContent= synced?'Synced':('Syncing '+pct+'%')
 grid.innerHTML=[
  card('Block height', fmtN(s.blocks), 'of '+fmtN(s.headers)+' headers'),
  card('Sync', synced?'100%':pct+'%', synced?'Fully validated':'Downloading the chain', synced?100:pct),
  card('Peers', fmtN(s.conn), [s.cin!=null?('\u2193 '+s.cin+' in'):'', s.cout!=null?('\u2191 '+s.cout+' out'):''].filter(Boolean).join('  ')),
  card('Difficulty', fmtD(s.difficulty)),
  card('Network hashrate', fmtH(s.hashps)),
  card('Mempool', fmtN(s.mem), 'txs waiting'),
  card('Chain size', fmtB(s.size), 'on disk'),
  card('Node', (s.subver||'\u2014').split('/').join(''))
 ].join('')
 if(s.address){ ADDR=s.address; w.style.display=''; document.getElementById('waddr').textContent=s.address; document.getElementById('wbal').textContent='Balance: '+(s.balance!=null?s.balance+' XBTC':'\u2014') }
 else { w.style.display='none' }
}
tick(); setInterval(tick,3000)
</script></body></html>`

const server = http.createServer(async (req, res) => {
  if (req.url && req.url.startsWith('/status.json')) {
    const s = await snapshot()
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(s)); return
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(PAGE)
})
server.listen(PORT, () => console.log('XBTC dashboard on :' + PORT))
