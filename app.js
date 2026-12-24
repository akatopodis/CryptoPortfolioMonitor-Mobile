'use strict';
const REPOSITORY = 'akatopodis/CryptoPortfolioMonitor';
const SNAPSHOT_URL = `https://api.github.com/repos/${REPOSITORY}/contents/cloud/snapshot.json`;
const VERIFY_URL = `https://api.github.com/repos/${REPOSITORY}/contents/portfolio.json`;
// Authoritative private holdings/cost revision. The older snapshot supplies prices and history only.
const HOLDINGS_INTERVAL_MS=30000;

// This file is PRIVATE. Never put positions or prices paid into the public PWA repository.
const BASIS_URL = `https://api.github.com/repos/${REPOSITORY}/contents/cloud/cost_basis.json`;
const SESSION_KEY='cpm_pwa_session_token_v1';
const VAULT_KEY='cpm_pwa_encrypted_token_v1';
const MARKET_API='https://api.coingecko.com/api/v3/simple/price';
const MARKET_BACKUP_API='https://pro-api.coinmarketcap.com/public-api/v2/simple/price';
const MARKET_INTERVAL_MS=15000; // Browser may throttle or suspend timers in background.
const MARKET_MAX_AGE_SECONDS=300;
const dom = Object.fromEntries([
 'dashboard','login-screen','status','refresh','lock','last-updated','total','total-change','daily-change',
 'coin-count','source','small-count','coins-desktop','coins-mobile','search','sort','footer-update','usd-btn',
 'eur-btn','history-chart','chart-wrap','chart-tooltip','chart-placeholder','chart-range','chart-currency',
 'chart-reset','chart-zoom-in','chart-zoom-out','chart-detail','chart-stats','token','remember','remember-pass-wrap','remember-pass','connect','login-error','setup-section',
 'unlock-section','unlock-pass','unlock','use-new-token',
 'analysis-select','insight-usd','insight-eur','insight-share','insight-day','insight-caption-share','insight-focus-title','insight-note',
 'reference-note','result-usd','result-eur','result-coverage','cost-sync-notice',
 'insight-result-usd','insight-result-eur','insight-result-pct','insight-result-info',
 'holdings-sync-status','brief-freshness','brief-breadth','brief-mover','brief-concentration','brief-allocation','mobile-dock','market-source','market-message'
].map(id=>[id,document.getElementById(id)]));
const state = {targets:[],targetError:'',targetLatches:new Map(),portfolioSha:null,offline:false,editBusy:false,token:'', snapshot:null, cloudSnapshot:null, marketAt:0, marketCount:0, marketError:'', marketBusy:false, lastMarketAttempt:0, marketRetryAt:0, costBasis:null, portfolioRevision:null, portfolioFetchBusy:false, holdingsCheckedAt:0, holdingsSyncError:"", currency:'USD', busy:false, chartPoints:[], chartBounds:null, selectedPoint:-1,chartDays:7,chartZoom:1};
// Gesture state lives only in the browser; it never changes the portfolio or cloud records.
const chartPinch = {active:false, distance:0, zoomAtStart:1};
const fmtNum=(v,max=2)=>new Intl.NumberFormat('el-GR',{maximumFractionDigits:max,minimumFractionDigits:max}).format(Number(v));
function money(value){if(value==null||!Number.isFinite(+value))return '—';const n=+value;return (state.currency==='USD'?'$':'€')+fmtNum(n,2);}
function priceFmt(value,currency=state.currency){if(value==null||!Number.isFinite(+value))return '—';const n=+value;const decimals=n<.0001?8:n<.01?6:n<1?5:2;return (currency==='USD'?'$':'€')+new Intl.NumberFormat('el-GR',{maximumFractionDigits:decimals}).format(n);}
function percent(v){if(v==null||!Number.isFinite(+v))return '—';return (+v>=0?'+':'')+fmtNum(v,2)+'%';}
function signedMoney(v,currency='USD'){
  if(v==null||!Number.isFinite(v))return '—';
  return (v<0?'−':v>0?'+':'')+(currency==='USD'?'$':'€')+fmtNum(Math.abs(v),2);
}
function validateCostBasis(data){
  if(!data||data.schema!==1||typeof data.cost_usd!=='object'||data.cost_usd===null||Array.isArray(data.cost_usd))throw Error('Μη έγκυρα δεδομένα κόστους στο ιδιωτικό GitHub.');
  const safe={};
  for(const [sym,raw] of Object.entries(data.cost_usd)){
    if(!/^[A-Z0-9]{2,16}$/.test(sym))continue;
    const x=purchaseNumber(raw);
    if(x!==null)safe[sym]=x;
  }
  return {schema:1,cost_usd:safe,updated_at:typeof data.updated_at==='string'?data.updated_at:null};
}
async function getOptionalCostBasis(token){
  try{return validateCostBasis(await getPrivateJson(token,BASIS_URL));}
  catch(error){if(error.code==='not_found')return null;throw error;}
}
// Uses the SAME full-position average purchase price as the Windows desktop.
// EUR is a current-FX translation (NOT historical EUR acquisition cost).
function coinCostResult(coin){
  return positionPurchaseResult(Number(coin.amount),coin.price_usd,coin.price_eur,state.costBasis?.cost_usd?.[coin.symbol]);
}
function portfolioCostResult(){
  return purchaseReport((state.snapshot?.coins||[]).map(c=>({s:c.symbol,q:c.amount,usd:c.price_usd,eur:c.price_eur,cost:state.costBasis?.cost_usd?.[c.symbol]})));
}

function direction(v){return v==null||!Number.isFinite(+v)?'flat':+v>0?'up':+v<0?'down':'flat';}
function text(id,value){dom[id].textContent=value;}
function div(cls,value){const e=document.createElement('div');if(cls)e.className=cls;if(value!==undefined)e.textContent=value;return e;}
function showError(message){dom['login-error'].textContent=message;dom['login-error'].hidden=false;}
function clearError(){dom['login-error'].hidden=true;dom['login-error'].textContent='';}
function setStatus(kind,message){dom.status.className='top-status '+kind;dom.status.replaceChildren();let dot=document.createElement('i');dom.status.append(dot,document.createTextNode(message));}
async function getPrivateJson(token,url,withSha=false){
  const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),18000);
  try{
    const response=await fetch(url,{headers:{'Accept':'application/vnd.github+json','Authorization':'Bearer '+token,'X-GitHub-Api-Version':'2022-11-28'},cache:'no-store',signal:controller.signal});
    if(response.status===401||response.status===403)throw Error('Το GitHub token δεν είναι έγκυρο ή δεν έχει Contents: Read-only.');
    if(response.status===404){const e=new Error(url===VERIFY_URL?'Το portfolio.json δεν είναι προσβάσιμο: έλεγξε repository, διαδρομή και δικαιώματα token (404).':'Ο ζητούμενος πόρος GitHub δεν είναι προσβάσιμος (404): έλεγξε διαδρομή και δικαιώματα.');e.code='not_found';throw e;}
    if(response.status===429)throw Error('Προσωρινό όριο GitHub API. Δοκίμασε σε λίγο.');
    if(!response.ok)throw Error('GitHub HTTP '+response.status);
    const result=await response.json();
    if(typeof result.content!=='string'||result.encoding!=='base64')throw Error('Μη αναμενόμενη απάντηση GitHub.');
    const raw=atob(result.content.replace(/\s/g,''));const bytes=Uint8Array.from(raw,c=>c.charCodeAt(0));
    const data=JSON.parse(new TextDecoder().decode(bytes));
    return withSha?{data,sha:/^[a-f0-9]{40}$/i.test(result.sha||"")?result.sha:null}:data;
  }catch(e){if(e.name==='AbortError')throw Error('Η σύνδεση καθυστέρησε. Έλεγξε το Internet.');throw e;}
  finally{clearTimeout(timeout);}
}
function validateSnapshot(data){
  if(!data||data.schema!==1||typeof data.updated_at!=='string'||!Array.isArray(data.coins)||!data.total)throw Error('Μη συμβατό cloud snapshot.');
  if(!Number.isFinite(+data.total.usd)||!Number.isFinite(+data.total.eur)||!data.coins.every(c=>typeof c.symbol==='string'&&Number.isFinite(+c.value_usd)&&Number.isFinite(+c.value_eur)))throw Error('Μη έγκυρα δεδομένα αποτίμησης.');
  return data;
}
// Combine the latest AUTHENTICATED private portfolio revision with real observed
// market prices. Never overwrite amounts with stale cloud/snapshot quantities.
function validatePrivatePortfolio(data){
  if(!data||!Array.isArray(data.coins)||data.coins.length<1||data.coins.length>50)throw Error('Invalid private portfolio');
  const seen=new Set(),coins=[];
  for(const item of data.coins){
    if(!item||typeof item.symbol!=='string'||!/^[A-Z0-9]{2,16}$/.test(item.symbol)||
       typeof item.coingecko_id!=='string'||!/^[a-z0-9-]{2,100}$/.test(item.coingecko_id)||
       typeof item.amount!=='number'||!Number.isFinite(item.amount)||item.amount<0||seen.has(item.symbol))throw Error('Invalid private holdings');
    seen.add(item.symbol);coins.push({symbol:item.symbol,id:canonicalId(item.symbol,item.coingecko_id),amount:item.amount});
  }
  let basis=null;
  if(Object.prototype.hasOwnProperty.call(data,'cost_basis_usd')){
    if(!data.cost_basis_usd||typeof data.cost_basis_usd!=='object'||Array.isArray(data.cost_basis_usd))throw Error('Invalid private purchase basis');
    basis=validateCostBasis({schema:1,cost_usd:data.cost_basis_usd});
  }
  return {coins,basis,revision:JSON.stringify([coins,basis?.cost_usd??null])};
}
// BEGIN SHARED TARGET POLICY
function validateTargets(raw){
  if(!Array.isArray(raw)||raw.length>50)throw Error('Μη έγκυρη λίστα στόχων');
  const seen=new Set(),rules=[];
  for(const r of raw){
    if(!r||typeof r.symbol!=='string'||!/^[A-Z0-9]{2,16}$/.test(r.symbol)||typeof r.coingecko_id!=='string'||!/^[a-z0-9-]{2,100}$/.test(r.coingecko_id)||seen.has(r.symbol))throw Error('Μη έγκυρο/διπλό νόμισμα στόχου');
    seen.add(r.symbol);const out={symbol:r.symbol,coingecko_id:r.coingecko_id};
    for(const k of ['price_below','drop_24h','priority_below']){
      const v=r[k]??null;
      if(v!==null&&(typeof v!=='number'||!Number.isFinite(v)||v<=0||k==='drop_24h'&&v>100))throw Error('Μη έγκυρο όριο στόχου');
      out[k]=v;
    }
    const {price_below:p,drop_24h:d,priority_below:u}=out;
    if(p===null&&d===null||u!==null&&(p===null||u>p))throw Error('Χρειάζεται τιμή ή πτώση· ειδικό όριο ≤ τιμή');
    rules.push(out);
  }
  return rules.sort((a,b)=>a.symbol<b.symbol?-1:a.symbol>b.symbol?1:0);
}
function targetLevel(rule,q,now){
  if(!q||!Number.isFinite(q.at)||q.at>now+30||now-q.at>300||!Number.isFinite(q.usd)||q.usd<=0)return null;
  const tests=[];
  if(rule.price_below!==null)tests.push(q.usd<=rule.price_below);
  if(rule.drop_24h!==null)tests.push(Number.isFinite(q.day)&&q.day>=-100?q.day<=-rule.drop_24h:null);
  if(rule.priority_below!==null&&q.usd<=rule.priority_below)return 2;
  if(tests.includes(true))return 1;
  return tests.includes(null)?null:0;
}
function targetTransitions(rules,quotes,latches,now){
  const keep=new Map(),hits=[];
  for(const r of rules){
    const k=JSON.stringify(r),old=latches.get(k)||0,q=quotes.get(r.symbol);
    const level=q?.id===r.coingecko_id?targetLevel(r,q,now):null;
    keep.set(k,level===null?old:level===0?0:Math.max(old,level));
    if(level!==null&&level>old)hits.push({rule:r,level,quote:q});
  }
  latches.clear();for(const [k,v] of keep)latches.set(k,v);
  return hits;
}
// END SHARED TARGET POLICY
async function readPrivatePortfolio(token){
  const {data,sha}=await getPrivateJson(token,VERIFY_URL,true);
  const p=validatePrivatePortfolio(data);p.sha=sha;p.investmentSnapshot=data.investment_snapshot;
  try{p.targets=validateTargets(data.monitor_targets===undefined?[]:data.monitor_targets);p.targetError='';}
  catch(e){p.targets=[];p.targetError=e.message;}
  return p;
}
function adoptPrivateMeta(p){
  state.investmentResearch={snapshot:p.investmentSnapshot,holdings:p.coins};renderInvestmentResearch(p.investmentSnapshot,p.coins);state.portfolioSha=p.sha;state.targets=p.targets||[];state.targetError=p.targetError||'';
}
// BEGIN SHARED RETURN MATH
function portfolioDayPct(coins){
  let current=0,previous=0;
  for(const c of coins){
    if(c.amount===0)continue;
    if(!Number.isFinite(c.amount)||c.amount<0||!Number.isFinite(c.value_usd)||c.value_usd<=0||
       !Number.isFinite(c.day_pct)||c.day_pct<=-100)return null;
    current+=c.value_usd;previous+=c.value_usd/(1+c.day_pct/100);
  }
  const result=previous>0?100*(current/previous-1):null;
  return Number.isFinite(result)?result:null;
}
// The same full-position average USD cost is used in the classic and PRO views.
// EUR represents the marked USD result translated per coin at the quote's FX.
function purchaseNumber(v){
  if(typeof v==='string'&&/^[+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(v.trim()))v=Number(v);
  return typeof v==='number'&&Number.isFinite(v)&&v>0?v:null;
}
function positionPurchaseResult(qty,priceUsd,priceEur,avg){
  const q=purchaseNumber(qty),u=purchaseNumber(priceUsd),e=purchaseNumber(priceEur),a=purchaseNumber(avg);
  if(q===null||u===null||e===null||a===null)return null;
  const invested=q*a,usd=q*(u-a),eur=usd*(e/u),percent=100*usd/invested;
  return invested>0&&[invested,usd,eur,percent].every(Number.isFinite)?{invested,usd,eur,percent,qty:q,avg:a}:null;
}
function purchaseReport(coins){
  let usd=0,eur=0,invested=0,covered=0,missing=[],missingCost=[],missingQuote=[];
  for(const c of coins){
    if(c.q===0)continue;
    const r=positionPurchaseResult(c.q,c.usd,c.eur,c.cost);
    if(!r){
      missing.push(c.s);
      if(purchaseNumber(c.cost)===null)missingCost.push(c.s);
      if(purchaseNumber(c.usd)===null||purchaseNumber(c.eur)===null)missingQuote.push(c.s);
      continue;
    }
    usd+=r.usd;eur+=r.eur;invested+=r.invested;covered++;
  }
  const pct=invested>0?100*usd/invested:null;
  if(![usd,eur,invested].every(Number.isFinite)||pct!==null&&!Number.isFinite(pct))
    return {usd:null,eur:null,invested:null,covered:0,missing:coins.filter(c=>c.q>0).map(c=>c.s),missingCost,missingQuote,complete:false,percent:null};
  return {usd,eur,invested,covered,missing,missingCost,missingQuote,complete:covered>0&&!missing.length,percent:pct};
}
// END SHARED RETURN MATH
function overlayPrivateHoldings(snapshot,privatePortfolio){
  const old=new Map(snapshot.coins.map(c=>[c.symbol,c]));
  const coins=privatePortfolio.coins.map(position=>{
    const reference=old.get(position.symbol);
    const matched=reference&&reference.id===position.id;
    const usd=matched&&Number.isFinite(+reference.price_usd)&&+reference.price_usd>0?+reference.price_usd:null;
    const eur=matched&&Number.isFinite(+reference.price_eur)&&+reference.price_eur>0?+reference.price_eur:null;
    return {...(matched?reference:{}), ...position,
      price_usd:usd,price_eur:eur,
      value_usd:position.amount===0?0:usd===null?null:position.amount*usd,
      value_eur:position.amount===0?0:eur===null?null:position.amount*eur,
      quotes_available:usd!==null&&eur!==null};
  });
  const knownUsd=coins.reduce((t,c)=>t+(c.value_usd===null?0:c.value_usd),0);
  const knownEur=coins.reduce((t,c)=>t+(c.value_eur===null?0:c.value_eur),0);
  coins.forEach(c=>{c.weight_pct=knownUsd>0&&c.value_usd!==null?100*c.value_usd/knownUsd:0});
  const missing=coins.filter(c=>c.amount>0&&(c.value_usd===null||c.value_eur===null)).map(c=>c.symbol);
  const baseline=(key,total,delta)=>Object.prototype.hasOwnProperty.call(snapshot,key)?snapshot[key]:
    Number.isFinite(snapshot.total[total])&&Number.isFinite(snapshot.total[delta])?snapshot.total[total]-snapshot.total[delta]:null;
  const baselineUsd=baseline('reference_baseline_usd','usd','change_from_baseline_usd');
  const baselineEur=baseline('reference_baseline_eur','eur','change_from_baseline_eur_est');
  const total={...snapshot.total,usd:missing.length?null:knownUsd,eur:missing.length?null:knownEur,
    change_from_baseline_usd:!missing.length&&baselineUsd!==null?knownUsd-baselineUsd:null,
    change_from_baseline_eur_est:!missing.length&&baselineEur!==null?knownEur-baselineEur:null,
    change_from_baseline_pct:!missing.length&&baselineUsd>0?(knownUsd-baselineUsd)/baselineUsd*100:null,
    day_pct_est:missing.length?null:portfolioDayPct(coins)};
  // Do not present incomplete totals as complete, and do not fabricate historical data.
  return {...snapshot,coins,total,reference_baseline_usd:baselineUsd,reference_baseline_eur:baselineEur,
    position_sync_at:new Date().toISOString(),position_sync_missing:missing};
}
// Live market quotes are read-only and independent of the Windows PC.
// Only CoinGecko asset IDs are sent; never quantities, wallet data, GitHub tokens or costs.
// Historical chart points always remain genuine GitHub snapshot observations.
function buildMarketView(base,quotes,nowSeconds,source="CoinGecko"){
  if(!base||!Array.isArray(base.coins)||!quotes||typeof quotes!=='object')throw Error('Invalid market data');
  let accepted=0;
  const coins=base.coins.map(c=>{
    const id=String(c.id||'');
    if(!/^[a-z0-9-]{2,80}$/.test(id))return {...c,live_quote:false};
    const q=quotes[id];
    if(!q||typeof q!=='object')return {...c,live_quote:false};
    const usd=q.usd,eur=q.eur,at=q.last_updated_at;
    if(typeof usd!=='number'||typeof eur!=='number'||!Number.isFinite(usd)||!Number.isFinite(eur)||usd<=0||eur<=0||!Number.isFinite(at)||at>nowSeconds+30||nowSeconds-at>MARKET_MAX_AGE_SECONDS)return {...c,live_quote:false};
    const amount=Number(c.amount);
    if(!Number.isFinite(amount)||amount<0)return {...c,live_quote:false};
    accepted++;
    const day=typeof q.usd_24h_change==='number'?q.usd_24h_change:NaN;
    return {...c,price_usd:usd,price_eur:eur,value_usd:amount*usd,value_eur:amount*eur,
      day_pct:Number.isFinite(day)?day:null,live_quote:true,quote_at:at,quote_source:q.source||source};
  });
  if(!accepted)throw Error('No current market quotes available');
  const missing=coins.filter(c=>c.amount>0&&(!Number.isFinite(c.value_usd)||!Number.isFinite(c.value_eur))).map(c=>c.symbol);
  const usd=coins.reduce((t,c)=>t+(Number.isFinite(c.value_usd)?c.value_usd:0),0);
  const eur=coins.reduce((t,c)=>t+(Number.isFinite(c.value_eur)?c.value_eur:0),0);
  const baseline=(key,total,delta)=>Object.prototype.hasOwnProperty.call(base,key)?base[key]:
    Number.isFinite(base.total[total])&&Number.isFinite(base.total[delta])?base.total[total]-base.total[delta]:null;
  const baselineUsd=baseline('reference_baseline_usd','usd','change_from_baseline_usd');
  const baselineEur=baseline('reference_baseline_eur','eur','change_from_baseline_eur_est');
  const total={...base.total,usd:missing.length?null:usd,eur:missing.length?null:eur,change_from_baseline_usd:missing.length||baselineUsd===null?null:usd-baselineUsd,
    change_from_baseline_eur_est:missing.length||baselineEur===null?null:eur-baselineEur,
    change_from_baseline_pct:!missing.length&&baselineUsd>0?100*(usd-baselineUsd)/baselineUsd:null,
    day_pct_est:missing.length?null:portfolioDayPct(coins)};
  coins.forEach(c=>{c.weight_pct=usd>0?100*Number(c.value_usd||0)/usd:0;});
  return {...base,coins,total,position_sync_missing:missing,market_overlay:true,market_count:accepted,market_provider:source};
}
function applyCloudView(latest){
  const previous=state.snapshot,quotes={};
  for(const c of previous?.coins||[])if(c.live_quote&&Number.isFinite(c.quote_at))quotes[c.id]={usd:c.price_usd,eur:c.price_eur,usd_24h_change:c.day_pct,last_updated_at:c.quote_at,source:c.quote_source};
  state.cloudSnapshot=latest;
  try{if(!previous?.market_overlay||Date.now()-state.marketAt>300000)throw Error('old');state.snapshot=buildMarketView(latest,quotes,Math.floor(Date.now()/1000),previous.market_provider||"CoinGecko");state.marketCount=state.snapshot.market_count;}
  catch(e){state.snapshot=latest;state.marketAt=0;state.marketCount=0;}
}
function marketQuotesFresh(snapshot,now=Date.now()/1000){
  if(state.offline||navigator.onLine===false||!snapshot)return false;
  const active=snapshot.coins.filter(c=>c.amount>0);
  if(!active.length||!active.every(c=>c.live_quote&&Number.isFinite(c.quote_at)&&now-c.quote_at<=300&&c.quote_at<=now+30))return false;
  const t=active.map(c=>c.quote_at);return Math.max(...t)-Math.min(...t)<=120&&new Set(active.map(c=>c.quote_source||"CoinGecko")).size===1;
}
function marketStatus(){
  if(!dom['market-source'])return;
  const live=marketQuotesFresh(state.snapshot),provider=state.snapshot?.market_provider||'CoinGecko';
  dom['market-source'].textContent=state.offline?'OFFLINE · Κρυπτογραφημένη καταγραφή':live?'LIVE MARKET · '+provider:state.snapshot?.market_overlay?'Τελευταίες διαθέσιμες τιμές · '+provider:'CLOUD SNAPSHOT · GitHub';
  dom['market-source'].classList.toggle('live',!!live);
  dom['market-message'].textContent=state.offline?'Αποθηκευμένα δεδομένα μόνο για ανάγνωση. Δεν υπάρχει ζωντανή ενημέρωση.':live
    ?'Τιμές αγοράς από '+provider+' · '+state.marketCount+' / '+state.snapshot.coins.length+' assets · '+new Date(state.marketAt).toLocaleTimeString('el-GR',{hour:'2-digit',minute:'2-digit'})+' · Ιστορικό μόνο από Cloud'
    :(state.marketError?'Μη πλήρης live ενημέρωση · '+state.marketError:'Αναμονή ζωντανών τιμών · Ιστορικό μόνο από Cloud');
}
// Existing desktop CMC feed, strictly mapped by symbol AND known CoinGecko identity.
// Unsupported assets or unconfirmed timestamps prevent a complete fallback.
// BEGIN GENERATED PROVIDER IDENTITIES
const CMC_IDENTITIES={"RENDER":["render-token","render"],"ETH":["ethereum","ethereum"],"SOL":["solana","solana"],"HBAR":["hedera-hashgraph","hedera"],"SUI":["sui","sui"],"LINK":["chainlink","chainlink"],"HYPE":["hyperliquid","hyperliquid"],"AVAX":["avalanche-2","avalanche"],"TAO":["bittensor","bittensor"],"SEI":["sei-network","sei"],"KAS":["kaspa","kaspa"],"NEAR":["near","near-protocol"],"POL":["polygon-ecosystem-token","polygon-ecosystem-token"],"BTC":["bitcoin","bitcoin"],"LTC":["litecoin","litecoin"]};
// END GENERATED PROVIDER IDENTITIES
function normalizeCmcQuotes(payload,coins){
  if(!Array.isArray(payload?.data)||Number(payload?.status?.error_code||0)!==0)throw Error('CMC schema');
  const out={};
  for(const c of coins){
    const identity=CMC_IDENTITIES[c.symbol];if(!identity||identity[0]!==c.id)continue;
    const matches=payload.data.filter(x=>x?.symbol===c.symbol&&x.slug===identity[1]);
    if(matches.length!==1||!Array.isArray(matches[0].quotes))continue;
    const usd=matches[0].quotes.filter(x=>x?.symbol==='USD'),eur=matches[0].quotes.filter(x=>x?.symbol==='EUR');
    if(usd.length!==1||eur.length!==1)continue;
    const u=usd[0],e=eur[0],ut=Date.parse(u.last_updated)/1000,et=Date.parse(e.last_updated)/1000;
    if(!Number.isFinite(ut)||!Number.isFinite(et)||Math.abs(ut-et)>120)continue;
    out[c.id]={usd:u.price,eur:e.price,usd_24h_change:u.percent_change_24h,last_updated_at:Math.min(ut,et)};
  }
  return out;
}
const marketCooldown={CoinGecko:0,CoinMarketCap:0};
let smaBusy=false;
function completeMarketView(view,now){
  const active=view.coins.filter(c=>c.amount>0);
  if(!active.length)return view.market_count>0;
  return active.every(c=>c.live_quote&&Number.isFinite(c.quote_at)&&now-c.quote_at<=300&&c.quote_at<=now+30)&&
    Math.max(...active.map(c=>c.quote_at))-Math.min(...active.map(c=>c.quote_at))<=120;
}
async function requestMarketSource(name,base,ids){
  const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),12000);
  try{
    const url=name==='CoinGecko'?MARKET_API+'?ids='+encodeURIComponent(ids.join(','))+'&vs_currencies=usd%2Ceur&include_24hr_change=true&include_last_updated_at=true':
      MARKET_BACKUP_API+'?'+new URLSearchParams({symbol:base.coins.map(c=>c.symbol).join(','),convert:'USD,EUR',include_24h_change:'true',include_last_updated:'true'});
    const r=await fetch(url,{method:'GET',headers:{Accept:'application/json'},cache:'no-store',signal:controller.signal,credentials:'omit'});
    if(!r.ok){
      const seconds=Number(r.headers.get('Retry-After'));
      marketCooldown[name]=Date.now()+([403,429].includes(r.status)?Math.max(300000,Number.isFinite(seconds)?seconds*1000:0):60000);
      throw Error(name+' HTTP '+r.status);
    }
    const raw=await r.json(),now=Math.floor(Date.now()/1000);
    const quotes=name==='CoinGecko'?raw:normalizeCmcQuotes(raw,base.coins);
    const view=buildMarketView(base,quotes,now,name);
    marketCooldown[name]=0;return view;
  }catch(e){marketCooldown[name]=Math.max(marketCooldown[name],Date.now()+60000);throw e;}
  finally{clearTimeout(timeout);}
}
async function refreshMarketPrices(){
  if(smaBusy||state.marketBusy||state.offline||!state.token||!state.cloudSnapshot||navigator.onLine===false||document.hidden||Date.now()<state.marketRetryAt||Date.now()-state.lastMarketAttempt<mobileRefreshMs())return;
  const ids=[...new Set(state.cloudSnapshot.coins.map(c=>String(c.id||'')).filter(id=>/^[a-z0-9-]{2,80}$/.test(id)))];
  if(!ids.length)return;
  const sessionToken=state.token,marketBase=state.cloudSnapshot;
  state.marketBusy=true;state.lastMarketAttempt=Date.now();
  const valid=()=>state.token===sessionToken&&state.cloudSnapshot===marketBase&&!state.offline;
  try{
    let view=null,partial=null;const errors=[];
    for(const name of ['CoinGecko','CoinMarketCap']){
      if(Date.now()<marketCooldown[name]){errors.push(name+' cooldown');continue;}
      if(!valid())return;
      try{const candidate=await requestMarketSource(name,marketBase,ids);if(completeMarketView(candidate,Date.now()/1000)){view=candidate;break;}if(!partial||candidate.market_count>partial.market_count)partial=candidate;errors.push(name+' · μερική κάλυψη');}catch(e){errors.push(String(e.message||e).slice(0,100));}
    }
    if(!valid())return;
    if(!view&&!partial)throw Error(errors.join(' · '));
    const incomplete=!view;view=view||partial;
    state.snapshot=view;state.marketAt=Date.now();state.marketCount=view.market_count;state.marketError=incomplete?'Μερική ενημέρωση · '+errors.join(' · '):'';state.marketRetryAt=0;
    render();void mpOfflineSave();
  }catch(e){
    if(!valid())return;
    state.marketError=String(e.message||'API error').slice(0,180);
    state.marketRetryAt=Math.max(Date.now()+1000,Math.min(...Object.values(marketCooldown)));
    if(!state.marketAt||Date.now()-state.marketAt>180000){state.snapshot=state.cloudSnapshot;state.marketAt=0;render();}
    marketStatus();window.cpmFeed?.();
  }finally{state.marketBusy=false;}
}
function bytesB64(bytes){let out="";for(let i=0;i<bytes.length;i+=32768)out+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(out);}
function b64Bytes(str){return Uint8Array.from(atob(str),c=>c.charCodeAt(0));}
async function deriveKey(password,salt,usage){
  const base=await crypto.subtle.importKey('raw',new TextEncoder().encode(password),'PBKDF2',false,['deriveKey']);
  return crypto.subtle.deriveKey({name:'PBKDF2',salt,iterations:210000,hash:'SHA-256'},base,{name:'AES-GCM',length:256},false,usage);
}
async function storeEncryptedToken(token,password){
  const salt=crypto.getRandomValues(new Uint8Array(16));const iv=crypto.getRandomValues(new Uint8Array(12));
  const key=await deriveKey(password,salt,['encrypt']);
  const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv},key,new TextEncoder().encode(token));
  localStorage.setItem(VAULT_KEY,JSON.stringify({v:1,salt:bytesB64(salt),iv:bytesB64(iv),data:bytesB64(new Uint8Array(ciphertext))}));
}
async function unlockEncryptedToken(password){
  const record=JSON.parse(localStorage.getItem(VAULT_KEY)||'null');if(!record||record.v!==1)throw Error('Δεν βρέθηκε αποθηκευμένο κλειδί.');
  const key=await deriveKey(password,b64Bytes(record.salt),['decrypt']);
  try{const raw=await crypto.subtle.decrypt({name:'AES-GCM',iv:b64Bytes(record.iv)},key,b64Bytes(record.data));return new TextDecoder().decode(raw);}catch{throw Error('Λανθασμένος κωδικός ξεκλειδώματος.');}
}
// Optional local snapshot vault: separate key derivation domain, same explicit password consent.
const MP_OFFLINE_KEY='cpm_pwa_encrypted_snapshot_v1';
let mpOfflineContext=null,mpOfflineLast=0,mpOfflineSaving=false;
async function mpOfflineAccess(password){
  const record=JSON.parse(localStorage.getItem(VAULT_KEY)||'null');
  if(!record||record.v!==1)throw Error('Δεν βρέθηκε κρυπτογραφημένη συσκευή.');
  const salt=b64Bytes(record.salt),domain=new TextEncoder().encode('CPM-offline-snapshot-v1');
  const separate=new Uint8Array(salt.length+domain.length);separate.set(salt);separate.set(domain,salt.length);
  return {tag:record.salt,key:await deriveKey(password,separate,['encrypt','decrypt'])};
}
async function mpOfflineSave(force=false){
  const ctx=mpOfflineContext,token=state.token;
  if(!ctx||!token||!state.cloudSnapshot||!state.snapshot||state.offline||mpOfflineSaving||(!force&&Date.now()-mpOfflineLast<60000))return false;
  mpOfflineSaving=true;
  try{
    const cloud={...state.cloudSnapshot,history:(state.cloudSnapshot.history||[]).slice(-2000)};const snapshot={...state.snapshot,history:[]};const payload={v:1,savedAt:Date.now(),cloud,snapshot,basis:state.costBasis,marketAt:state.marketAt};
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv},ctx.key,new TextEncoder().encode(JSON.stringify(payload)));
    if(ctx!==mpOfflineContext||token!==state.token||state.offline)return false;
    localStorage.setItem(MP_OFFLINE_KEY,JSON.stringify({v:1,tag:ctx.tag,iv:bytesB64(iv),data:bytesB64(new Uint8Array(encrypted))}));mpOfflineLast=Date.now();document.getElementById('mp-storage-status').textContent='Κρυπτογραφημένη αποθήκευση offline · '+new Date(mpOfflineLast).toLocaleTimeString('el-GR');return true;
  }catch(e){if(ctx===mpOfflineContext)document.getElementById('mp-storage-status').textContent='Δεν αποθηκεύτηκε το offline αντίγραφο (έλεγξε χώρο συσκευής).';return false;}finally{mpOfflineSaving=false;}
}
async function mpOfflineRead(ctx){
  try{
    const record=JSON.parse(localStorage.getItem(MP_OFFLINE_KEY)||'null');if(!ctx||!record||record.v!==1||record.tag!==ctx.tag)return null;
    const bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv:b64Bytes(record.iv)},ctx.key,b64Bytes(record.data));
    const payload=JSON.parse(new TextDecoder().decode(bytes));if(payload.v!==1||!Number.isFinite(payload.savedAt)||payload.savedAt>Date.now()+60000)return null;
    validateSnapshot(payload.cloud);validateSnapshot(payload.snapshot);payload.snapshot.history=payload.cloud.history;if(payload.basis)payload.basis=validateCostBasis(payload.basis);return payload;
  }catch(e){return null;}
}
function mpOfflineClear(){mpOfflineContext=null;mpOfflineLast=0;localStorage.removeItem(MP_OFFLINE_KEY);document.getElementById('mp-storage-status').textContent='';}
async function beginSession(token,rememberPassword='',unlockPassword='',quickAccess=null){
  if(state.busy)return;
  state.busy=true;dom.connect.disabled=true;dom.unlock.disabled=true;clearError();setStatus('warn','Σύνδεση…');
  let access=quickAccess;
  try{
    if(unlockPassword)access=await mpOfflineAccess(unlockPassword);
    let snapshot;
    try{snapshot=validateSnapshot(await getPrivateJson(token,SNAPSHOT_URL));}
    catch(e){if(e.code==='not_found')await getPrivateJson(token,VERIFY_URL);throw e;}
    const portfolio=await readPrivatePortfolio(token);
    let costBasis=portfolio.basis,costBasisError='';
    if(!costBasis){try{costBasis=await getOptionalCostBasis(token);}catch(err){costBasisError=err.message||'Αδυναμία ανάγνωσης στοιχείων αγοράς';}}
    snapshot=overlayPrivateHoldings(snapshot,portfolio);
    if(rememberPassword){VaultAccess?.clear();mpOfflineClear();await storeEncryptedToken(token,rememberPassword);access=await mpOfflineAccess(rememberPassword);}
    dom.token.value='';dom['remember-pass'].value='';mpOfflineContext=access;mpOfflineLast=0;state.offline=false;state.token=token;sessionStorage.removeItem(SESSION_KEY);
    state.cloudSnapshot=snapshot;state.snapshot=snapshot;state.marketAt=0;state.marketError='';state.portfolioRevision=portfolio.revision;adoptPrivateMeta(portfolio);state.holdingsCheckedAt=Date.now();state.holdingsSyncError='';state.costBasis=costBasis;state.costBasisError=costBasisError;
    dom['login-screen'].hidden=true;dom.dashboard.hidden=false;dom['mobile-dock'].hidden=false;
    render();void mpOfflineSave(true);void refreshMarketPrices();
  }catch(e){
    // Never use an offline snapshot as proof of successful online authentication.
    const networkFailure=navigator.onLine===false||e instanceof TypeError||/Η σύνδεση καθυστέρησε/.test(e.message||'');
    const cached=networkFailure&&access?await mpOfflineRead(access):null;
    if(cached){
      mpOfflineContext=access;state.offline=true;state.token=token;sessionStorage.removeItem(SESSION_KEY);
      state.cloudSnapshot=cached.cloud;state.snapshot=cached.snapshot;state.marketAt=cached.marketAt||0;state.marketError='Offline';state.portfolioRevision=null;state.portfolioSha=null;state.targets=[];state.targetLatches.clear();state.holdingsCheckedAt=0;state.holdingsSyncError='Offline · μόνο ανάγνωση';state.costBasis=cached.basis;state.costBasisError='';document.getElementById('mp-storage-status').textContent='Κρυπτογραφημένο offline αντίγραφο · '+new Date(cached.savedAt).toLocaleString('el-GR');
      dom['login-screen'].hidden=true;dom.dashboard.hidden=false;dom['mobile-dock'].hidden=false;render();
    }else{
      setStatus('fail','Αποσυνδεδεμένο');showError(e.message||'Αποτυχία σύνδεσης.');
      if(localStorage.getItem(VAULT_KEY)){sessionStorage.removeItem(SESSION_KEY);dom['setup-section'].hidden=true;dom['unlock-section'].hidden=false;}
    }
  }finally{state.busy=false;dom.connect.disabled=false;dom.unlock.disabled=false;}
}
function render(){
  const s=state.snapshot;if(!s)return;
  window.cpmFeed?.();
  const isUSD=state.currency==='USD';
  dom['usd-btn'].classList.toggle('active',isUSD);dom['eur-btn'].classList.toggle('active',!isUSD);
  const ageMinutes=(Date.now()-Date.parse(s.updated_at))/60000;
  const live=marketQuotesFresh(state.snapshot);
  setStatus(live?'online':'warn',live?'Live market':'Τιμές αναφοράς · όχι επιβεβαιωμένα live');
  if(state.offline||navigator.onLine===false)setStatus('warn','Offline · μόνο ανάγνωση');for(const id of ['edit-save','edit-delete'])document.getElementById(id).disabled=state.offline||state.editBusy||navigator.onLine===false;
  text('last-updated',(state.offline?'OFFLINE · ':'')+'Τελευταία cloud καταγραφή: '+new Date(s.updated_at).toLocaleString('el-GR',{dateStyle:'medium',timeStyle:'short'})+(ageMinutes>5?' · ΠΑΛΙΕΣ ΤΙΜΕΣ':''));
  if(dom['holdings-sync-status'])dom['holdings-sync-status'].textContent=state.holdingsSyncError
    ?'ΘΕΣΕΙΣ: αναμονή συγχρονισμού · '+state.holdingsSyncError
    :(state.holdingsCheckedAt?'ΘΕΣΕΙΣ + ΚΟΣΤΟΣ: Private GitHub · έλεγχος '+new Date(state.holdingsCheckedAt).toLocaleTimeString('el-GR',{hour:'2-digit',minute:'2-digit'}):'ΘΕΣΕΙΣ: αναμονή');
  text('total',money(s.total[isUSD?'usd':'eur']));
  const report=portfolioCostResult();
  // The reference baseline is NOT purchase cost, and must NEVER look like P/L.
  const delta=isUSD?s.total.change_from_baseline_usd:s.total.change_from_baseline_eur_est;
  text('reference-note','Μεταβολή από βάση αναφοράς (όχι από τιμές αγοράς): '+percent(s.total.change_from_baseline_pct)+' · '+signedMoney(delta,state.currency));
  dom['reference-note'].className='reference-note';
  dom['total-change'].className='movement '+(report.covered?direction(report.usd):'flat');
  text('total-change',report.covered?(signedMoney(isUSD?report.usd:report.eur,state.currency)+' · '+percent(report.percent)+(report.complete?'':' · ΜΕΡΙΚΟ')):'Δεν υπάρχουν στοιχεία κόστους');
  text('result-usd',report.covered?signedMoney(report.usd,'USD'):'—');
  text('result-eur',report.covered?signedMoney(report.eur,'EUR'):'—');
  dom['result-usd'].className=report.covered?direction(report.usd):'flat';
  dom['result-eur'].className=report.covered?direction(report.eur):'flat';
  text('result-coverage',report.covered+'/'+(report.covered+report.missing.length)+' θέσεις'+(report.complete?' · ΣΥΝΟΛΟ':report.covered?' · ΜΕΡΙΚΟ':' · ΧΩΡΙΣ ΑΠΟΤΕΛΕΣΜΑ'));
  text('cost-sync-notice',(report.covered?'Ανοικτές θέσεις · USD βάση κόστους. EUR: μετατροπή με ισοτιμία τιμής.':
    'Δεν υπάρχουν επαρκή στοιχεία για αποτέλεσμα ανοικτών θέσεων.')+
    (report.missingCost.length?' · Λείπει κόστος: '+report.missingCost.join(', '):'')+
    (report.missingQuote.length?' · Λείπει τιμή: '+report.missingQuote.join(', '):'')+
    (!live?' · Τιμές αναφοράς / παλιές ή ασύγχρονες':'')+
    (state.costBasisError?' · GitHub: '+state.costBasisError:''));
  text('daily-change',percent(s.total.day_pct_est));dom['daily-change'].className=direction(s.total.day_pct_est);
  text('coin-count',String(s.coins.length));text('small-count',String(s.coins.length));text('source',(s.market_provider||'CoinGecko')+' · GitHub');
  text('footer-update','Cloud: '+new Date(s.updated_at).toLocaleString('el-GR'));
  text('chart-currency',state.currency);
  renderCoins();renderInsights();renderMarketBrief();drawChart();marketStatus();advisorRenderContext();mobileRender();renderSharedTargets();
}
// Per-coin insights are computed from the authenticated private snapshot only.
// The public PWA shell ships no holdings, tokens or fabricated coin history.
// Read-only analytics: computed from the currently authenticated snapshot.
function renderMarketBrief(){
  const snapshot=state.snapshot;if(!snapshot)return;
  const coins=snapshot.coins.filter(c=>Number.isFinite(+c.value_usd)&&+c.value_usd>=0);
  const sorted=[...coins].sort((a,b)=>+b.value_usd-+a.value_usd);
  const valid=coins.filter(c=>typeof c.day_pct==='number'&&Number.isFinite(c.day_pct));
  const rising=valid.filter(c=>c.day_pct>0).length, falling=valid.filter(c=>c.day_pct<0).length;
  text('brief-breadth',rising+' ↑ / '+falling+' ↓'+(valid.length<coins.length?' · '+(coins.length-valid.length)+' χωρίς στοιχεία':''));
  const mover=[...valid].sort((a,b)=>Math.abs(b.day_pct)-Math.abs(a.day_pct))[0];
  text('brief-mover',mover?mover.symbol+' '+percent(mover.day_pct):'Χωρίς διαθέσιμη μεταβολή');
  dom['brief-mover'].className=mover?direction(mover.day_pct):'flat';
  const total=sorted.reduce((sum,c)=>sum+Number(c.value_usd),0);
  const top=sorted.slice(0,3).reduce((sum,c)=>sum+Number(c.value_usd),0);
  text('brief-concentration',total>0?fmtNum(top/total*100,1)+'%':'—');
  const updated=state.marketAt||Date.parse(snapshot.updated_at);
  const age=(Date.now()-updated)/60000,stale=!marketQuotesFresh(snapshot);
  text('brief-freshness',stale?'ΠΑΛΙΕΣ ΤΙΜΕΣ':state.marketAt?'LIVE MARKET':'CLOUD SNAPSHOT');
  dom['brief-freshness'].classList.toggle('stale',stale);
  const wrap=dom['brief-allocation'];wrap.replaceChildren();
  if(total<=0)return;
  const colors=['#669cf8','#34d5a2','#fac666','#ae91ff','#f78491','#49c7e0','#f0a178','#c0d477','#f27abf','#7a93a8'];
  const bar=div('brief-allocation-bar');const legend=div('brief-allocation-legend');
  sorted.forEach((c,i)=>{
    const pct=100*Number(c.value_usd)/total;
    const piece=div('brief-segment');piece.style.width=pct+'%';piece.style.background=colors[i%colors.length];
    piece.title=c.symbol+' '+fmtNum(pct,2)+'%';bar.append(piece);
    const item=div('brief-legend-item');const dot=div('brief-dot');dot.style.background=colors[i%colors.length];
    item.append(dot,div('',c.symbol+' '+fmtNum(pct,1)+'%'));legend.append(item);
  });
  wrap.append(bar,legend);
}
function renderInsights(){
  const s=state.snapshot;if(!s)return;
  const select=dom['analysis-select'];const requested=select.value||'portfolio';
  const names=s.coins.map(c=>c.symbol);
  if(select.options.length!==names.length+1||names.some((n,i)=>select.options[i+1]?.value!==n)){
    select.replaceChildren();
    const all=document.createElement('option');all.value='portfolio';all.textContent='Σύνολο χαρτοφυλακίου';select.append(all);
    for(const sym of names){const o=document.createElement('option');o.value=sym;o.textContent=sym+' · ανάλυση';select.append(o);}
    select.value=names.includes(requested)?requested:'portfolio';
  }
  const currency=state.currency,coin=s.coins.find(c=>c.symbol===select.value);
  if(!coin){
    text('insight-usd','$'+fmtNum(s.total.usd,2));text('insight-eur','€'+fmtNum(s.total.eur,2));
    const sorted=[...s.coins].sort((a,b)=>Number(b.value_usd)-Number(a.value_usd));
    const top3=sorted.slice(0,3).reduce((sum,c)=>sum+(+c.value_usd),0);
    const share=s.total.usd?top3/s.total.usd*100:0;
    text('insight-caption-share','ΣΥΓΚΕΝΤΡΩΣΗ TOP 3');text('insight-share',fmtNum(share,1)+'%');
    text('insight-day',percent(s.total.day_pct_est));dom['insight-day'].className=direction(s.total.day_pct_est);
    text('insight-focus-title','PORTFOLIO  /  OVERVIEW');
    text('insight-note',s.coins.length+' νομίσματα · Top 3: '+sorted.slice(0,3).map(c=>c.symbol).join(', ')+' · Επιλογή coin από το μενού.');
  }else{
    text('insight-usd','$'+fmtNum(coin.value_usd,2));text('insight-eur','€'+fmtNum(coin.value_eur,2));
    text('insight-caption-share','ΜΕΡΙΔΙΟ ΣΤΟ PORTFOLIO');
    text('insight-share',fmtNum(coin.weight_pct,2)+'%');
    text('insight-day',percent(coin.day_pct));dom['insight-day'].className=direction(coin.day_pct);
    text('insight-focus-title',coin.symbol+'  /  ASSET DETAIL');
    text('insight-note','Ποσότητα '+fmtNum(coin.amount,coin.amount<1?6:4)+' · Τιμή '+priceFmt(coin[currency==='USD'?'price_usd':'price_eur'])+' · Το παραπάνω γράφημα είναι του συνόλου.');
  }
  // Actual purchase-cost results for the selected scope; never infer from baseline.
  const report=coin?coinCostResult(coin):portfolioCostResult();
  const known=coin?!!report:report.covered>0;
  const result=coin?report:report;
  text('insight-result-usd',known?signedMoney(result.usd,'USD'):'—');
  text('insight-result-eur',known?signedMoney(result.eur,'EUR'):'—');
  text('insight-result-pct',known?percent(coin?result.usd/result.invested*100:result.percent):'—');
  for(const id of ['insight-result-usd','insight-result-eur','insight-result-pct'])dom[id].className=known?direction(result.usd):'flat';
  text('insight-result-info',known?(coin?'Από μέση τιμή αγοράς '+coin.symbol+' (USD) · EUR στην τρέχουσα ισοτιμία':
    (report.complete?'Αποτέλεσμα όλων των θέσεων':'ΜΕΡΙΚΟ '+report.covered+'/'+(report.covered+report.missing.length)+' · Λείπουν: '+report.missing.join(', '))):
    (coin?'Δεν υπάρχει ενεργή θέση ή επαρκές κόστος/τιμή για το '+coin.symbol:'Δεν υπάρχουν επαρκή στοιχεία κόστους και τιμών.'));
}
function getSortedCoins(){
  const filtered=state.snapshot.coins.filter(c=>c.symbol.toLowerCase().includes(dom.search.value.trim().toLowerCase()));
  const key=dom.sort.value;
  filtered.sort((a,b)=>key==='name'?a.symbol.localeCompare(b.symbol):key==='dayup'?(b.day_pct??-1e10)-(a.day_pct??-1e10):key==='daydown'?(a.day_pct??1e10)-(b.day_pct??1e10):((state.currency==='USD'?b.value_usd:b.value_eur)-(state.currency==='USD'?a.value_usd:a.value_eur)));
  return filtered;
}
function renderCoins(){
  const coins=getSortedCoins();const desktop=document.createDocumentFragment();const mobile=document.createDocumentFragment();
  coins.forEach(c=>{
    const amount=fmtNum(c.amount,c.amount<1?6:4);const value=money(c[state.currency==='USD'?'value_usd':'value_eur']);const price=priceFmt(c.price_usd,'USD')+' / '+priceFmt(c.price_eur,'EUR');
    const day=percent(c.day_pct);const dir=direction(c.day_pct);
    const row=div('coin-row');
    const sym=div('',c.symbol);sym.className='ticker';sym.append(div('coin-sub',c.id));
    row.append(sym,div('',amount),div('',price),div('coin-value',value));
    const dayCell=div();dayCell.append(div('day '+dir,day));row.append(dayCell);
    const allo=div('allocation');const bar=div('allocation-bar');const fill=document.createElement('i');fill.style.width=Math.max(0,Math.min(100,c.weight_pct))+'%';bar.append(fill);
    allo.append(bar,div('allocation-label',fmtNum(c.weight_pct,1)+'%'));row.append(allo);desktop.append(row);row.addEventListener('click',()=>populatePosition(c.symbol));
    const card=div('mobile-coin');card.setAttribute('role','button');card.tabIndex=0;
    card.setAttribute('aria-label','Ανάλυση '+c.symbol);
    const showCoin=()=>{window.cpmAnalysis?.();populatePosition(c.symbol);dom['analysis-select'].value=c.symbol;renderInsights();document.getElementById('asset-intelligence').scrollIntoView({behavior:'smooth',block:'start'});};
    card.addEventListener('click',showCoin);
    card.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();showCoin();}});
    const head=div('mobile-top');const left=div();left.append(div('ticker',c.symbol),div('mobile-amount',amount+' '+c.symbol));
    const right=div();right.style.textAlign='right';right.append(div('coin-value',value),div('coin-sub',fmtNum(c.weight_pct,1)+'% κατανομή'));
    head.append(left,right);
    const bottom=div('mobile-bottom');bottom.append(div('mobile-price','Τιμή μονάδας: '+price),div('day '+dir,day));card.append(head,bottom);
    const cost=coinCostResult(c);
    const finance=div('mobile-finance');
    finance.append(div('mobile-finance-label','ΜΕΤΑΒΟΛΗ ΑΠΟ ΤΙΜΗ ΑΓΟΡΑΣ'),
      div('mobile-finance-value '+(cost?direction(cost.usd):'flat'),
        cost?signedMoney(cost.usd,'USD')+'  /  '+signedMoney(cost.eur,'EUR')+' · '+percent(cost.percent)+' USD':c.amount===0?'— · Χωρίς ενεργή θέση':'— · Λείπει κόστος ή τιμή'));
    card.append(finance);mobile.append(card);
  });
  if(!coins.length){desktop.append(div('empty-list','Δεν βρέθηκαν νομίσματα.'));mobile.append(div('empty-list','Δεν βρέθηκαν νομίσματα.'));}
  dom['coins-desktop'].replaceChildren(desktop);dom['coins-mobile'].replaceChildren(mobile);
}
function chartDayName(){return ({1:'24 ώρες',7:'7 ημέρες',30:'30 ημέρες',0:'Όλο το ιστορικό'})[state.chartDays]||'Επιλεγμένο διάστημα';}
function selectChartHistory(){
  const all=(state.snapshot&&Array.isArray(state.snapshot.history)?state.snapshot.history:[])
   .filter(p=>Number.isFinite(Date.parse(p.at))&&Number.isFinite(+p.usd)&&Number.isFinite(+p.eur)&&+p.usd>0&&+p.eur>0)
   .sort((a,b)=>Date.parse(a.at)-Date.parse(b.at));
  const end=Date.now(),start=state.chartDays?end-state.chartDays*86400000:0;
  return all.filter(p=>Date.parse(p.at)>=start&&Date.parse(p.at)<=end+120000);
}
function updateChartStats(data){
  const stats=dom['chart-stats'];stats.replaceChildren();
  const period=chartDayName();
  if(!data.length){stats.append(div('',period+' · 0 πραγματικές καταγραφές'));text('chart-range',period+' · Χωρίς δεδομένα');
    text('chart-detail','Δεν υπάρχουν πραγματικές καταγραφές στο επιλεγμένο διάστημα.');return;}
  const usd=state.currency==='USD';const vals=data.map(p=>+(usd?p.usd:p.eur));const first=vals[0],last=vals[vals.length-1];
  const ch=first?(last/first-1)*100:0;const moneySymbol=usd?'$':'€';
  for(const [label,value,cls] of [['Διάστημα',period,''],['Άνοιγμα',moneySymbol+fmtNum(first,2),''],
   ['Υψηλό',moneySymbol+fmtNum(Math.max(...vals),2),''],['Χαμηλό',moneySymbol+fmtNum(Math.min(...vals),2),''],
   ['Τελευταίο',moneySymbol+fmtNum(last,2),''],['Μεταβολή',percent(ch),direction(ch)],['Μετρήσεις',String(data.length),'']]){
     const e=div('',label+': ');const strong=document.createElement('strong');strong.textContent=value;if(cls==='up')strong.className='positive';if(cls==='down')strong.className='negative';e.append(strong);stats.append(e);
   }
  const coverage=(Date.parse(data.at(-1).at)-Date.parse(data[0].at))/3600000;
  text('chart-range',period+' · '+data.length+' μετρήσεις · κάλυψη '+fmtNum(coverage,1)+' ώρες');
  if(state.selectedPoint<0)text('chart-detail',new Date(data.at(-1).at).toLocaleString('el-GR')+' · USD $'+fmtNum(data.at(-1).usd,2)+' · EUR €'+fmtNum(data.at(-1).eur,2));
}
function drawChart(){
  const data=selectChartHistory();
  document.querySelectorAll('[data-chart-days]').forEach(b=>{const isActive=+b.dataset.chartDays===state.chartDays;b.classList.toggle('active',isActive);b.setAttribute('aria-pressed',String(isActive));});
  if(state.selectedPoint>=data.length)state.selectedPoint=-1;
  // With fewer than three history points, let Chrome handle page pinch normally.
  dom['chart-wrap'].classList.toggle('pinch-enabled',data.length>2);
  const canvas=dom['history-chart'];const rect=canvas.getBoundingClientRect();const width=rect.width,height=rect.height;
  updateChartStats(data);
  dom['chart-placeholder'].hidden=data.length>0;
  dom['chart-placeholder'].textContent=data.length?'':'Δεν υπάρχουν πραγματικές τιμές για '+chartDayName()+'.';
  if(width<50||height<50)return;
  const dpr=Math.min(3,window.devicePixelRatio||1);canvas.width=Math.round(width*dpr);canvas.height=Math.round(height*dpr);
  const ctx=canvas.getContext('2d');ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,width,height);
  const pad={l:8,r:78,t:18,b:30},usableW=Math.max(20,width-pad.l-pad.r),usableH=Math.max(20,height-pad.t-pad.b);
  ctx.font='11px system-ui';ctx.textBaseline='middle';state.chartPoints=[];state.chartBounds={width,height,pad};
  if(!data.length)return;
  const v=p=>+(state.currency==='USD'?p.usd:p.eur);
  const allMin=Math.min(...data.map(v)),allMax=Math.max(...data.map(v));
  const spread=Math.max((allMax-allMin)*.13,Math.abs(allMax)*.008,.000001);
  const min=allMin-spread,max=allMax+spread;
  const lastStamp=Date.now();
  const actualStart=Date.parse(data[0].at),actualEnd=Date.parse(data.at(-1).at);
  const coverage=Math.max(1,actualEnd-actualStart);
  // Do not compress 17 hours of real data into a week of blank pixels.
  const useFullPeriod=state.chartDays&&coverage>=state.chartDays*86400000*.80&&state.chartZoom<=1;
  const margin=Math.max(120000,coverage*.04);
  const timeFrom=useFullPeriod?lastStamp-state.chartDays*86400000:actualStart-margin;
  const timeTo=useFullPeriod?lastStamp:actualEnd+margin;
  const points=data.map((p)=>({at:p.at,value:v(p),usd:+p.usd,eur:+p.eur,
   x:pad.l+(Date.parse(p.at)-timeFrom)/Math.max(1,timeTo-timeFrom)*usableW,
   y:pad.t+(max-v(p))/(max-min)*usableH}));
  let displayed=points;
  if(state.chartZoom>1&&points.length>2){const take=Math.max(2,Math.ceil(points.length/state.chartZoom));displayed=points.slice(-take);}
  const xfrom=state.chartZoom>1&&displayed.length>1?Date.parse(displayed[0].at):timeFrom;
  const xto=state.chartZoom>1&&displayed.length>1?Date.parse(displayed.at(-1).at):timeTo;
  displayed=displayed.map(p=>({...p,x:pad.l+(Date.parse(p.at)-xfrom)/Math.max(1,xto-xfrom)*usableW}));
  state.chartPoints=displayed;
  for(let i=0;i<4;i++){let y=pad.t+i*usableH/3;ctx.strokeStyle='#26364b';ctx.setLineDash([3,5]);ctx.beginPath();ctx.moveTo(pad.l,y);ctx.lineTo(width-pad.r+8,y);ctx.stroke();ctx.fillStyle='#8ba2bd';ctx.setLineDash([]);ctx.fillText(fmtNum(max-i*(max-min)/3,Math.abs(max)<1?5:2),width-pad.r+14,y);}
  const gradient=ctx.createLinearGradient(0,pad.t,0,height-pad.b);gradient.addColorStop(0,'rgba(57,194,227,.29)');gradient.addColorStop(1,'rgba(57,194,227,.015)');
  if(displayed.length>=2){ctx.beginPath();ctx.moveTo(displayed[0].x,height-pad.b);for(const p of displayed)ctx.lineTo(p.x,p.y);ctx.lineTo(displayed.at(-1).x,height-pad.b);ctx.closePath();ctx.fillStyle=gradient;ctx.fill();
    ctx.beginPath();displayed.forEach((p,i)=>i?ctx.lineTo(p.x,p.y):ctx.moveTo(p.x,p.y));ctx.lineWidth=2.4;ctx.strokeStyle='#49c5ec';ctx.shadowColor='#49c5ec55';ctx.shadowBlur=9;ctx.stroke();ctx.shadowBlur=0;}
  else{const p=displayed[0];ctx.beginPath();ctx.arc(p.x,p.y,4,0,Math.PI*2);ctx.fillStyle='#49c5ec';ctx.fill();}
  ctx.fillStyle='#7892b0';ctx.textAlign='left';ctx.fillText(new Date(xfrom).toLocaleDateString('el-GR'),pad.l,height-11);ctx.textAlign='right';ctx.fillText(new Date(xto).toLocaleDateString('el-GR'),width-pad.r,height-11);
  if(state.selectedPoint>=0&&state.selectedPoint<displayed.length){const p=displayed[state.selectedPoint];ctx.strokeStyle='#7ccaf0';ctx.setLineDash([3,3]);ctx.beginPath();ctx.moveTo(p.x,pad.t);ctx.lineTo(p.x,height-pad.b);ctx.stroke();ctx.setLineDash([]);ctx.beginPath();ctx.arc(p.x,p.y,5,0,Math.PI*2);ctx.fillStyle='#c1f2ff';ctx.fill();}
  if(data.length===1)text('chart-range',chartDayName()+' · μία πραγματική μέτρηση ('+new Date(data[0].at).toLocaleString('el-GR')+')');
}
function chartInteract(event){
  if(chartPinch.active && event.pointerType === 'touch')return;
  const pts=state.chartPoints;if(!pts.length)return;
  const rect=dom['history-chart'].getBoundingClientRect();const x=event.clientX-rect.left;
  let best=0,dist=Infinity;pts.forEach((p,i)=>{const d=Math.abs(p.x-x);if(d<dist){best=i;dist=d;}});
  state.selectedPoint=best;const p=pts[best];
  const val=p.value,base=pts[0].value,prev=best?pts[best-1].value:val;const pct=base?(val/base-1)*100:0;
  const date=new Date(p.at).toLocaleString('el-GR',{dateStyle:'medium',timeStyle:'medium'});
  const details=date+' · USD $'+fmtNum(p.usd,2)+' · EUR €'+fmtNum(p.eur,2)+' · από αρχή '+percent(pct)+' · από προηγ. '+(state.currency==='USD'?'$':'€')+fmtNum(val-prev,2);
  text('chart-detail',details);
  const tooltip=dom['chart-tooltip'];tooltip.textContent=date+'\nUSD $'+fmtNum(p.usd,2)+' · EUR €'+fmtNum(p.eur,2)+'\nΑπό αρχή '+percent(pct)+' · Δ '+(state.currency==='USD'?'$':'€')+fmtNum(val-base,2);
  tooltip.hidden=false;tooltip.style.left=Math.max(5,Math.min(rect.width-205,p.x+12))+'px';tooltip.style.top=Math.max(4,p.y-80)+'px';drawChart();
}
async function refresh(afterEdit=false){
  if(state.busy||state.portfolioFetchBusy||(state.editBusy&&!afterEdit)||!state.token||navigator.onLine===false)return;const refreshToken=state.token;state.busy=true;dom.refresh.disabled=true;
  try{
    const snapshot=validateSnapshot(await getPrivateJson(refreshToken,SNAPSHOT_URL));
    if(state.token!==refreshToken)return;const portfolio=await readPrivatePortfolio(refreshToken);
    const latest=overlayPrivateHoldings(snapshot,portfolio);
    let basis=portfolio.basis,error='';
    if(!basis){try{basis=await getOptionalCostBasis(refreshToken);}catch(e){error=e.message||'Σφάλμα λήψης τιμών αγοράς';}}
    if(state.token!==refreshToken)return;state.offline=false;applyCloudView(latest);state.portfolioRevision=portfolio.revision;adoptPrivateMeta(portfolio);
    state.holdingsCheckedAt=Date.now();state.holdingsSyncError='';
    state.costBasis=basis;state.costBasisError=error;render();void mpOfflineSave(true);
    void refreshMarketPrices();
  }
  catch(e){state.holdingsSyncError='Cloud';window.cpmFeed?.();setStatus('fail','Σφάλμα Cloud');text('last-updated','Δεν ήταν δυνατή η νέα λήψη: '+e.message+' · Προβάλλονται οι τελευταίες τιμές');}
  finally{state.busy=false;dom.refresh.disabled=false;}
}
async function refreshPrivatePositions(){
  if(state.busy||state.editBusy||state.offline||state.portfolioFetchBusy||!state.token||navigator.onLine===false||document.hidden)return;
  state.portfolioFetchBusy=true;
  const token=state.token;
  try{
    const portfolio=await readPrivatePortfolio(token);
    if(token!==state.token||!state.cloudSnapshot||state.busy)return;
    state.holdingsCheckedAt=Date.now();state.holdingsSyncError='';adoptPrivateMeta(portfolio);renderSharedTargets();
    if(portfolio.revision===state.portfolioRevision&&portfolio.basis!==null){
      if(dom['holdings-sync-status'])dom['holdings-sync-status'].textContent='ΘΕΣΕΙΣ + ΚΟΣΤΟΣ: Private GitHub · έλεγχος '+new Date(state.holdingsCheckedAt).toLocaleTimeString('el-GR',{hour:'2-digit',minute:'2-digit'});
      window.cpmFeed?.();
      return;
    }
    let basis=portfolio.basis,error='';
    if(!basis){try{basis=await getOptionalCostBasis(token);}catch(e){error=e.message||'Σφάλμα κόστους';}}
    if(token!==state.token||state.busy)return;
    const synced=overlayPrivateHoldings(state.cloudSnapshot,portfolio);
    applyCloudView(synced);
    state.portfolioRevision=portfolio.revision;
    state.costBasis=basis;state.costBasisError=error;
    render();void mpOfflineSave(true);void refreshMarketPrices();
  }catch(e){if(token===state.token){state.holdingsSyncError=String(e.message||'network error').slice(0,85);setStatus('warn','Holdings sync pending');window.cpmFeed?.();if(dom['holdings-sync-status'])dom['holdings-sync-status'].textContent='ΘΕΣΕΙΣ: αναμονή · '+state.holdingsSyncError;}}
  finally{state.portfolioFetchBusy=false;}
}

// Local, read-only decision support. Assumptions are displayed, never forecast as facts.
const advisorIds=['advisor-action','advisor-source','advisor-target','advisor-amount','advisor-fee','advisor-slippage','advisor-stress','advisor-result'];
const advisorDom=Object.fromEntries(advisorIds.map(id=>[id,document.getElementById(id)]));
function advisorPositions(){
  const list=state.snapshot?.coins||[];
  return list.map(c=>({symbol:String(c.symbol||'').toUpperCase(),qty:Number(c.amount),price:Number(c.price_usd)}))
    .filter(c=>c.symbol&&Number.isFinite(c.qty)&&c.qty>=0&&Number.isFinite(c.price)&&c.price>0)
    .map(c=>({...c,value:c.qty*c.price}));
}
function advisorStats(positions){
  const total=positions.reduce((n,c)=>n+c.value,0);
  if(!(total>0))throw Error('Δεν υπάρχουν επαρκείς πρόσφατες τιμές.');
  const weights=positions.map(c=>({symbol:c.symbol,weight:c.value/total})).sort((a,b)=>b.weight-a.weight);
  return {total,weights,top3:weights.slice(0,3).reduce((v,c)=>v+c.weight,0)*100,
    hhi:weights.reduce((v,c)=>v+c.weight*c.weight,0)};
}
function advisorWhatIf(positions,{action='hold',source='',target='',amount=0,fee=0.2,slippage=0.3,stress=0}={}){
  if(!['hold','swap','buy'].includes(action))throw Error('Άγνωστη ενέργεια');
  for(const x of [amount,fee,slippage,stress])if(!Number.isFinite(x))throw Error('Μη έγκυρος αριθμός.');
  if(fee<0||slippage<0||fee>20||slippage>20||stress< -100||stress>1000)throw Error('Εκτός ορίων κόστος ή stress.');
  const after=positions.map(c=>({...c}));const before=advisorStats(positions);
  const dest=after.find(c=>c.symbol===target),src=after.find(c=>c.symbol===source);
  let cost=0;
  if(action!=='hold'){
    if(!(amount>0)||!dest)throw Error('Επίλεξε διαθέσιμο νόμισμα και θετικό ποσό USD.');
    if(action==='swap'&&(!src||src.symbol===target||src.value+1e-8<amount))throw Error('Επίλεξε διαφορετική πηγή με επαρκές υπόλοιπο.');
    cost=amount*(fee+slippage)/100;
    const received=amount-cost;
    if(action==='swap'){src.qty-=amount/src.price;src.value-=amount;}
    dest.qty+=received/dest.price;dest.value+=received;
  }
  const stats=advisorStats(after);
  const stressed=stats.total*(1+stress/100);
  return {before,after:stats,cost,positions:after,stressed,stress};
}
function advisorParams(){return {action:advisorDom['advisor-action'].value,
  source:advisorDom['advisor-source'].value,target:advisorDom['advisor-target'].value,
  amount:Number(advisorDom['advisor-amount'].value),fee:Number(advisorDom['advisor-fee'].value),
  slippage:Number(advisorDom['advisor-slippage'].value),stress:Number(advisorDom['advisor-stress'].value)};}
function advisorRenderContext(){
  const list=advisorPositions(),symbols=list.map(c=>c.symbol),existing=Array.from(advisorDom['advisor-target'].options).map(o=>o.value);
  if(symbols.join('|')!==existing.join('|')){
    for(const id of ['advisor-source','advisor-target']){
      const select=advisorDom[id],prev=select.value;select.replaceChildren();
      for(const sym of symbols){const op=document.createElement('option');op.value=sym;op.textContent=sym;select.append(op);}
      if(symbols.includes(prev))select.value=prev;
    }
    if(symbols.length>1&&advisorDom['advisor-source'].value===advisorDom['advisor-target'].value)advisorDom['advisor-target'].value=symbols[1];
  }
}
function advisorWrite(lines){
  advisorDom['advisor-result'].textContent=lines.join('\n');

}
// An advanced explanation layer keeps all calculations local and read-only.
// Previous basic forms remain available, but their results now use the same
// guarded analytical engine as the natural-language conversation.
let advisorLastSpoken='';
let advisorChatTurn=0;
let advisorPreviousQuestion='';
function advisorShowAnswer(answer, question=''){
  const response=typeof answer==='string'?{text:answer,spoken:answer,cards:[]}: {...answer};
  advisorLastSpoken=String(response.spoken||'');
  const analysis=!['social','unknown'].includes(response.intent);
  if(analysis&&state.marketAt===0){
    response.text+='\n\nΠηγή: τελευταίο διαθέσιμο cloud snapshot, όχι επιβεβαιωμένη ζωντανή τιμή.';
  }else if(analysis&&Date.now()-state.marketAt>20*60*1000){
    response.text+='\n\nΠροσοχή: οι διαθέσιμες τιμές είναι παλιότερες από 20 λεπτά.';
  }
  if(question&&analysis)advisorPreviousQuestion=question;
  const report=document.getElementById('advisor-report-container');
  if(report){report.hidden=!analysis;report.open=false;}
  advisorWrite([analysis?response.text:'']);
  const chat=document.getElementById('advisor-conversation');
  if(chat){
    const empty=chat.querySelector('.advisor-empty');if(empty)empty.remove();
    if(question){
      const msg=document.createElement('div');msg.className='advisor-chat-message user';
      const who=document.createElement('strong');who.textContent='Εσύ';
      const words=document.createElement('span');words.textContent=question;
      msg.append(who,words);chat.append(msg);
    }
    const reply=document.createElement('div');reply.className='advisor-chat-message assistant';
    const label=document.createElement('strong');label.textContent='AI Advisor';reply.append(label);
    const body=document.createElement('div');body.textContent=String(response.text||response.spoken||'');
    reply.append(body);chat.append(reply);
    while(chat.children.length>40)chat.firstElementChild.remove();
    chat.scrollTop=chat.scrollHeight;
  }
  const cards=document.getElementById('advisor-strategy-cards');
  if(cards){cards.replaceChildren();for(const item of response.cards||[]){
    const card=document.createElement('div');card.className='advisor-strategy-card';
    const heading=document.createElement('strong');heading.textContent=item.title;
    const detail=document.createElement('small');detail.textContent=item.label;
    const note=document.createElement('span');note.textContent=item.note;
    card.append(heading,detail,note);cards.append(card);
  }}
}
function advisorClearConversation(purge=true){
  advisorChatTurn++;
  advisorHistory=[];
  if(purge)forgetHistory();
  advisorPreviousQuestion='';advisorLastSpoken='';



  const chat=document.getElementById('advisor-conversation');
  if(chat){chat.replaceChildren();const empty=document.createElement('p');
    empty.className='advisor-empty';empty.textContent='Νέα συνομιλία. Τι θα ήθελες να συζητήσουμε;';chat.append(empty);}
  const report=document.getElementById('advisor-report-container');if(report){report.hidden=true;report.open=false;}
  const output=document.getElementById('advisor-result');if(output)output.textContent='';
  const cards=document.getElementById('advisor-strategy-cards');if(cards)cards.replaceChildren();
  const local=document.getElementById('local-llm-output');if(local){local.hidden=true;local.textContent='';}
  if(advisorQuestion)advisorQuestion.value='';

  if(advisorVoiceStatus)advisorVoiceStatus.textContent='Νέα συνομιλία · χωρίς αλλαγές στο χαρτοφυλάκιο.';
}
function advisorBeforeQuestion(){
  advisorChatTurn++;advisorLastSpoken='';

  const local=document.getElementById('local-llm-output');if(local){local.hidden=true;local.textContent='';}
  const report=document.getElementById('advisor-report-container');if(report){report.hidden=true;report.open=false;}
  const cards=document.getElementById('advisor-strategy-cards');if(cards)cards.replaceChildren();
  const output=document.getElementById('advisor-result');if(output)output.textContent='';
}
document.getElementById('advisor-clear')?.addEventListener('click',advisorClearConversation);

function advisorAdvanced(query,params=advisorParams()){
  advisorBeforeQuestion();
  advisorRenderContext();
  const list=advisorPositions();
  // Overrides are assumptions, not permanent data or trade instructions.
  const answer=window.CPMAdvisor.explain(list,query,params);
  advisorShowAnswer(answer,query);
  advisorVoiceStatus.textContent='Ανάλυση από πραγματικά διαθέσιμα δεδομένα · χωρίς εντολή συναλλαγής.';
}
function advisorSimulate(){
  advisorBeforeQuestion();
  try{
    const p=advisorParams();const list=advisorPositions();
    if(!Number.isFinite(p.stress)||p.stress< -100||p.stress>1000)throw Error('Το Stress % πρέπει να είναι από -100 έως +1000.');
    const sim=window.CPMAdvisor.simulate(list,p);
    const title=p.action==='hold'?'Διακράτηση':p.action==='buy'?`Αγορά ${p.target}`:`${p.source} → ${p.target}`;
    const summary=p.action==='hold'?'Η διακράτηση δεν δημιουργεί νέα έξοδα.':
      `Για ${title} με ${Number(p.amount).toFixed(2)} δολάρια, τα εκτιμώμενα έξοδα είναι ${sim.cost.toFixed(2)} δολάρια.`;
    const report=[summary,'',
      `Τρέχουσα αποτίμηση: $${sim.before.total.toFixed(2)}`,
      `Μετά τη θεωρητική κίνηση: $${sim.after.total.toFixed(2)}${p.action==='buy'?' (με νέο κεφάλαιο)':''}`,
      `Top 3: ${(sim.before.top3*100).toFixed(1)}% → ${(sim.after.top3*100).toFixed(1)}%`,
      `Συγκέντρωση HHI: ${sim.before.hhi.toFixed(4)} → ${sim.after.hhi.toFixed(4)}`,
      `Γενική υποθετική πτώση 25%: $${sim.outcomes.broad_down.toFixed(2)}`,
      `Υποθετική πτώση 45% μόνο στη μεγαλύτερη σημερινή θέση: $${sim.outcomes.single_down.toFixed(2)}`,
      `Γενική υποθετική άνοδος 15%: $${sim.outcomes.broad_up.toFixed(2)}`,
      `Προσωπικό stress ${p.stress>=0?'+':''}${p.stress.toFixed(1)}% σε όλα: $${(sim.after.total*(1+p.stress/100)).toFixed(2)}`,
      '','Οι παραδοχές δεν είναι πρόβλεψη και δεν περιλαμβάνουν φόρους, πλήρη προσωπική βάση κόστους ή πραγματικό order book. Δεν πραγματοποιήθηκε συναλλαγή.'];
    advisorShowAnswer({text:report.join('\n'),spoken:summary,cards:[]},'Προσομοίωση: '+title);
  }catch(e){advisorShowAnswer({text:'Δεν έγινε προσομοίωση: '+e.message,spoken:'Η προσομοίωση δεν ολοκληρώθηκε.',cards:[]});}
}
function advisorAnalyze(){
  advisorBeforeQuestion();
  try{
    const goal=document.getElementById('advisor-goal')?.value||'balanced';
    const prompts={balanced:'Σύγκρινε 3 επιλογές για καλύτερη ισορροπία',diversify:'Πώς να μειώσω τη συγκέντρωση;',
      resilience:'Πώς να μειώσω το ρίσκο από πτώση της μεγαλύτερης θέσης;',fees:'Πώς να αποφύγω άσκοπες προμήθειες;'};
    advisorAdvanced(prompts[goal]);
  }catch(e){advisorShowAnswer({text:'Δεν υπάρχουν επαρκή στοιχεία για ανάλυση: '+e.message,spoken:'Η ανάλυση δεν ολοκληρώθηκε.',cards:[]});}
}
advisorDom['advisor-analyze']=document.getElementById('advisor-analyze');
advisorDom['advisor-simulate']=document.getElementById('advisor-simulate');
advisorDom['advisor-analyze'].addEventListener('click',advisorAnalyze);
advisorDom['advisor-simulate'].addEventListener('click',advisorSimulate);

const advisorVoiceStatus=document.getElementById('advisor-voice-status');
const advisorQuestion=document.getElementById('advisor-question');
let advisorHistory=[];
const MARKET_IDS={BTC:'bitcoin',ETH:'ethereum',SOL:'solana',POL:'polygon-ecosystem-token',MATIC:'polygon-ecosystem-token',LTC:'litecoin',TAO:'bittensor',SUI:'sui',LINK:'chainlink',NEAR:'near',HYPE:'hyperliquid',SEI:'sei-network',HBAR:'hedera-hashgraph',AVAX:'avalanche-2',ONDO:'ondo-finance',KAS:'kaspa',XRP:'ripple',ADA:'cardano',DOGE:'dogecoin',BNB:'binancecoin'};
function canonicalId(symbol,id){return symbol==='POL'&&id==='pol'?'polygon-ecosystem-token':symbol==='LTC'&&id==='ltc'?'litecoin':id;}
async function marketResearch(question,allowPositions=true){
 const map={...MARKET_IDS};for(const c of (allowPositions?state.snapshot?.coins:[])||[])map[c.symbol]=canonicalId(c.symbol,c.id);
 const words=question.toUpperCase().match(/[A-Z0-9]+/g)||[];if(words.includes('POLYGON'))words.push('POL');
 let symbols=[...new Set(words.filter(x=>map[x]))];if(allowPositions&&!symbols.length&&/portfolio|χαρτοφυλ|πτώσ|ptos|αγορ|ευκαιρ|risk|ρίσκ/i.test(question))symbols=(state.snapshot?.coins||[]).map(c=>c.symbol).slice(0,12);
 if(!symbols.length)return 'Για ανάλυση χωρίς γλωσσικό μοντέλο, όρισε το κρυπτονόμισμα ή ζήτησε ανάλυση χαρτοφυλακίου.';
 symbols=[...new Set([...symbols,'BTC'])];const ids=[...new Set(symbols.map(x=>map[x]))];
 const url='https://api.coingecko.com/api/v3/coins/markets?'+new URLSearchParams({vs_currency:'usd',ids:ids.join(','),price_change_percentage:'24h,7d,30d',sparkline:'false'});
 if(Date.now()<marketCooldown.CoinGecko||state.marketBusy||Date.now()-state.lastMarketAttempt<15000)throw Error('CoinGecko: αναμονή ορίου αιτημάτων');state.lastMarketAttempt=Date.now();const response=await fetch(url,{signal:AbortSignal.timeout(15000),cache:'no-store',credentials:'omit'});if(response.status===429)marketCooldown.CoinGecko=Date.now()+300000;if(!response.ok)throw Error('CoinGecko HTTP '+response.status);const data=await response.json();const dict=Object.fromEntries(data.map(x=>[x.id,x]));const pct=x=>typeof x==='number'&&Number.isFinite(x)?x.toFixed(2)+'%':'—';
 const lines=['Ανάλυση αγοράς · '+new Date().toISOString(),'Πηγή: '+url];
 for(const sym of symbols){const d=dict[map[sym]];if(!d||!Number.isFinite(d.current_price)){lines.push(sym+': ανεπαρκή δεδομένα');continue;}const age=(Date.now()-Date.parse(d.last_updated))/1000;if(!Number.isFinite(age)||age < -60||age>3600){lines.push(sym+': παλιά ή μη χρονοσημασμένη τιμή· δεν αξιολογείται.');continue;}lines.push(`${sym}: $${d.current_price} · 24h ${pct(d.price_change_percentage_24h)} · 7ημ ${pct(d.price_change_percentage_7d_in_currency)} · 30ημ ${pct(d.price_change_percentage_30d_in_currency)} · από ATH ${pct(d.ath_change_percentage)} · ενημέρωση ${d.last_updated||'άγνωστη'}`);if(d.market_cap>0&&d.fully_diluted_valuation>0)lines.push('FDV/κεφαλαιοποίηση: '+(d.fully_diluted_valuation/d.market_cap).toFixed(2)+'× (όχι πρόγραμμα unlocks)');if(d.market_cap>0&&typeof d.total_volume==='number')lines.push('Όγκος/κεφαλαιοποίηση: '+pct(d.total_volume/d.market_cap*100)+' (όχι βάθος order book)');if(typeof d.price_change_percentage_24h==='number'&&typeof dict.bitcoin?.price_change_percentage_24h==='number'&&sym!=='BTC')lines.push('Σχετική μεταβολή έναντι BTC: '+(d.price_change_percentage_24h-dict.bitcoin.price_change_percentage_24h).toFixed(2)+' ποσοστιαίες μονάδες.');if(d.price_change_percentage_24h<=-10||d.price_change_percentage_7d_in_currency<=-20||d.price_change_percentage_30d_in_currency<=-30)lines.push('Έντονη διόρθωση. Δεν είναι από μόνη της ευκαιρία αγοράς. Χρειάζεται έλεγχος αιτίας, θεμελιωδών, unlocks και ρευστότητας.');if(sym==='POL')lines.push('Polygon: έλεγχος υιοθέτησης, AggLayer, εκπομπών, ζήτησης POL και ανταγωνισμού L2. Επίσημη πηγή προς έλεγχο: https://polygon.technology/blog');}
 lines.push('Σενάρια: αισιόδοξο — επιβεβαιωμένη ζήτηση και σταθεροποίηση· βασικό — αβεβαιότητα και έλεγχος κόστους· δυσμενές — περαιτέρω πτώση ή επιδείνωση θεμελιωδών. Δεν έχουν επαληθευτεί ειδήσεις ή ημερομηνίες roadmap. Δεν είμαι χρηματοοικονομικός σύμβουλος.');return lines.join('\n');
}
async function advisorAskNatural(){
 const raw=advisorQuestion.value.trim();if(!raw)return;
 advisorBeforeQuestion();const turn=advisorChatTurn;advisorQuestion.value='';
 const key=document.getElementById('groq-key').value.trim();const share=document.getElementById('advisor-share').checked;
 const holdings=(state.snapshot?.coins||[]).map(c=>({symbol:c.symbol,amount:c.amount,price_usd:c.price_usd??null,price_eur:c.price_eur??null}));
 const normalized=raw.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[?!. ]+$/,'');
 let answer='';
 if(/^(τι εχω|τι εχω στο χαρτοφυλακιο(?: μου)?|τι εχω στο portfolio|ti ex[ow]|ti ex[ow] sto (?:portfolio|xartofylakio)(?: mou)?|poia (?:coins|crypto|nomismata) ex[ow])$/.test(normalized)){
  const active=holdings.filter(c=>Number(c.amount)>0);answer=active.length?'Έχεις '+active.length+' καταχωρισμένες θέσεις: '+active.map(c=>c.symbol+': '+c.amount).join(', ')+'.':'Δεν υπάρχουν φορτωμένες θετικές ποσότητες.';
 }else if(!key){try{const local=window.CPMAdvisor.explain(advisorPositions(),raw,advisorParams());answer=local.text;}catch(e){answer='Τοπική ανάλυση: '+e.message;}if(!answer)answer='Η ελεύθερη συνομιλία απαιτεί δωρεάν Groq API key.';}
 else{
  advisorVoiceStatus.textContent=share?'AI · με πρόσβαση στις θέσεις':'AI · χωρίς πρόσβαση στις θέσεις';
  let market='';try{market=await marketResearch(raw,share);}catch(e){market='Δεν ήταν διαθέσιμες οι τιμές αγοράς.';}
  if(turn!==advisorChatTurn||(share&&!document.getElementById('advisor-share').checked))return;const context=share?JSON.stringify(holdings):'Δεν έχει δοθεί άδεια πρόσβασης στις θέσεις.';
  const messages=[{role:'system',content:'Είσαι ο αναλυτής του χαρτοφυλακίου. Κατανόησε Greeklish, λάθη και ελληνικά. Απάντησε φυσικά ελληνικά, 40–90 λέξεις, συμπέρασμα πρώτο. Χρησιμοποίησε τις τρέχουσες θέσεις της εφαρμογής αντί παλιών μηνυμάτων. Μην επαναλαμβάνεις τον πίνακα. Για swap σύγκρινε προοπτική, κίνδυνο, κόστος και διακράτηση. Πτώση δεν σημαίνει αυτόματα ευκαιρία. Μην επινοείς νέα ή τιμές. Δεν υπάρχει ζωντανή έρευνα ειδήσεων. Δεν εκτελείς συναλλαγές. Δεν είσαι χρηματοοικονομικός σύμβουλος. Μόνο ελληνικό και λατινικό αλφάβητο, απλό κείμενο. Μην συγχέεις ATH με 30 ημέρες. Χρησιμοποίησε το ζητούμενο ποσό και μόνο επιβεβαιωμένα τέλη.'},...(share?advisorHistory.slice(-16):[]),{role:'user',content:'Τρέχουσες καταχωρισμένες θέσεις (τιμές τελευταίου στιγμιότυπου): '+context+'\nΔεδομένα αγοράς: '+market+'\nΕρώτηση: '+raw}];
  try{const res=await fetch('https://api.groq.com/openai/v1/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({model:'openai/gpt-oss-120b',messages,max_completion_tokens:2200,reasoning_effort:'medium',include_reasoning:false}),signal:AbortSignal.timeout(55000)});if(!res.ok)throw Error('HTTP '+res.status);const result=await res.json();const content=result.choices?.[0]?.message?.content;if(typeof content!=='string'||!content.trim())throw Error('Κενή απάντηση');if([...content].some(ch=>/\p{L}/u.test(ch)&&!/[\p{Script=Greek}\p{Script=Latin}]/u.test(ch)))throw Error('Μη αποδεκτή γλώσσα απάντησης');answer=content.trim().replace(/\*\*([^*\n]+)\*\*/g,'$1').replace(/^#{1,6}\s+/gm,'');}catch(e){answer='Το online AI δεν απάντησε ('+e.message+'). Έλεγξε το κλειδί και τα δωρεάν όρια.';}
 }
 if(turn!==advisorChatTurn)return;
 if(key&&share){advisorHistory.push({role:'user',content:raw},{role:'assistant',content:answer});advisorHistory=advisorHistory.slice(-30);void saveHistory();}
 else if(key&&!answer.startsWith('Έχεις ')){advisorHistory.push({role:'user',content:raw},{role:'assistant',content:answer});advisorHistory=advisorHistory.slice(-30);void saveHistory();}
 advisorShowAnswer({text:answer,cards:[],intent:'research'},raw);advisorVoiceStatus.textContent='Ολοκληρώθηκε · χωρίς συναλλαγές';
}
document.getElementById('advisor-ask').addEventListener('click',advisorAskNatural);
advisorQuestion.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();advisorAskNatural();}});
document.querySelectorAll('[data-advisor-prompt]').forEach(btn=>btn.addEventListener('click',()=>{
 advisorQuestion.value=btn.dataset.advisorPrompt;advisorAskNatural();
 document.getElementById('advisor-conversation')?.scrollIntoView({behavior:'smooth',block:'nearest'});
}));



function logout(){state.investmentResearch=null;renderInvestmentResearch(null,[]);smaClear();targetEl("banner").hidden=true;targetDraftSha=null;for(const k of ["price","drop","priority"])targetEl(k).value="";targetEl("list").replaceChildren();targetEl("coin").replaceChildren();targetEl("coin").dataset.key="";targetEl("status").textContent="";state.targets=[];state.targetLatches.clear();state.portfolioSha=null;draftSha=null;draftRevision=null;const targetNotice=document.getElementById("target-notice");if(targetNotice)targetNotice.textContent="";VaultAccess?.clear();mobileReset();mpOfflineClear();state.offline=false;document.getElementById('groq-key').value='';advisorClearConversation(false);historyKey=null;historySalt=null;document.getElementById('history-password').value='';document.getElementById('advisor-share').checked=false;draftRevision=null;state.portfolioRevision=null;for(const id of ['edit-symbol','edit-id','edit-amount','edit-cost'])document.getElementById(id).value='';sessionStorage.removeItem(SESSION_KEY);localStorage.removeItem(VAULT_KEY);state.token='';state.snapshot=null;state.cloudSnapshot=null;state.marketAt=0;state.lastMarketAttempt=0;state.marketRetryAt=0;state.marketError='';state.costBasis=null;dom.dashboard.hidden=true;dom['mobile-dock'].hidden=true;dom['login-screen'].hidden=false;dom.token.value='';dom['unlock-pass'].value='';dom['remember-pass'].value='';dom.remember.checked=false;dom['remember-pass-wrap'].hidden=true;dom['setup-section'].hidden=false;dom['unlock-section'].hidden=true;clearError();setStatus('','Αποσυνδεδεμένο');}
dom.connect.addEventListener('click',()=>{const token=dom.token.value.trim();if(!token){showError('Συμπλήρωσε το GitHub token.');return;}const password=dom.remember.checked?dom['remember-pass'].value:'';if(dom.remember.checked&&password.length<8){showError('Ο κωδικός αποθήκευσης πρέπει να έχει τουλάχιστον 8 χαρακτήρες.');return;}beginSession(token,password);});
dom.token.addEventListener('keydown',e=>{if(e.key==='Enter')dom.connect.click()});
dom.remember.addEventListener('change',()=>dom['remember-pass-wrap'].hidden=!dom.remember.checked);
dom.unlock.addEventListener('click',async()=>{try{clearError();const password=dom['unlock-pass'].value;const token=await unlockEncryptedToken(password);dom['unlock-pass'].value='';void beginSession(token,'',password);}catch(e){showError(e.message);}});
dom['unlock-pass'].addEventListener('keydown',e=>{if(e.key==='Enter')dom.unlock.click()});
dom['use-new-token'].addEventListener('click',()=>{VaultAccess?.clear();mpOfflineClear();localStorage.removeItem(VAULT_KEY);dom['unlock-section'].hidden=true;dom['setup-section'].hidden=false;clearError();});
dom.refresh.addEventListener('click',async()=>{await refresh();if(state.token)await refreshMarketPrices();});
dom['usd-btn'].addEventListener('click',()=>{state.currency='USD';state.selectedPoint=-1;render();});
dom['eur-btn'].addEventListener('click',()=>{state.currency='EUR';state.selectedPoint=-1;render();});
dom.search.addEventListener('input',renderCoins);dom.sort.addEventListener('change',renderCoins);
dom['analysis-select'].addEventListener('change',renderInsights);
document.querySelectorAll('[data-chart-days]').forEach(button=>button.addEventListener('click',()=>{
  state.chartDays=+button.dataset.chartDays;state.chartZoom=1;state.selectedPoint=-1;dom['chart-tooltip'].hidden=true;drawChart();
}));
dom['chart-zoom-in'].addEventListener('click',()=>{state.chartZoom=Math.min(16,state.chartZoom*1.5);state.selectedPoint=-1;drawChart();});
dom['chart-zoom-out'].addEventListener('click',()=>{state.chartZoom=Math.max(1,state.chartZoom/1.5);state.selectedPoint=-1;drawChart();});
dom['chart-reset'].addEventListener('click',()=>{state.chartZoom=1;state.selectedPoint=-1;dom['chart-tooltip'].hidden=true;drawChart();});
dom['history-chart'].addEventListener('wheel',e=>{if(!state.chartPoints.length)return;e.preventDefault();state.chartZoom=Math.max(1,Math.min(16,state.chartZoom*(e.deltaY<0?1.4:1/1.4)));state.selectedPoint=-1;drawChart();},{passive:false});
// Pinch with two fingers changes the chart time window. Single-finger vertical
// scrolling remains available; page zoom also remains enabled outside the chart.
function chartTouchDistance(touches){
  const dx=touches[0].clientX-touches[1].clientX;
  const dy=touches[0].clientY-touches[1].clientY;
  return Math.hypot(dx,dy);
}
function chartPinchStart(e){
  if(e.touches.length!==2 || state.chartPoints.length<3)return;
  chartPinch.active=true;
  chartPinch.distance=Math.max(1,chartTouchDistance(e.touches));
  chartPinch.zoomAtStart=state.chartZoom;
  state.selectedPoint=-1;
  dom['chart-tooltip'].hidden=true;
}
function chartPinchMove(e){
  if(!chartPinch.active || e.touches.length!==2)return;
  // Prevent the browser's gesture only over this graph. The remaining page
  // supports native two-finger pinch zoom through the viewport setting.
  if(e.cancelable)e.preventDefault();
  const factor=chartTouchDistance(e.touches)/chartPinch.distance;
  const zoom=Math.max(1,Math.min(16,chartPinch.zoomAtStart*factor));
  if(Math.abs(zoom-state.chartZoom)>0.015){
    state.chartZoom=zoom;
    state.selectedPoint=-1;
    drawChart();
  }
}
function chartPinchEnd(e){
  if(e.touches.length<2)chartPinch.active=false;
}
dom['chart-wrap'].addEventListener('touchstart',chartPinchStart,{passive:true});
dom['chart-wrap'].addEventListener('touchmove',chartPinchMove,{passive:false});
dom['chart-wrap'].addEventListener('touchend',chartPinchEnd,{passive:true});
dom['chart-wrap'].addEventListener('touchcancel',()=>{chartPinch.active=false;},{passive:true});
dom['history-chart'].addEventListener('pointermove',chartInteract);
dom['history-chart'].addEventListener('pointerdown',chartInteract);
dom['history-chart'].addEventListener('pointerleave',e=>{if(e.pointerType==='touch')return;state.selectedPoint=-1;dom['chart-tooltip'].hidden=true;drawChart();});
window.addEventListener('resize',()=>{if(state.snapshot)drawChart();});
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&state.token){void refresh();}});window.addEventListener('online',()=>{if(state.token)void refresh();});window.addEventListener('offline',()=>{if(state.snapshot){setStatus('warn','Χωρίς σύνδεση · τελευταίες τιμές');mp('spot-status').textContent='Χωρίς σύνδεση · τελευταίες τιμές αναφοράς';}});
// Cloud snapshots can be slower than market quotes; they are fetched separately.
setInterval(()=>{if(state.token&&!document.hidden){void refreshMarketPrices();marketStatus();if(state.snapshot&&!marketQuotesFresh(state.snapshot))setStatus('warn','Τιμές αναφοράς · όχι επιβεβαιωμένα live');}},MARKET_INTERVAL_MS);
setInterval(()=>{if(state.token&&!document.hidden)void refresh()},300000);
setInterval(()=>{if(state.token&&!document.hidden)void refreshPrivatePositions()},HOLDINGS_INTERVAL_MS);
if('serviceWorker' in navigator&&location.hostname!=='appassets.androidplatform.net')window.addEventListener('load',()=>navigator.serviceWorker.register('./sw.js').catch(()=>{}));
// Mobile PRO: public market requests never contain credentials or portfolio quantities.
const mp=id=>document.getElementById('mp-'+id);
const mobilePro={cache:new Map(),generation:0,queue:Promise.resolve(),retry:{},last:{},prices:new Map(),moves:new Map(),identity:'',loaded:false,drawKey:'',selected:'',timer:null,spot:new Map(),spotBusy:false,spotAt:0,spotSession:0,alert:null,visible:false,unsupported:new Map(),coinbaseUnsupported:new Map(),historyAt:0,historyBusy:false,zoom:1,chartBars:[],chartRect:null};
function mobileRefreshMs(){return (Number(mp('refresh')?.value)||120)*1000;}
function mobileReset(){mobilePro.generation++;mobilePro.spotSession++;mobilePro.spot.clear();mobilePro.spotAt=0;mobilePro.alert=null;mobilePro.historyBusy=false;mobilePro.historyAt=0;mobilePro.identity='';mp('alert-status').textContent='Τοπική ειδοποίηση μόνο όσο η Αγορά PRO είναι ανοιχτή.';mp('alert-price').value='';mp('spot-status').textContent='Τιμές ανταλλακτηρίων: αναμονή.';mp('status').textContent='Επίλεξε περίοδο ή νόμισμα.';mp('quote-details').textContent='';mobilePro.loaded=false;mobilePro.cache.clear();mobilePro.prices.clear();mobilePro.moves.clear();mobilePro.drawKey='';mobilePro.zoom=1;mobilePro.chartBars=[];mobilePro.chartRect=null;clearTimeout(mobilePro.timer);mp('rows').replaceChildren();mp('result').textContent='';mp('indicators').textContent='';const c=mp('chart');c.getContext('2d').clearRect(0,0,c.width,c.height);}
function mpNum(v){return typeof v==='number'&&Number.isFinite(v)?v:null;}
function mpPeriod(){return Number(mp('period').value);}
function mpInterval(seconds){return seconds<=900?60:seconds<=14400?300:seconds<=1209600?3600:86400;}
function mpKey(c,seconds){return c.id+'|'+mpInterval(seconds);}
function mpHistoryReturn(bars,seconds){if(bars.length<2)return null;const last=bars.at(-1),target=last.t-seconds;const base=[...bars].reverse().find(b=>b.t<=target);if(!base||target-base.t>mpInterval(seconds)*1.5||base.c<=0)return null;return 100*(last.c/base.c-1);}
function mpNormalize(rows,source){const out=new Map();for(const r of Array.isArray(rows)?rows:[]){if(!Array.isArray(r)||r.length<5)continue;const a=source==='Kraken'?[r[0],r[1],r[2],r[3],r[4]]:[r[0],r[3],r[2],r[1],r[4]];const [t,o,h,l,c]=a.map(Number);if([t,o,h,l,c].every(Number.isFinite)&&t>0&&t<=Date.now()/1000+60&&l>0&&h>=Math.max(o,c)&&l<=Math.min(o,c))out.set(t,{t,o,h,l,c});}return [...out.values()].sort((a,b)=>a.t-b.t);}
async function mpPublic(url,provider,valid,extraHeaders={}){
  const allowed=()=>state.token&&!state.offline&&!document.hidden&&navigator.onLine!==false&&(typeof valid==='function'?valid():valid===mobilePro.generation);
  const task=async()=>{
    if(!allowed())throw Error('Ακυρώθηκε');
    const now=Date.now();if(now<(mobilePro.retry[provider]||0))throw Error('Προσωρινός περιορισμός API');
    const wait=Math.max(0,(provider==="CoinGecko"?6000:1600)-(now-(mobilePro.last[provider]||0)));
    if(wait)await new Promise(r=>setTimeout(r,wait));
    if(!allowed())throw Error('Ακυρώθηκε');
    mobilePro.last[provider]=Date.now();let r;
    try{r=await fetch(url,{credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(12000),headers:extraHeaders,redirect:provider==="CoinGecko"?"error":"follow"});}catch(e){mobilePro.retry[provider]=Date.now()+30000;throw e;}
    if([403,429,503].includes(r.status)||(provider==="CoinGecko"&&r.status===401)){
      const raw=r.headers.get('Retry-After');const seconds=raw&&/^\d+$/.test(raw)?Number(raw):0;const date=raw?Date.parse(raw):NaN;
      mobilePro.retry[provider]=Date.now()+Math.max(r.status===503?60000:300000,seconds*1000,Number.isFinite(date)?date-Date.now():0);
      if(provider==="CoinGecko")marketCooldown.CoinGecko=Math.max(marketCooldown.CoinGecko,mobilePro.retry[provider]);
      throw Error('Προσωρινός περιορισμός '+provider);
    }
    if(!r.ok)throw Error('HTTP '+r.status);return r.json();
  };
  const p=mobilePro.queue.then(task,task);mobilePro.queue=p.catch(()=>{});return p;
}
// BEGIN SMA25 SCANNER — identical calculations in smart_scanner.py
const SMA_WATCH=[['TAO','bittensor'],['NEAR','near'],['HYPE','hyperliquid'],['SOL','solana'],['RENDER','render-token'],['SUI','sui'],['ETH','ethereum'],['KAS','kaspa'],['BTC','bitcoin'],['XRP','ripple'],['XLM','stellar'],['AVAX','avalanche-2'],['ZEC','zcash']];
const SMA_DAY=86400,SMA_GRACE=2100,SMA_MAX_AGE=300;
const SMA_LABELS=['Κανονική','Παρακολούθηση','Έντονη απόκλιση','Ακραία απόκλιση'];
const smaNum=v=>typeof v==='number'&&Number.isFinite(v);
const smaEnd=now=>Math.floor((now-SMA_GRACE)/SMA_DAY);
function smaDaily(rows,now,maxDays=100){
  const out=new Map(),bad=new Set(),end=smaEnd(now);
  for(const row of Array.isArray(rows)?rows:[]){
    if(!Array.isArray(row)||row.length!==2)continue;
    const [stamp,value]=row;
    if(!smaNum(stamp)||stamp<=0||stamp%(SMA_DAY*1000))continue;
    const d=stamp/(SMA_DAY*1000);if(d>end||d<end-maxDays)continue;
    if(!smaNum(value)||value<=0||(out.has(d)&&out.get(d)!==value))bad.add(d);
    else out.set(d,value);
  }
  for(const d of bad)out.delete(d);
  return out;
}
function smaContiguous(series,end,limit=91){
  const values=[];while(series.has(end)&&values.length<limit){values.push(series.get(end));end--;}
  return values.reverse();
}
const smaMean=v=>v.reduce((a,b)=>a+b,0)/v.length;
function smaRsi(v){
  if(v.length<15)return null;
  const changes=v.slice(1).map((x,i)=>x-v[i]);
  let gain=smaMean(changes.slice(0,14).map(x=>Math.max(x,0))),loss=smaMean(changes.slice(0,14).map(x=>Math.max(-x,0)));
  for(const x of changes.slice(14)){gain=(13*gain+Math.max(x,0))/14;loss=(13*loss+Math.max(-x,0))/14;}
  return loss?100-100/(1+gain/loss):gain?100:50;
}
function smaBacktest(v){
  let recovered=0,attempts=0,i=26;
  while(i+7<v.length){
    const previous=v[i-1]/smaMean(v.slice(i-26,i-1))-1,current=v[i]/smaMean(v.slice(i-25,i))-1;
    if(previous>-.2+1e-12&&current<=-.2+1e-12){
      attempts++;for(let j=i+1;j<=i+7;j++)if(v[j]>=smaMean(v.slice(j-25,j))){recovered++;break;}
      i+=8;
    }else i++;
  }
  return [recovered,attempts];
}
const SMA_DECISIONS={candidate:'Εξέτασε αγορά',wait:'Αναμονή',none:'Καμία ενέργεια'};
function smaOpportunity(prices,price,deviation,volume,btcChange){
  const recent=[3,2,1,0].map(n=>smaRsi(prices.slice(0,prices.length-n)));
  const bounce=(price/prices.at(-1)-1)*100;
  const checks=[
    [deviation<=-20+1e-10,'απόκλιση τουλάχιστον −20%'],
    [Math.min(...recent)<=35,'πρόσφατος RSI ≤35'],
    [recent.at(-1)>recent.at(-2)&&prices.at(-1)>prices.at(-2),'βελτίωση ημερήσιου RSI και τιμής'],
    [bounce>=1-1e-10,'τρέχουσα ανάκαμψη ≥1% από τελευταία ημερήσια τιμή'],
    [smaNum(volume)&&volume>=1,'όγκος ≥1× του μέσου'],
    [smaNum(btcChange)&&btcChange>-5,'BTC 24ωρο πάνω από −5%']
  ];
  const failed=checks.filter(([pass])=>!pass).map(([,label])=>label);
  return {decision:!failed.length?'candidate':deviation<=-20+1e-10?'wait':'none',bounce,checks,failed,
    rsi_previous:recent.at(-2),rsi_recent:Math.min(...recent),btc_change:btcChange};
}
function smaSignalReason(r){
  const s=r.signal;
  if(s.decision==='candidate')return 'Απόκλιση '+r.deviation.toFixed(1)+'% · RSI '+s.rsi_previous.toFixed(1)+'→'+r.rsi.toFixed(1)+' · ανάκαμψη +'+s.bounce.toFixed(1)+'% · όγκος '+r.volume.toFixed(2)+'× · BTC 24ωρο '+s.btc_change.toFixed(1)+'%.';
  return s.decision==='none'?'Δεν πληρούται το αρχικό όριο απόκλισης −20%.':'Εκκρεμεί: '+s.failed.join(', ')+'.';
}

const GUIDE_DEFAULT={NEAR:2.15,KAS:.0205,SUI:.5};
const guideNum=x=>x!==null&&x!==undefined&&x!==''&&typeof x!=='boolean'&&Number.isFinite(Number(x))?Number(x):null;
const guidePos=x=>guideNum(x)>0?Number(x):null;
function guideFeatures(prices,p,q){
 const moving=n=>prices.length>=n?smaMean(prices.slice(-n)):null;
 const change=n=>prices.length>n?100*(prices.at(-1)/prices.at(-n-1)-1):null;
 const series=n=>{if(prices.length<n)return [];const out=[smaMean(prices.slice(0,n))];for(const x of prices.slice(n))out.push(out.at(-1)+2/(n+1)*(x-out.at(-1)));return out};
 const a=series(12),b=series(26);let macd=null;
 if(b.length>=10){const values=b.map((y,i)=>a[a.length-b.length+i]-y);let sig=smaMean(values.slice(0,9));for(const x of values.slice(9))sig+=.2*(x-sig);macd=(values.at(-1)-sig)/p*100}
 const win=prices.slice(-30),daily=win.slice(1).map((x,i)=>(x/win[i]-1)*100);
 const es=series(21),e=es.at(-1)??null;let cross=null;if(prices.length>=26){const before=es.at(-2)-smaMean(prices.slice(-26,-1)),after=e-moving(25);cross=before<=0&&after>0?"up":before>=0&&after<0?"down":"none";}
 return {ema21:e,ema21_dev:e?100*(p/e-1):null,ema21_cross:cross,sma50:moving(50),sma200:moving(200),change7:change(7),change30:change(30),change90:change(90),change24:guideNum(q.usd_24h_change),macd_hist:macd,low30:Math.min(...win),high30:Math.max(...win),volatility:daily.length>=20?Math.sqrt(smaMean(daily.map(x=>(x-smaMean(daily))**2))):null,market_cap:guidePos(q.usd_market_cap)};
}
function guideEvaluate(symbol,row,target=null,quantity=null,cost=null,priority=false,now=Date.now()/1000){
 if(!row||!smaNum(row.at)||now-row.at>300||now-row.at< -30)return null;
 const s=row.signal,f=row.guide_features||{},d=guideNum(row.deviation),r=guideNum(row.rsi),v=guideNum(row.volume),bounce=guideNum(s.bounce),btc=row.btc_at!==undefined&&(!smaNum(row.btc_at)||now-row.btc_at>300||now-row.btc_at< -30)?null:guideNum(s.btc_change),prev=guideNum(s.rsi_previous),w=guideNum(f.change7),macd=guideNum(f.macd_hist),price=row.price;
 target=guidePos(target);quantity=guideNum(quantity);cost=guidePos(cost);
 let score=0,coverage=0;const components={};const add=(key,x,weight,points)=>{if(x!==null){score+=points;coverage+=weight;components[key]=points}};
 add('Τιμή',d,30,d<=-20?30:d<=-10?23:d<=0?13:4);
 add('RSI',r,15,r>=30&&r<=50?15:r<30?7:r<=65?6:1);
 add('Ανάκαμψη',bounce,15,bounce>=1&&r!==null&&prev!==null&&r>prev?15:bounce>=0?9:2);
 add('Όγκος',v,10,v>=1&&bounce!==null&&bounce>0?10:v>=.7?6:2);
 add('Τάση 7ημ.',w,10,w>=0?10:w>=-8?6:1);
 add('MACD',macd,5,macd>0?5:1);
 add('BTC',btc,15,btc>=0?15:btc>-5?9:0);
 const gap=target?(price/target-1)*100:null,reached=gap!==null&&gap<=0,near=gap!==null&&gap<=8;
 const confirmed=(row.source||'').includes(' + '),risk=(btc!==null&&btc<=-5)||(w!==null&&w<=-15&&bounce!==null&&bounce<0)||(r!==null&&r>=75&&d!==null&&d>8);
 const stabilizing=bounce!==null&&bounce>=0&&r!==null&&prev!==null&&r>=prev;
 const mixed=(row.source||'').includes(' / hist '),disagreement=row.verification==='disagreement',attractive=d!==null&&d<=-10;
 const price_view=d===null?'Άγνωστη':d<=-20?'Έντονη έκπτωση έναντι SMA25':attractive?'Κάτω από SMA25':d<=5?'Κοντά στον SMA25':'Πάνω από SMA25';
 const weak_volume=v===null||v<.7,ready=score>=65&&stabilizing&&!weak_volume&&(attractive||reached);
 let grade,tier,timing;
 if(risk){grade='Αυξημένος κίνδυνος';tier=0;timing='Αναμονή λόγω κινδύνου'}
 else if(mixed){grade='Μικτές πηγές · αναμονή';tier=1;timing='Απαιτείται ενιαίο ιστορικό και τιμή'}
 else if(disagreement){grade='Διαφωνία πηγών';tier=1;timing='Έλεγχος τιμής πριν από απόφαση'}
 else if(coverage<80||btc===null){grade='Ανεπαρκή στοιχεία';tier=1;timing='Λείπουν βασικά δεδομένα'}
 else if(confirmed&&s.decision==='candidate'&&score>=65){grade='Ισχυρή τεχνική ένδειξη';tier=5;timing='Τεχνική ένδειξη μόνο · απαιτείται θεμελιώδης έρευνα'}
 else if(ready&&confirmed){grade='Τεχνική ένδειξη · έρευνα';tier=4;timing='Σταθεροποίηση και επαρκής όγκος · έλεγξε κεφάλαιο και νέα'}
 else if(ready){grade='Ενδιαφέρουσα τιμή · έλεγχος';tier=3;timing='Απαιτείται δεύτερη ανεξάρτητη τιμή'}
 else if(reached||near||(attractive&&score>=40)){grade='Παρακολούθηση · αναμονή';tier=3;timing='Περίμενε βελτίωση όγκου ή τάσης'}
 else if(quantity!==null&&quantity>0){grade='Διατήρηση / αναμονή';tier=2;timing='Δεν υπάρχει επαρκής ένδειξη νέας εισόδου'}
 else {grade='Παρακολούθηση';tier=2;timing='Δεν υπάρχει επαρκής ένδειξη εισόδου'}
 const pct=x=>x===null?'—':(x>=0?'+':'')+x.toFixed(1)+'%';
 const reasons=['Απόκλιση '+pct(d),'RSI '+(r===null?'—':r.toFixed(1)),'όγκος '+(v===null?'—':v.toFixed(2)+'×'),'7ημ. '+pct(w),'BTC 24ωρο '+pct(btc)];
 if(target)reasons.push('στόχος USD '+target+' · '+(reached?'εντός':pct(gap)+' από στόχο'));
 if(quantity!==null)reasons.push('ποσότητα '+quantity);
 if(cost)reasons.push('μέση αγορά USD '+cost);
 reasons.push((row.source||'').includes(' / hist ')?'ιστορικό άλλης πηγής · χωρίς σύγκριση όγκου':confirmed?'δύο πηγές':'μία πηγή · επαλήθευση πριν από αγορά');
 reasons.push(disagreement?'ασυμφωνία ανεξάρτητων τιμών':timing);if(weak_volume)reasons.push('χαμηλός ή άγνωστος όγκος');
 if(risk)reasons.push('δυσμενής τάση/υπερθέρμανση');else if(!stabilizing)reasons.push('δεν επιβεβαιώνεται σταθεροποίηση');
 return {grade,tier,rank:score+(reached?8:near?4:0),score,coverage,reason:reasons.join(' · '),features:f,confirmed,target,price,price_view,timing,components};
}

function smaScore(history,quote,now,btcChange=null){
  if(!history||typeof history!=='object')return [null,'Λείπει ιστορικό'];
  const end=smaEnd(now),prices=smaContiguous(smaDaily(history.prices,now),end);
  if(prices.length<25)return [null,'Λείπουν 25 συνεχόμενες ημέρες'];
  if(!quote||typeof quote!=='object')return [null,'Λείπει τιμή'];
  const p=quote.usd,at=quote.last_updated_at;
  if(!smaNum(p)||p<=0||!smaNum(at)||now-at>300||now-at< -30)return [null,'Μη έγκυρη / παλιά τιμή'];
  const sma=smaMean(prices.slice(-25)),deviation=(p/sma-1)*100,vols=smaContiguous(smaDaily(history.total_volumes,now),end),v=quote.usd_24h_vol;
  const volume=vols.length>=25&&smaNum(v)&&v>=0?v/smaMean(vols.slice(-25)):null;
  const level=deviation<=-35+1e-10?3:deviation<=-30+1e-10?2:deviation<=-20+1e-10?1:0;
  if(![sma,deviation].every(Number.isFinite))return [null,'Μη έγκυρα δεδομένα'];
  return [{price:p,at,sma,deviation,rsi:smaRsi(prices),volume:Number.isFinite(volume)?volume:null,level,history_days:prices.length,backtest:smaBacktest(prices),guide_features:guideFeatures(smaContiguous(smaDaily(history.prices,now,220),end,220),p,quote),signal:smaOpportunity(prices,p,deviation,Number.isFinite(volume)?volume:null,btcChange)},''];
}
// BEGIN VERIFIED FEEDS
function freshUSD(q,now=Date.now()/1000){
 return smaNum(q?.usd)&&q.usd>0&&smaNum(q.last_updated_at)&&now-q.last_updated_at<=300&&now-q.last_updated_at>=-30;
}
async function verifiedScan(items,request,cache,active,progress,stage=()=>{}){
 let context='';
 const diagnostics=new Set(), histories=new Map(),rows=[];
 const safe=async(label,fn)=>{try{return await fn()}catch(e){if(!active())throw Error('cancel');diagnostics.add(context+' / '+label+' '+(String(e.message).match(/\b[45]\d\d\b/)?.[0]||'μη διαθέσιμο'));return null}};
 const cb=(s,path)=>request('https://api.exchange.coinbase.com/products/'+s+'-USD/'+path,'Coinbase');
 const ticker=async s=>{const t=await cb(s,'ticker');return {usd:+t.price,last_updated_at:Date.parse(t.time)/1000,usd_24h_vol:t.volume==null?null:+t.volume}};
 async function history(id,provider,load){
   const key=provider+'-'+id,now=Date.now()/1000,end=smaEnd(now);
   const usable=h=>h&&smaContiguous(smaDaily(h.prices,now),end).length>=25;
   let h=cache.get(key);
   if(usable(h))return h;
   try{h=JSON.parse(localStorage.getItem('cpm7-'+key));if(usable(h)){cache.set(key,h);return h}}catch{}
   h=await load();if(!usable(h))throw Error('history');
   if(!active())throw Error('cancel');
   cache.set(key,h);try{localStorage.setItem('cpm7-'+key,JSON.stringify(h))}catch{}
   return h;
 }
 let count=0;
 for(const [sym,id] of items){
   if(!active())throw Error('cancel');
   context=sym+' ιστορικό';progress(++count);
   histories.set(id,await safe('CG',()=>history(id,'cg',()=>request('https://api.coingecko.com/api/v3/coins/'+encodeURIComponent(id)+'/market_chart?vs_currency=usd&days=220','CoinGecko'))));
 }
 stage('Λήψη τιμών USD…');context='Τιμές USD';
 const quotes=await safe('CG',()=>request('https://api.coingecko.com/api/v3/simple/price?'+new URLSearchParams({ids:[...new Set([...items.map(x=>x[1]),'bitcoin'])].join(','),vs_currencies:'usd',include_last_updated_at:'true',include_24hr_vol:'true',include_24hr_change:'true',include_market_cap:'true'}),'CoinGecko'))||{};
 context='BTC 24ωρο';let btc=quotes.bitcoin;
 if(!freshUSD(btc)||!smaNum(btc.usd_24h_change)){
   btc=await safe('BTC',()=>ticker('BTC'));
   const stats=await safe('BTC',()=>cb('BTC','stats'));
   if(btc&&+stats?.open>0)btc.usd_24h_change=100*(btc.usd/stats.open-1);
 }
 for(const [symbol,id] of items){
   if(!active())throw Error('cancel');
   stage('Έλεγχος USD '+(rows.length+1)+'/'+items.length+' · '+symbol);context=symbol;const known=SMA_WATCH.some(([s,c])=>s===symbol&&id===c);
   let h=histories.get(id),q=quotes[id],source='CoinGecko';
   if(known&&(!h||!freshUSD(q))){
     let ph=h?[h,'CoinGecko']:null,pq=freshUSD(q)?[q,'CoinGecko']:null,matched=false;
     const kr=path=>request('https://api.kraken.com/0/public/'+path+'pair='+(symbol==='BTC'?'XBT':symbol)+'USD','Kraken');
     const venues=symbol==='KAS'?['Kraken','Coinbase']:['Coinbase','Kraken'];
     for(const venue of venues){
       const hh=await safe(venue,()=>history(id,venue==='Kraken'?'kr':'cb',async()=>{
         const bars=venue==='Kraken'?Object.values((await kr('OHLC?interval=1440&')).result).find(Array.isArray).slice(0,-1).filter(x=>x.length===8&&+x[7]>0):(await cb(symbol,'candles?granularity=86400')).filter(x=>x.length===6&&+x[0]+86400<=Date.now()/1000);
         const series=i=>bars.map(x=>[(+x[0]+86400)*1000,+x[i]]);
         return {prices:series(4),total_volumes:series(venue==='Kraken'?6:5)};
       }));
       const qq=await safe(venue,async()=>{
         if(venue==='Coinbase')return ticker(symbol);
         const trade=Object.values((await kr('Trades?count=1&')).result).find(Array.isArray).at(-1);
         return {usd:+trade[0],last_updated_at:+trade[2]};
       });
       if(hh&&!ph)ph=[hh,venue];if(freshUSD(qq)&&!pq)pq=[qq,venue];
       if(hh&&freshUSD(qq)){h=hh;q=qq;source=venue;matched=true;
         if(venue==='Kraken')q.usd_24h_vol=await safe(venue,async()=>+Object.values((await kr('Ticker?')).result)[0].v[1]);
         break;
       }
     }
     if(!matched){h=ph?.[0];q=pq?.[0];if(ph&&pq){q={...q,usd_24h_vol:null};source=pq[1]+' / hist '+ph[1];}}
   }
   const now=Date.now()/1000;
   const [row,error]=smaScore(h,q,now,freshUSD(btc)&&btc.usd_24h_change>=-100?btc.usd_24h_change:null);
   if(row){
     row.source=source;
     if(smaNum(row.signal.btc_change))row.btc_at=btc.last_updated_at;
     if(source.includes(' / hist ')){row.verification='mixed';row.signal.decision='wait';row.signal.failed.push('Μικτές πηγές ιστορικού / τιμής');}
     else if(known){
       const kr=async()=>{const data=await request('https://api.kraken.com/0/public/Trades?pair='+(symbol==='BTC'?'XBT':symbol)+'USD&count=1','Kraken');const trade=Object.values(data.result).find(Array.isArray).at(-1);return {usd:+trade[0],last_updated_at:+trade[2]}};
       const checks=[['CoinGecko',()=>quotes[id]],['Coinbase',()=>ticker(symbol)],['Kraken',kr]];
       if(symbol==='KAS')[checks[1],checks[2]]=[checks[2],checks[1]];
       row.verification='unavailable';
       for(const [second,fn] of checks){
         if(second===source)continue;
         const other=await safe(second,fn);
         if(!freshUSD(other)||Math.abs(other.last_updated_at-row.at)>120)continue;
         if(Math.abs(other.usd/row.price-1)>.015){row.verification='disagreement';diagnostics.add(symbol+' / '+source+' vs '+second+' απόκλιση τιμών >1,5%');break}
         row.source+=' + '+second;row.verification='confirmed';row.at=Math.min(row.at,other.last_updated_at);break;
       }
       if(row.verification!=='confirmed'){
         if(row.signal.decision==='candidate'){row.signal.decision='wait';row.signal.failed.push('δεύτερη τιμή USD εντός 1,5% και 120″');}
         diagnostics.add(symbol+' / χωρίς δεύτερη σύγχρονη συμβατή τιμή');
       }
     }

   }
   rows.push({symbol,row,error,day:smaEnd(now)});
 }
 const now=Date.now()/1000;
 for(const item of rows)if(item.row&&(now-item.row.at>300||item.day!==smaEnd(now))){item.row=null;item.error='Έληξε η τιμή'}
 return [rows,[...diagnostics].join(' · ')];
}
// END VERIFIED FEEDS

// END SMA25 SCANNER
const smaEl=id=>document.getElementById('sma-'+id);
const smaCache=new Map();
let smaRows=[],smaSession=0,smaDiagnostics='';
const smaPrevious=new Map();
function smaExpired(x){
 const t=Date.now()/1000;
 return x.row&&(!smaNum(x.row.at)||t-x.row.at< -30||t-x.row.at>SMA_MAX_AGE||x.day!==smaEnd(t));
}
function smaExpire(){
 if(smaBusy)return;
 const t=Date.now()/1000;
 let changed=false;
 for(const {row} of smaRows)if(row&&row.btc_at!==undefined&&!row.btc_expired&&(t-row.btc_at>300||t-row.btc_at< -30)){
   row.btc_expired=true;changed=true;
 }
 if(changed||smaRows.some(smaExpired))smaRender(smaRows,smaDiagnostics,false);
}
// Opt-in refreshed scans and local notifications (foreground, unlocked session only).
const SMA_AUTO_INTERVAL_MS=180000,SMA_FINISH_PAUSE_MS=30000;
let smaAuto=false,smaNext=0,smaAutoKey='',smaNoticeOn=false,smaNoticePort=null,smaPendingNotice=null;
const smaNotified=new Map();
function smaSetSummary(message){const el=smaEl('recommendation');if(el)el.textContent=message;}
function smaNoticeStatus(message){const el=smaEl('notify-status');if(el)el.textContent=message;}
if(typeof window!=='undefined'&&typeof location!=='undefined'&&location.hostname==='appassets.androidplatform.net'){
  window.addEventListener('message',e=>{
    if(e.data==='cpm-sma-notice-v1'&&e.ports?.length===1&&!smaNoticePort){
      smaNoticePort=e.ports[0];
      smaNoticePort.onmessage=event=>{
        if(event.data==='granted'&&state.token&&!state.offline){smaNoticeOn=true;smaNoticeStatus('Ειδοποιήσεις ενεργές όσο η εφαρμογή είναι ανοιχτή.');}
        else if(event.data==='denied'){smaPendingNotice=null;smaNoticeOn=false;smaNoticeStatus('Δεν δόθηκε άδεια. Οι ενδείξεις εμφανίζονται μέσα στην εφαρμογή.');}
        else if(event.data==='sent'){
          if(smaPendingNotice&&state.token&&!state.offline)for(const symbol of smaPendingNotice.symbols)smaNotified.set(symbol,smaPendingNotice.day);
          smaPendingNotice=null;smaNoticeStatus('Στάλθηκε ειδοποίηση για νέα τεχνική ένδειξη.');
        }
        else if(event.data==='error'){smaPendingNotice=null;smaNoticeStatus('Η ειδοποίηση δεν στάλθηκε. Δες την ένδειξη στην εφαρμογή.');}
      };
    }
  });
}
async function smaEnableNotice(){
  if(!state.token||state.offline)return;
  if(smaNoticeOn){smaNoticeOn=false;smaNoticeStatus('Οι εξωτερικές ειδοποιήσεις απενεργοποιήθηκαν.');return;}
  if(smaNoticePort){smaNoticePort.postMessage(JSON.stringify({action:'enable'}));return;}
  if(typeof Notification==='undefined'||!navigator.serviceWorker){smaNoticeStatus('Η συσκευή δεν υποστηρίζει ειδοποιήσεις από αυτή την έκδοση. Ενδείξεις μέσα στην εφαρμογή.');return;}
  try{
    const permission=await Notification.requestPermission();
    smaNoticeOn=permission==='granted'&&!!(await navigator.serviceWorker.getRegistration());
    smaNoticeStatus(smaNoticeOn?'Ειδοποιήσεις ενεργές όσο η εφαρμογή είναι ανοιχτή.':'Δεν υπάρχει άδεια ή ενεργός service worker. Ενδείξεις μέσα στην εφαρμογή.');
  }catch{ smaNoticeStatus('Δεν ενεργοποιήθηκαν ειδοποιήσεις.');}
}
async function smaMaybeNotify(candidates){
  if(!smaNoticeOn||!state.token||state.offline||document.hidden||!candidates.length)return;
  const day=smaEnd(Date.now()/1000);
  const session=smaSession;
  const current=({symbol,row,day:scanDay})=>{
    const t=Date.now()/1000;
    return session===smaSession&&day===smaEnd(t)&&(scanDay===undefined||scanDay===day)&&
      [row.at,row.btc_at??row.at].every(at=>smaNum(at)&&t-at>=-30&&t-at<=SMA_MAX_AGE)&&smaNotified.get(symbol)!==day;
  };
  const fresh=candidates.filter(current);
  if(!fresh.length)return;
  const symbols=fresh.map(x=>x.symbol).join(', ').slice(0,80);
  try{
    if(smaNoticePort){
      if(smaPendingNotice&&Date.now()-smaPendingNotice.at<60000)return;
      smaPendingNotice={symbols:fresh.map(x=>x.symbol),day,at:Date.now()};
      smaNoticePort.postMessage(JSON.stringify({action:'notify',symbols}));
      return;
    }else{
      if(typeof Notification==='undefined'||Notification.permission!=='granted')return;
      const registration=await navigator.serviceWorker.getRegistration();
      if(!registration||!fresh.every(current)||!smaNoticeOn||!state.token||state.offline||document.hidden)return;
      await registration.showNotification('SMA25 · Εξέτασε αγορά',{body:symbols+' · Άνοιξε τον σαρωτή για τα κριτήρια και την αιτιολόγηση.',tag:'cpm-sma-opportunity',icon:'./assets/icon-192.png'});
      smaNoticeStatus('Στάλθηκε ειδοποίηση για νέα τεχνική ένδειξη.');
    }
    for(const {symbol} of fresh)smaNotified.set(symbol,day);
  }catch{ smaNoticeStatus('Δεν στάλθηκε ειδοποίηση. Η αιτιολόγηση παραμένει στην εφαρμογή.');}
}
function smaSetAuto(){
  const el=smaEl('auto');smaAuto=!!el?.checked;
  if(!smaAuto){smaAutoKey='';smaNoticeStatus('Αυτόματος έλεγχος απενεργοποιημένος.');return;}
  smaNext=Date.now()+(smaBusy?SMA_AUTO_INTERVAL_MS:0);smaNoticeStatus('Έλεγχος ανά 3 λεπτά όσο ο σαρωτής είναι ανοιχτός και ξεκλείδωτος.');
  void smaScan();
}

function smaClear(){
  if(smaEl('diagnostics'))smaEl('diagnostics').textContent='';
  if(smaEl('push-code'))smaEl('push-code').value='';
  smaBusy=false;smaNext=0;if(smaEl('scan'))smaEl('scan').disabled=false;
  smaPrevious.clear();guideLocalTargets.clear();guideMarket.clear();guideGlobal=null;smaDiagnostics='';smaSession++;smaRows=[];smaCache.clear();smaAuto=false;smaAutoKey="";smaNoticeOn=false;smaPendingNotice=null;smaNotified.clear();
  if(smaEl("auto"))smaEl("auto").checked=false;
  smaSetSummary("Αξιολόγηση: αναμονή σάρωσης.");smaNoticeStatus("Οι ειδοποιήσεις είναι απενεργοποιημένες.");
  if(smaEl('rows'))smaEl('rows').replaceChildren();
  if(smaEl('guide-result'))smaEl('guide-result').textContent='Περιμένουμε νέα σάρωση.';
  for(const id of ['guide-budget','guide-fx','guide-target'])if(smaEl(id))smaEl(id).value='';
  if(smaEl('guide-cash'))smaEl('guide-cash').checked=false;
  if(smaEl('api-key'))smaEl('api-key').value='';
  if(smaEl('status'))smaEl('status').textContent='Πάτησε Σάρωση για νέες τιμές.';
}
const guideLocalTargets=new Map();
const GUIDE_RESEARCH={"TAO": "AI subnets: ζήτηση υπηρεσιών, ποιότητα, εκπομπές, συγκέντρωση validators.", "RENDER": "GPU rendering/compute: πληρωμένη χρήση, ανταγωνισμός, ζήτηση token.", "SOL": "Εφαρμογές και πληρωμές: πραγματικοί χρήστες, τέλη, αξιοπιστία, προσφορά.", "NEAR": "Χρήση εφαρμογών, έσοδα δικτύου, ανταγωνισμός, εκπομπές.", "HYPE": "Δραστηριότητα ανταλλακτηρίου, έσοδα, unlocks, τεχνικός και ρυθμιστικός κίνδυνος.", "KAS": "Proof-of-work: ασφάλεια, υιοθέτηση, ρευστότητα και φύλαξη.", "SUI": "Χρήστες και εφαρμογές, unlocks, ρευστότητα, ανταγωνισμός.", "ETH": "Διακανονισμός και L2: τέλη, χρήση, προσφορά, ανταγωνισμός.", "BTC": "Ρευστότητα, ζήτηση, μακροοικονομία, ασφάλεια.", "XRP": "Χρήση διακανονισμού, προσφορά, ρυθμιστικός κίνδυνος.", "XLM": "Χρήση πληρωμών, πραγματικός όγκος δικτύου, προσφορά.", "AVAX": "Υιοθέτηση εφαρμογών, τέλη, προσφορά, ανταγωνισμός.", "ZEC": "Χρήση ιδιωτικότητας, ρευστότητα, διαθεσιμότητα ανταλλακτηρίων."};
function guidePersonal(symbol,row){
 const c=state.snapshot?.coins?.find(c=>c.symbol===symbol);
 const t=guideLocalTargets.get(symbol)??guidePos(state.targets?.find(x=>x.symbol===symbol)?.price_below)??GUIDE_DEFAULT[symbol];
 return guideEvaluate(symbol,row,t,c?.amount,state.costBasis?.cost_usd?.[symbol],false);
}
function guideText(symbol,g){
 if(!g)return 'Απαιτείται νέα σάρωση.';
 const f=g.features,fmt=(key,pct=false)=>guideNum(f[key])===null?'—':Number(f[key]).toPrecision(4)+(pct?'%':'');
 const b=guidePos(smaEl('guide-budget')?.value),fxCoin=state.snapshot?.coins?.find(c=>c.live_quote&&Number.isFinite(c.quote_at)&&Date.now()/1000-c.quote_at<=300&&Date.now()/1000-c.quote_at>=-30&&guidePos(c.price_usd)&&guidePos(c.price_eur)),x=guidePos(smaEl('guide-fx')?.value)||(fxCoin?fxCoin.price_usd/fxCoin.price_eur:null),fee=guideNum(smaEl('guide-fee')?.value),available=smaEl('guide-cash')?.checked;
 return [
  g.grade+' · τεχνικός βαθμός '+g.score+'/100 · κάλυψη '+g.coverage+'%',
  'Τιμή: '+g.price_view+' · Χρονισμός: '+g.timing,
  'Μόρια: '+Object.entries(g.components).map(([k,v])=>k+' '+v).join(' · ')+' (τεχνικός δείκτης, όχι πιθανότητα κέρδους)',
  g.reason,
  '24ωρο '+fmt('change24',true)+' · 7ημ. '+fmt('change7',true)+' · 30ημ. '+fmt('change30',true)+' · 90ημ. '+fmt('change90',true),
  'SMA50 USD '+fmt('sma50')+' · SMA200 USD '+fmt('sma200')+' · MACD histogram/τιμή '+fmt('macd_hist',true),
  'Εύρος ημερήσιων 30ημ. USD '+fmt('low30')+' – '+fmt('high30')+' · ημερήσια μεταβλητότητα '+fmt('volatility',true)+' · κεφαλαιοποίηση USD '+fmt('market_cap'),
  'Έρευνα θεμελιωδών: '+(GUIDE_RESEARCH[symbol]||'Χρήση, ρευστότητα, προσφορά, ασφάλεια, ανταγωνισμός.'),
  'ATH/FDV/unlocks/νέα/dominance: απαιτείται ανεξάρτητη επικαιροποίηση.',
  available&&b&&x&&fee!==null&&fee>=0&&fee<100?'Υποθετική αγορά €'+b+' · περίπου '+(b*x*(1-fee/100)/g.price).toPrecision(7)+' '+symbol+' · USD/EUR '+x.toFixed(5)+' · εκτίμηση κόστους '+fee+'%'+(fee>=5?' · υψηλό κόστος':''):'Κεφάλαιο μη επιβεβαιωμένο ή λείπουν στοιχεία προσομοίωσης.'
 ].join('\n');
}
const guideMarket=new Map();let guideGlobal=null;
function guideGlobalText(){const d=guideGlobal?.data,at=guideNum(d?.updated_at),btc=guideNum(d?.market_cap_percentage?.btc),ch=guideNum(d?.market_cap_change_percentage_24h_usd);if(at===null||btc===null||btc<0||btc>100||Date.now()/1000-at>900||Date.now()/1000-at< -30)return "";return "CoinGecko global · "+new Date(at*1000).toLocaleString("el-GR",{timeZone:"Europe/Athens"})+" Ελλάδας · BTC dominance "+btc.toFixed(2)+"% · μεταβολή κεφαλαιοποίησης 24ωρου "+(ch===null?"—":ch.toFixed(2)+"%");}
function guideMarketText(symbol){
 const r=guideMarket.get(symbol);
 if(!r||Date.now()/1000-r.at>300||Date.now()/1000-r.at< -30)return '';
 const fmt=k=>r[k]===null?'—':Number(r[k]).toPrecision(6);
 let msg='CoinGecko · '+new Date(r.at*1000).toLocaleString('el-GR',{timeZone:'Europe/Athens'})+' Ελλάδας · Κεφ. USD '+fmt('market_cap')+' · FDV USD '+fmt('fully_diluted_valuation')+' · Όγκος USD '+fmt('total_volume');
 if(r.market_cap&&r.fully_diluted_valuation)msg+=' · FDV/κεφ. '+(r.fully_diluted_valuation/r.market_cap).toFixed(2)+'×';
 if(r.circulating_supply&&r.max_supply&&r.circulating_supply<=r.max_supply)msg+=' · κυκλοφορία '+(r.circulating_supply/r.max_supply*100).toFixed(1)+'% της μέγιστης';
 if(r.current_price&&r.ath)msg+=' · από ATH '+((r.current_price/r.ath-1)*100).toFixed(1)+'% (παρελθόν, όχι στόχος)';
 return msg;
}
async function guideEnrich(){
 if(!state.token||state.offline||!state.snapshot||document.hidden||smaBusy)return;
 const token=state.token,session=smaSession,active=()=>state.token===token&&smaSession===session&&!state.offline&&!document.hidden;
 const coins=new Map(SMA_WATCH);for(const c of state.snapshot.coins)coins.set(c.symbol,c.id);
 const ids=[...new Set(coins.values())].filter(x=>/^[a-z0-9-]{2,80}$/.test(x));
 const button=smaEl('guide-enrich'),status=smaEl('guide-marketstatus');
 button.disabled=true;status.textContent='Λήψη στοιχείων αγοράς…';
 const key=smaEl('api-key')?.value.trim()||smaAutoKey;
 try{
  const raw=await mpPublic('https://api.coingecko.com/api/v3/coins/markets?'+new URLSearchParams({vs_currency:'usd',ids:ids.join(','),per_page:Math.min(250,ids.length),page:1,sparkline:'false'}),'CoinGecko',active,key?{'x-cg-demo-api-key':key}:{});
  if(!active())return;
  guideMarket.clear();
  for(const [sym,id] of coins){
   const r=Array.isArray(raw)?raw.find(x=>x?.id===id):null,at=Date.parse(r?.last_updated)/1000;
   if(!r||!Number.isFinite(at)||Date.now()/1000-at>300||Date.now()/1000-at< -30)continue;
   const obj={at};for(const k of ['current_price','market_cap','fully_diluted_valuation','circulating_supply','max_supply','ath','total_volume'])obj[k]=guidePos(r[k]);
   guideMarket.set(sym,obj);
  }
  guideGlobal=null;
  status.textContent='CoinGecko · έγκυρα '+guideMarket.size+'/'+coins.size;guideRefresh();
  if(guideMarket.size&&active()){
   try{const world=await mpPublic('https://api.coingecko.com/api/v3/global','CoinGecko',active,key?{'x-cg-demo-api-key':key}:{});if(active())guideGlobal=world}catch{}
   if(active())guideRefresh();
  }
 }catch{if(active()){guideMarket.clear();status.textContent='Δεν διατίθενται πρόσφατα στοιχεία · δοκίμασε αργότερα.';guideRefresh()}}
 finally{button.disabled=false}
}
function guideRefresh(){
 const out=smaEl('guide-result');if(!out)return;
 const items=smaRows.map(x=>[x.symbol,guidePersonal(x.symbol,x.row)]).filter(x=>x[1]).sort((a,b)=>b[1].tier-a[1].tier||b[1].rank-a[1].rank||a[0].localeCompare(b[0]));
 out.textContent=items.length?((guideGlobalText()?guideGlobalText()+'\n':'')+'Σειρά για έλεγχο: '+items.map(([s,g])=>s+' ('+g.score+')').join(', ')+'\n\n'+items.map(([s,g])=>s+' | '+guideText(s,g)+'\n'+guideMarketText(s)).join('\n\n────────────\n\n')):'Περιμένουμε πρόσφατη σάρωση.';
}
function smaRender(rows,reason,notify=true){
  smaDiagnostics=reason;
  rows=rows.map(x=>smaExpired(x)?{...x,row:null,error:'Έληξε'}:x);
  smaRows=rows;
  const body=smaEl('rows'),frag=document.createDocumentFragment();
  let valid=0;
  const guides=new Map(rows.map(x=>[x.symbol,guidePersonal(x.symbol,x.row)]));
  rows.sort((a,b)=>Number(!!b.row)-Number(!!a.row)||(guides.get(b.symbol)?.tier??-1)-(guides.get(a.symbol)?.tier??-1)||(guides.get(b.symbol)?.rank??0)-(guides.get(a.symbol)?.rank??0)||a.symbol.localeCompare(b.symbol));
  for(const {symbol,row:r,error} of rows){
    if(r)smaPrevious.set(symbol,{...r,last_guide_score:guides.get(symbol)?.score});
    const old=!r&&smaPrevious.get(symbol);
    const item=document.createElement('div');item.className='sma-row '+(r?'sma-level-'+r.level:'sma-missing');
    const head=document.createElement('div');head.className='sma-head';
    const name=document.createElement('strong');name.textContent=symbol+((r||old)?' · '+(r||old).source:'');
    const status=document.createElement('span'),grade=guides.get(symbol);status.textContent=r?(grade?grade.grade+' · '+grade.score+'/100':'Έληξε · χωρίς σήμα'):error;
    head.append(name,status);item.append(head);
    if(old){
      status.textContent='Προηγούμενη · χωρίς σήμα';
      const last=document.createElement('small');
      last.textContent=priceFmt(old.price,'USD')+' / SMA25 '+priceFmt(old.sma,'USD')+' · '+new Date(old.at*1000).toLocaleString('el-GR',{timeZone:'Europe/Athens'})+' Ελλάδας · '+error;
      item.append(last);
      const oldMetrics=document.createElement('small');
      const fmt=(v,unit='')=>smaNum(v)?Number(v).toFixed(2)+unit:'—';
      oldMetrics.textContent='Προηγ. απόκλιση '+fmt(old.deviation,'%')+' · RSI '+fmt(old.rsi)+' · Όγκος '+fmt(old.volume,'×')+(smaNum(old.last_guide_score)?' · παλαιός βαθμός '+old.last_guide_score+'/100':'');
      item.append(oldMetrics);
    }
    if(r){
      valid++;
      const main=document.createElement('div');main.className='sma-main';
      const pct=document.createElement('strong');pct.textContent=(r.deviation>0?'+':'')+r.deviation.toFixed(2)+'%';
      const price=document.createElement('span');price.textContent=priceFmt(r.price,'USD')+' / SMA25 '+priceFmt(r.sma,'USD');main.append(pct,price);item.append(main);
      const detail=document.createElement('small');const [wins,n]=r.backtest;
      const at=new Intl.DateTimeFormat('el-GR',{timeZone:'Europe/Athens',hour:'2-digit',minute:'2-digit',second:'2-digit',day:'2-digit',month:'2-digit'}).format(new Date(r.at*1000));
      detail.textContent='RSI '+r.rsi.toFixed(1)+' · Όγκος '+(r.volume===null?'—':r.volume.toFixed(2)+'×')+' · Επιστροφή 7ημ. '+(n?wins+'/'+n:'—')+' · '+at+' Ελλάδας';
      item.append(detail);
      const why=document.createElement("small");why.className="sma-reason";why.textContent=grade?.reason||'Απαιτείται νέα τιμή.';item.append(why);
    }
    frag.append(item);
  }
  body.replaceChildren(frag);
  const candidates=rows.filter(x=>x.row?.signal.decision==='candidate'&&(guides.get(x.symbol)?.tier||0)>=4);
  const top=rows.find(x=>guides.get(x.symbol)?.tier>=2);
  smaSetSummary(candidates.length?'Εξέτασε αγορά · '+candidates.map(x=>x.symbol).join(', ')+' · Έλεγξε διαθέσιμα και νέα.':top?'Προτεραιότητα παρακολούθησης · '+top.symbol+' · '+guides.get(top.symbol).grade:valid?'Πρόσφατες τιμές · καμία πρόταση αγοράς. Δες την ένδειξη κάθε νομίσματος.':'Δεν υπάρχουν πρόσφατες ενδείξεις · οι προηγούμενοι δείκτες παραμένουν μόνο για αναφορά.');
  guideRefresh();
  if(notify)void smaMaybeNotify(candidates);
  smaEl('status').textContent='Έγκυρες '+valid+'/'+rows.length+' · USD · ισχύς 5 λεπτά · Με δεύτερη επιβεβαίωση '+rows.filter(x=>x.row?.source?.includes(' + ')).length;
  if(smaEl('diagnostics'))smaEl('diagnostics').textContent=(reason||'Δεν καταγράφηκε σφάλμα.').split(' · ').join('\n');
}
async function smaScan(){
  if(smaBusy)return;
  if(!state.token||state.offline||!state.snapshot||document.hidden||navigator.onLine===false){
    smaEl('status').textContent='Χρειάζεται ενεργή σύνδεση στο διαδίκτυο.';return;
  }
  if(state.marketBusy){smaEl('status').textContent='Ανανέωση τιμών σε εξέλιξη· πάτησε ξανά σε λίγο.';return;}
  const coins=new Map(SMA_WATCH);
  for(const c of state.snapshot.coins)if(typeof c.symbol==='string'&&/^[a-z0-9-]{2,80}$/.test(c.id))coins.set(c.symbol,c.id);
  const items=[...coins],token=state.token,session=++smaSession;
  const typed=smaEl('api-key').value.trim();const key=typed||(smaAuto?smaAutoKey:'');if(smaAuto&&typed)smaAutoKey=typed;smaEl('api-key').value='';
  const active=()=>session===smaSession&&token===state.token&&!state.offline&&!document.hidden&&navigator.onLine!==false;
  smaNext=Date.now()+SMA_AUTO_INTERVAL_MS;smaSetSummary('Νέα αξιολόγηση σε εξέλιξη…');
  if(smaEl('diagnostics'))smaEl('diagnostics').textContent='Σάρωση σε εξέλιξη…';
  smaBusy=true;smaEl('scan').disabled=true;
  const previousIds=new Map(smaRows.map(x=>[x.symbol,x.id]));
  for(const [sym] of smaPrevious)if(!coins.has(sym)||previousIds.get(sym)!==coins.get(sym))smaPrevious.delete(sym);
  smaRender(items.map(([symbol,id])=>({symbol,id,row:null,error:'Ανανέωση…'})),'Σάρωση σε εξέλιξη…',false);
  smaSetSummary('Νέα αξιολόγηση σε εξέλιξη · χωρίς ενεργά σήματα.');
  const status=smaEl('status');status.textContent='Λήψη ιστορικού 0/'+items.length+'…';
  const load=async(url,provider)=>{
    if(provider==='CoinGecko'&&Date.now()<marketCooldown.CoinGecko)throw Error('429');
    const headers=provider==='CoinGecko'&&key?{'x-cg-demo-api-key':key}:{};
    try{return await mpPublic(url,provider,active,headers)}
    catch(e){if(!active()||/40[134]|429|περιορισμός/.test(e.message)||Date.now()<mobilePro.retry[provider])throw e;
      return mpPublic(url,provider,active,headers)}
  };
  try{
    const [rows,reason]=await verifiedScan(items,load,smaCache,active,i=>{if(active())status.textContent='Ιστορικό '+i+'/'+items.length+'…'},msg=>{if(active())status.textContent=msg});
    if(active())smaRender(rows.map(x=>({...x,id:coins.get(x.symbol)})),reason);
  }catch{if(active()){smaRender(smaRows.map(x=>({...x,error:'Αποτυχία λήψης'})),'Η λήψη απέτυχε.',false);status.textContent='Δεν ολοκληρώθηκε η σάρωση. Δοκίμασε ξανά.';}}
  finally{
    if(session!==smaSession)return;
    smaNext=Math.max(smaNext,Date.now()+SMA_FINISH_PAUSE_MS);
    smaBusy=false;smaEl('scan').disabled=false;
    if(!active()&&session===smaSession){smaRender(smaRows.map(x=>({...x,error:'Διακοπή'})),'Διακοπή',false);status.textContent='Η σάρωση διακόπηκε. Πάτησε ξανά για νέα δεδομένα.';}
  }
}
if(smaEl('guide-run')){
 smaEl('guide-run').addEventListener('click',guideRefresh);
 smaEl('guide-enrich')?.addEventListener('click',guideEnrich);
 smaEl('guide-set').addEventListener('click',()=>{
  const sym=smaEl('guide-symbol').value.trim().toUpperCase(),v=guidePos(smaEl('guide-target').value);
  if(!smaRows.some(x=>x.symbol===sym))return;
  if(v)guideLocalTargets.set(sym,v);else if(!smaEl('guide-target').value.trim())guideLocalTargets.delete(sym);
  if(!smaBusy)smaRender(smaRows,smaDiagnostics,false);
 });
}
if(smaEl('scan')){
  document.addEventListener?.('visibilitychange',smaExpire);
  smaEl('scan').addEventListener('click',()=>void smaScan());
  smaEl('auto')?.addEventListener('change',smaSetAuto);
  smaEl('notify')?.addEventListener('click',()=>void smaEnableNotice());
  setInterval(()=>{
    smaExpire();
    if(guideGlobal&&!guideGlobalText()){guideGlobal=null;guideRefresh();}
    if(guideMarket.size&&[...guideMarket.values()].some(x=>Date.now()/1000-x.at>300)){for(const [sym,r] of guideMarket)if(Date.now()/1000-r.at>300)guideMarket.delete(sym);guideRefresh();}
    if(smaAuto&&document.getElementById('sma-panel')?.open&&document.getElementById('sma-panel')?.getClientRects().length&&!smaBusy&&!state.marketBusy&&state.token&&!state.offline&&!document.hidden&&navigator.onLine!==false&&Date.now()>=smaNext){
      smaNext=Date.now()+SMA_AUTO_INTERVAL_MS;void smaScan();
    }
  },2000);
}

if(smaEl('push-enable') && typeof location!=='undefined' && /(^|\.)github\.io$/i.test(location.hostname)){
 smaEl('push-code').disabled=true;smaEl('push-enable').disabled=true;
 smaEl('push-info').textContent='Για push με κλειστή εφαρμογή άνοιξε το alerts.html στον ιδιωτικό διακομιστή ειδοποιήσεων.';
}else if(smaEl('push-enable')){
 const info=t=>smaEl('push-info').textContent=t;
 const api=async(path,sub)=>{
   const response=await fetch('./push/'+path,{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+smaEl('push-code').value.trim()},body:JSON.stringify(sub||{}),redirect:'error',cache:'no-store'});
   if(!response.ok)throw Error('HTTP '+response.status);
   return response.json();
 };
 smaEl('push-enable').addEventListener('click',async()=>{
   try{
    if(!window.isSecureContext||!window.PushManager||!navigator.serviceWorker)throw Error('unsupported');
    if(await Notification.requestPermission()!=='granted')throw Error('permission');
    const config=await api('key'),reg=await navigator.serviceWorker.ready;
    const sub=await reg.pushManager.getSubscription()||await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:config.key});
    await api('subscribe',sub);
    info('Ο διακομιστής έστειλε δοκιμή. Έλεγξε αν έφτασε στο κινητό.');
   }catch(e){info('Δεν επιβεβαιώθηκε το Web Push. Έλεγξε διεύθυνση διακομιστή, κωδικό και άδεια. '+e.message)}
   finally{smaEl('push-code').value=''}
 });
 smaEl('push-off').addEventListener('click',async()=>{
   try{const reg=await navigator.serviceWorker.getRegistration(),sub=await reg?.pushManager.getSubscription();
     if(sub&&!(await sub.unsubscribe()))throw Error();
     info('Η εγγραφή push αυτής της συσκευής ακυρώθηκε.');
   }catch{info('Δεν επιβεβαιώθηκε ακύρωση. Έλεγξε τις άδειες του ιστοτόπου.')}
 });
}

const mpPairs={bitcoin:'XBT',ethereum:'ETH',solana:'SOL',sui:'SUI',chainlink:'LINK',hyperliquid:'HYPE',bittensor:'TAO',near:'NEAR','polygon-ecosystem-token':'POL',litecoin:'LTC'};
async function mpHistory(c,seconds,generation){
  const key=mpKey(c,seconds),old=mobilePro.cache.get(key),step=mpInterval(seconds);
  if(old&&Date.now()-old.at<Math.max(60000,Math.min(step*1000,900000))&&mpHistoryReturn(old.bars,seconds)!==null)return old;
  const pair=mpPairs[c.id];if(!pair)return null;
  let entry=null;const valid=()=>generation===mobilePro.generation;
  const fresh=e=>e&&e.bars.length>1&&Date.now()/1000-e.bars.at(-1).t<=Math.max(180,step*2);
  try{
    const data=await mpPublic('https://api.kraken.com/0/public/OHLC?pair='+pair+'USD&interval='+step/60,'Kraken',generation);
    if(data.error?.length)throw Error('Kraken');
    const rows=Object.entries(data.result||{}).find(([k,v])=>k!=='last'&&Array.isArray(v))?.[1];
    const bars=mpNormalize(rows,'Kraken');if(bars.length>1)entry={bars,source:'Kraken',at:Date.now()};
  }catch(e){}
  if((!fresh(entry)||mpHistoryReturn(entry.bars,seconds)===null)&&valid()&&Date.now()>=(mobilePro.coinbaseUnsupported.get(c.id)||0)){
    try{
      const sym=pair==='XBT'?'BTC':pair;let end=Math.floor(Date.now()/1000);let begin=end-Math.max(seconds+step*3,step*60);const all=[];
      // Coinbase returns no more than 300 buckets per request. At most two pages for these periods.
      for(let page=0;page<2&&end>begin;page++){
        const start=Math.max(begin,end-step*290);
        const url='https://api.exchange.coinbase.com/products/'+sym+'-USD/candles?granularity='+step+'&start='+encodeURIComponent(new Date(start*1000).toISOString())+'&end='+encodeURIComponent(new Date(end*1000).toISOString());
        const data=await mpPublic(url,'Coinbase',generation);if(!Array.isArray(data))throw Error('Coinbase');all.push(...data);end=start;
      }
      const bars=mpNormalize(all,'Coinbase');const candidate={bars,source:'Coinbase',at:Date.now()};
      if(bars.length>1&&(!entry||!fresh(entry)||mpHistoryReturn(bars,seconds)!==null))entry=candidate;
    }catch(e){if(/HTTP 404/.test(e.message||''))mobilePro.coinbaseUnsupported.set(c.id,Date.now()+3600000);}
  }
  if(!valid())return null;if(entry)mobilePro.cache.set(key,entry);return entry||old||null;
}
function mpEntry(c){return mobilePro.cache.get(mpKey(c,mpPeriod()));}
function mpReturn(c){const entry=mpEntry(c);if(entry&&Date.now()/1000-entry.bars.at(-1).t<=Math.max(180,mpInterval(mpPeriod())*2)){const v=mpHistoryReturn(entry.bars,mpPeriod());if(v!==null)return {v,source:entry.source};}if(mpPeriod()===86400&&mpNum(c.day_pct)!==null)return {v:c.day_pct,source:c.live_quote?'CoinGecko':'Cloud'};return {v:null,source:'—'};}
function mpSetOptions(select,coins){const key=coins.map(c=>c.symbol).join('|');if(select.dataset.key===key)return;const old=select.value;select.replaceChildren(...coins.map(c=>new Option(c.symbol,c.symbol)));select.dataset.key=key;if(coins.some(c=>c.symbol===old))select.value=old;}
function mobileRender(){if(!state.snapshot||!mp('rows'))return;const coins=state.snapshot.coins;const identity=coins.map(c=>c.symbol+'='+c.id).join('|');if(identity!==mobilePro.identity){mobilePro.generation++;mobilePro.identity=identity;mobilePro.loaded=false;mobilePro.historyBusy=false;for(const id of ['coin','source','dest','alert-coin'])mpSetOptions(mp(id),coins);if(mp('source').value===mp('dest').value&&coins.length>1)mp('dest').selectedIndex=1;mpSetAlertUnits();mobilePro.drawKey='';mpPresets();}
const data=coins.map(c=>({c,r:mpReturn(c)}));data.sort((a,b)=>{if(mp('sort').value==='value')return (b.c.value_usd||0)-(a.c.value_usd||0);if(a.r.v===null)return b.r.v===null?0:1;if(b.r.v===null)return -1;return mp('sort').value==='up'?b.r.v-a.r.v:a.r.v-b.r.v;});const frag=document.createDocumentFragment();for(const {c,r} of data){const row=div('mp-row');const previous=mobilePro.prices.get(c.symbol),spot=mobilePro.spot.get(c.id),fresh=spot&&Date.now()-spot.at<90000,price=fresh?spot.price:mpNum(c.price_usd);if(price!==null&&previous!==undefined&&price!==previous)mobilePro.moves.set(c.symbol,{dir:price>previous?'up':'down',at:Date.now()});if(price!==null)mobilePro.prices.set(c.symbol,price);const move=mobilePro.moves.get(c.symbol);if(move&&Date.now()-move.at<4000)row.classList.add(move.dir+'-price');const symbol=document.createElement('span');symbol.textContent=c.symbol;const pr=document.createElement('span');pr.textContent=(move&&Date.now()-move.at<4000?(move.dir==='up'?'▲ ':'▼ '):'')+priceFmt(price,'USD');const tag=document.createElement('small');tag.textContent=fresh?spot.source:spot?'Παλιό spot · αναφορά':'Αναφορά';pr.append(tag);const change=document.createElement('span');change.className=direction(r.v);change.textContent=r.v===null?'N/A':(r.v>0?'▲ ':r.v<0?'▼ ':'')+percent(r.v);const source=document.createElement('small');source.textContent=r.source;change.append(source);const value=document.createElement('span');value.textContent=c.value_usd==null?'—':'$'+fmtNum(c.value_usd);value.title='Αξία θέσης από τιμή αναφοράς';row.append(symbol,pr,change,value);row.tabIndex=0;row.setAttribute('role','button');row.setAttribute('aria-label','Γράφημα '+c.symbol);const selectCoin=()=>{mp('coin').value=c.symbol;mobilePro.zoom=1;mobilePro.drawKey='';mpDraw();mpQuoteDetails();};row.addEventListener('click',selectCoin);row.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();selectCoin();}});frag.append(row);}mp('rows').replaceChildren(frag);const up=data.filter(x=>x.r.v>0).length,down=data.filter(x=>x.r.v<0).length,flat=data.filter(x=>x.r.v===0).length;mp('breadth').textContent='▲ '+up+'  ▼ '+down+'  = '+flat+'  · Χωρίς απόδοση '+(data.length-up-down-flat);mpDraw();mpStrategy();mpAlertCheck();mpQuoteDetails();}
async function mpLoad(){
  if(!state.token||state.offline||!state.snapshot||document.hidden||navigator.onLine===false)return;
  const generation=++mobilePro.generation,seconds=mpPeriod(),coins=state.snapshot.coins.slice();
  mobilePro.loaded=true;mobilePro.historyBusy=true;let done=0;mp('status').textContent='Φόρτωση ιστορικού 0/'+coins.length;
  try{
    for(const c of coins){if(generation!==mobilePro.generation||!state.token||document.hidden)return;
      await mpHistory(c,seconds,generation);if(generation!==mobilePro.generation)return;
      done++;mobilePro.drawKey='';mobileRender();mp('status').textContent='Φόρτωση ιστορικού '+done+'/'+coins.length;
    }
    const count=coins.filter(c=>mpReturn(c).v!==null).length;
    mp('status').textContent='Ιστορικές αποδόσεις: '+count+'/'+coins.length+' · '+new Date().toLocaleTimeString('el-GR');mobilePro.historyAt=Date.now();
  }finally{if(generation===mobilePro.generation)mobilePro.historyBusy=false;}
}
function mpDraw(){
  const canvas=mp('chart'),c=state.snapshot?.coins.find(c=>c.symbol===mp('coin').value),entry=c&&mpEntry(c);
  const key=[c?.id,mpPeriod(),entry?.at,canvas.clientWidth,mobilePro.zoom,mp('chart-type').value,mp('sma').checked].join('|');
  if(key===mobilePro.drawKey)return;mobilePro.drawKey=key;
  const w=Math.max(1,canvas.clientWidth),h=Math.max(1,canvas.clientHeight),dpr=Math.min(devicePixelRatio||1,2);
  canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);const ctx=canvas.getContext('2d');ctx.scale(dpr,dpr);ctx.fillStyle='#101c2d';ctx.fillRect(0,0,w,h);
  mobilePro.chartBars=[];mobilePro.chartRect=null;mp('chart-detail').textContent='Πάτησε στο γράφημα για τιμές κεριού.';
  if(!entry||entry.bars.length<2||w<60){ctx.fillStyle='#aebed9';ctx.font='12px sans-serif';ctx.fillText('Δεν υπάρχουν διαθέσιμα κεριά',10,25);mp('indicators').textContent='';return;}
  const end=entry.bars.at(-1).t,bars=entry.bars.filter(b=>b.t>=end-mpPeriod()).slice(-720);
  const full=bars.length>=2?bars:entry.bars.slice(-2),visible=full.slice(-Math.max(2,Math.ceil(full.length/mobilePro.zoom)));
  const averages=new Map();let sum=0;entry.bars.forEach((b,i)=>{sum+=b.c;if(i>=20)sum-=entry.bars[i-20].c;if(i>=19)averages.set(b.t,sum/20);});
  const av=mp('sma').checked?visible.map(b=>averages.get(b.t)).filter(Number.isFinite):[];
  const lo=Math.min(...visible.map(b=>b.l),...av),hi=Math.max(...visible.map(b=>b.h),...av),range=hi-lo||hi*.01;
  const y=v=>12+(hi-v)/range*(h-35),dx=Math.max(1,w-60)/visible.length;
  ctx.strokeStyle='#263a53';ctx.lineWidth=1;for(let i=0;i<4;i++){const yy=12+i*(h-35)/3;ctx.beginPath();ctx.moveTo(8,yy);ctx.lineTo(w-48,yy);ctx.stroke();}
  if(mp('chart-type').value==='line'){
    ctx.strokeStyle='#78a7ff';ctx.lineWidth=1.5;ctx.beginPath();visible.forEach((b,i)=>{const x=8+(i+.5)*dx;if(i===0)ctx.moveTo(x,y(b.c));else ctx.lineTo(x,y(b.c));});ctx.stroke();
  }else visible.forEach((b,i)=>{const x=8+(i+.5)*dx;ctx.strokeStyle=ctx.fillStyle=b.c>=b.o?'#55db9d':'#ff8585';ctx.beginPath();ctx.moveTo(x,y(b.h));ctx.lineTo(x,y(b.l));ctx.stroke();ctx.fillRect(x-Math.max(.5,dx*.32),Math.min(y(b.o),y(b.c)),Math.max(1,dx*.64),Math.max(1,Math.abs(y(b.o)-y(b.c))));});
  if(av.length){ctx.strokeStyle='#f6ba65';ctx.lineWidth=1.3;ctx.beginPath();let started=false;visible.forEach((b,i)=>{const a=averages.get(b.t);if(!Number.isFinite(a))return;const x=8+(i+.5)*dx;if(!started){ctx.moveTo(x,y(a));started=true;}else ctx.lineTo(x,y(a));});ctx.stroke();}
  ctx.fillStyle='#aebed9';ctx.font='10px sans-serif';ctx.fillText(hi.toPrecision(5),w-49,13);ctx.fillText(lo.toPrecision(5),w-49,h-20);
  ctx.fillText(new Date(visible[0].t*1000).toLocaleDateString('el-GR'),8,h-5);ctx.textAlign='right';ctx.fillText(new Date(end*1000).toLocaleDateString('el-GR'),w-50,h-5);ctx.textAlign='left';
  mobilePro.chartBars=visible;mobilePro.chartRect={dx,start:8};
  const prices=entry.bars.map(b=>b.c),last=prices.at(-1),sma=prices.length>=20?prices.slice(-20).reduce((a,b)=>a+b,0)/20:null;
  let gain=0,loss=0;for(let i=Math.max(1,prices.length-14);i<prices.length;i++){const change=prices[i]-prices[i-1];gain+=Math.max(0,change);loss+=Math.max(0,-change);}
  const rsi=prices.length>=15?(gain===0&&loss===0?50:loss===0?100:100-100/(1+gain/loss)):null;
  mp('indicators').textContent=entry.source+' · '+new Date(end*1000).toLocaleString('el-GR')+' · '+visible.length+' κεριά / '+mpInterval(mpPeriod())/60+' λεπτά · Τελευταίο '+priceFmt(last,'USD')+' · SMA20 '+priceFmt(sma,'USD')+' · RSI14 (απλό) '+(rsi===null?'N/A':fmtNum(rsi,1));
}
function mpCalc(mode,positions,src,dest,n,fee,price,basis){if(!positions.length||!Number.isFinite(n)||!Number.isFinite(fee)||fee<0||fee>=100)throw Error('Μη έγκυρα στοιχεία');const a=positions.find(c=>c.symbol===src),b=positions.find(c=>c.symbol===dest),total=positions.reduce((t,c)=>t+c.qty*c.price,0);if(mode!=='stress'&&!a)throw Error('Λείπει έγκυρη τιμή νομίσματος');if(mode==='swap'){if(!b||a===b||n<0||n>100)throw Error('Διαφορετικά νομίσματα και ποσοστό 0–100');const amount=a.qty*n/100,gross=amount*a.price,cost=gross*fee/100,received=(gross-cost)/b.price;return {amount,received,cost,value:gross-cost,total:total-cost,ratio:a.price/b.price};}if(mode==='dca'){if(n<0||!(price>0))throw Error('Θετικό κεφάλαιο και τιμή');const cost=n*fee/100,added=(n-cost)/price,qty=a.qty+added;return {added,qty,cost,value:qty*price,average:basis>0&&qty>0?(a.qty*basis+n)/qty:null};}if(mode==='target'){if(n<0)throw Error('Μη αρνητικός στόχος');return {value:a.qty*n*(1-fee/100),current:a.qty*a.price,change:100*(n/a.price-1)};}if(mode==='stress'){if(n< -100)throw Error('Ελάχιστη μεταβολή −100%');return {total:total*(1+n/100),current:total};}if(mode==='quantity'){if(n<0||price<0||!Number.isFinite(price))throw Error('Μη αρνητική τιμή και ποσότητα');return {value:n*price,total:total-a.qty*a.price+n*price,current:total};}throw Error('Άγνωστο εργαλείο');}
function mpStrategy(){if(!state.snapshot)return;mp('strategy-fresh').textContent=state.offline?'OFFLINE · αποθηκευμένες τιμές, όχι τρέχουσες':state.marketAt?'Τιμές αναφοράς: '+new Date(state.marketAt).toLocaleTimeString('el-GR'):'Τιμές τελευταίας cloud καταγραφής (ενδέχεται να είναι παλιές).';const mode=mp('mode').value,positions=advisorPositions(),a=positions.find(c=>c.symbol===mp('source').value),b=mp('dest').value;mp('dest-label').hidden=mode!=='swap';mp('price-label').hidden=!['dca','quantity'].includes(mode);mp('fee-label').hidden=['stress','quantity'].includes(mode);mp('input-caption').textContent={swap:'Ποσοστό ανταλλαγής %',dca:'Κεφάλαιο USD',target:'Στόχος τιμής USD',stress:'Μεταβολή αγοράς %',quantity:'Νέα ποσότητα'}[mode];const n=mp('input').valueAsNumber,price=mp('price').valueAsNumber,fee=mp('fee').valueAsNumber,eurRate=state.snapshot.total.usd>0?state.snapshot.total.eur/state.snapshot.total.usd:null;const usd=v=>v==null?'N/A':'$'+fmtNum(v)+(eurRate>0?' / €'+fmtNum(v*eurRate):'');try{const r=mpCalc(mode,positions,a?.symbol,b,n,fee,price,state.costBasis?.cost_usd?.[a?.symbol]);let lines=[];if(mode==='swap')lines=['Δίνεις '+r.amount.toPrecision(8)+' '+a.symbol,'Λαμβάνεις '+r.received.toPrecision(8)+' '+b,'Κόστος: '+usd(r.cost),'Καθαρή αξία: '+usd(r.value),'Συνολική αξία μετά: '+usd(r.total)];else if(mode==='dca')lines=['Πρόσθετη ποσότητα: '+r.added.toPrecision(8),'Σύνολο: '+r.qty.toPrecision(8),'Νέα μέση τιμή: '+usd(r.average),'Αξία στη νέα τιμή: '+usd(r.value)];else if(mode==='target')lines=['Καθαρή αξία στόχου: '+usd(r.value),'Τρέχουσα αξία: '+usd(r.current),'Απαιτούμενη μεταβολή: '+percent(r.change)];else if(mode==='stress')lines=['Τρέχουσα αξία: '+usd(r.current),'Υποθετική αξία: '+usd(r.total)];else lines=['Νέα αξία θέσης: '+usd(r.value),'Νέα συνολική αξία: '+usd(r.total)];mp('result').textContent=lines.join('\n')+(positions.length!==state.snapshot.coins.length?'\nΜερική κάλυψη τιμών.':'')+'\nEUR: ενδεικτική τρέχουσα ισοτιμία.';}catch(e){mp('result').textContent=e.message;}}
function mpPresets(){const mode=mp('mode').value,a=advisorPositions().find(c=>c.symbol===mp('source').value);const choices=mode==='swap'?[10,25,50,75,100]:mode==='dca'?[10,25,50,100]:mode==='stress'?[-50,-30,-10,10,30,50]:mode==='target'?[.5,1,2,3,5,10]:[.5,1,2,3];mp('presets').replaceChildren(...choices.map(v=>{const btn=document.createElement('button');btn.type='button';btn.textContent=mode==='target'||mode==='quantity'?v+'x':mode==='dca'?'$'+v:v+'%';btn.onclick=()=>{mp('input').value=mode==='target'?v*(a?.price||0):mode==='quantity'?v*(a?.qty||0):v;mpStrategy();};return btn;}));if(a)mp('price').value=a.price;mp('input').value=mode==='swap'?25:mode==='dca'?25:mode==='stress'?-30:mode==='target'?(a?.price||0)*2:a?.qty||0;mpStrategy();}
mp('period').addEventListener('change',()=>{mobilePro.zoom=1;mobilePro.generation++;mobilePro.historyBusy=false;mobilePro.drawKey='';mobileRender();clearTimeout(mobilePro.timer);mp('status').textContent='Αναμονή φόρτωσης ιστορικού…';mobilePro.timer=setTimeout(()=>void mpLoad(),350);});mp('load').onclick=()=>void mpLoad();mp('sort').onchange=mobileRender;mp('coin').onchange=()=>{mobilePro.zoom=1;mobilePro.drawKey='';mpDraw();mpQuoteDetails();if(!mobilePro.loaded)void mpLoad();};for(const id of ['mode','source'])mp(id).onchange=mpPresets;for(const id of ['dest','input','fee','price'])mp(id).addEventListener('input',mpStrategy);window.addEventListener('resize',()=>{mobilePro.drawKey='';mpDraw();});if('IntersectionObserver'in window){new IntersectionObserver(entries=>{mobilePro.visible=entries.some(e=>e.isIntersecting);if(mobilePro.visible&&state.token){if(!mobilePro.loaded)void mpLoad();void mpSpot();}},{threshold:.2}).observe(document.getElementById('market-pro'));}document.addEventListener('visibilitychange',()=>{if(document.hidden){mobilePro.generation++;mobilePro.loaded=false;mobilePro.historyBusy=false;}else if(mobilePro.visible&&state.token){if(!mobilePro.loaded)void mpLoad();void mpSpot();}});

// Independent exchange spot prices: no changes to cloud valuation or alerts.
async function mpSpot(){
  if(!state.token||state.offline||!state.snapshot||document.hidden||navigator.onLine===false||!mobilePro.visible||mobilePro.spotBusy||Date.now()-mobilePro.spotAt<30000)return;
  const session=mobilePro.spotSession,token=state.token,coins=state.snapshot.coins.filter(c=>mpPairs[c.id]);
  mobilePro.spotBusy=true;mobilePro.spotAt=Date.now();const active=()=>session===mobilePro.spotSession&&state.token===token&&!document.hidden;
  try{
    const known={XETHZUSD:'ETHUSD',XXBTZUSD:'XBTUSD',XLTCZUSD:'LTCUSD'};
    const update=(c,price,source,bid,ask)=>{if(active()&&Number.isFinite(price)&&price>0)mobilePro.spot.set(c.id,{price,source,at:Date.now(),bid:bid>0?bid:null,ask:ask>0?ask:null});};
    async function batch(group,depth=0){
      if(!group.length||!active())return;
      try{
        const data=await mpPublic('https://api.kraken.com/0/public/Ticker?pair='+group.map(c=>mpPairs[c.id]+'USD').join(','),'Kraken',active);
        if(data.error?.length){
          // Split only an invalid-pair response, not rate-limit errors. Cache unsupported pairs.
          if(data.error.some(e=>/unknown asset pair/i.test(String(e)))){
            if(group.length===1){mobilePro.unsupported.set(group[0].id,Date.now()+3600000);return;}
            if(depth<4){const mid=Math.ceil(group.length/2);await batch(group.slice(0,mid),depth+1);await batch(group.slice(mid),depth+1);}
          }else if(data.error.some(e=>/rate limit|throttl/i.test(String(e))))mobilePro.retry.Kraken=Date.now()+300000;
          return;
        }
        for(const [k,v] of Object.entries(data.result||{})){
          const match=group.find(c=>mpPairs[c.id]+'USD'===(known[k]||k));if(match)update(match,Number(v.c?.[0]),'Kraken',Number(v.b?.[0]),Number(v.a?.[0]));
        }
      }catch(e){}
    }
    await batch(coins.filter(c=>Date.now()>=(mobilePro.unsupported.get(c.id)||0)));
    for(const c of coins){
      if(!active())return;const old=mobilePro.spot.get(c.id);if(old&&Date.now()-old.at<60000||Date.now()<(mobilePro.coinbaseUnsupported.get(c.id)||0))continue;
      const sym=mpPairs[c.id]==='XBT'?'BTC':mpPairs[c.id];
      try{const data=await mpPublic('https://api.exchange.coinbase.com/products/'+sym+'-USD/ticker','Coinbase',active);update(c,Number(data.price),'Coinbase',Number(data.bid),Number(data.ask));}catch(e){if(/HTTP 404/.test(e.message||''))mobilePro.coinbaseUnsupported.set(c.id,Date.now()+3600000);}
    }
    if(active()){
      const count=coins.filter(c=>Date.now()-(mobilePro.spot.get(c.id)?.at||0)<90000).length;
      mp('spot-status').textContent='Τιμές ανταλλακτηρίων USD: '+count+'/'+state.snapshot.coins.length+' · ώρα λήψης '+new Date().toLocaleTimeString('el-GR')+' · αξία θέσης από αναφορά';mobileRender();
    }
  }finally{mobilePro.spotBusy=false;}
}
function mpSetAlertUnits(){const coins=state.snapshot?.coins||[],source=mp('alert-coin').value,old=mp('alert-unit').value;mp('alert-unit').replaceChildren(new Option('USD','USD'),...coins.filter(c=>c.symbol!==source).map(c=>new Option(c.symbol,c.symbol)));if([...mp('alert-unit').options].some(o=>o.value===old))mp('alert-unit').value=old;mp('alert-caption').textContent=mp('alert-unit').value==='USD'?'Τιμή USD':'Μονάδες προορισμού / 1 νόμισμα';}
function mpQuoteDetails(){const c=state.snapshot?.coins.find(c=>c.symbol===mp('coin').value),q=c&&mobilePro.spot.get(c.id);if(!q||Date.now()-q.at>90000){mp('quote-details').textContent='Δεν υπάρχει πρόσφατη προσφορά ανταλλακτηρίου για το επιλεγμένο νόμισμα.';return;}const spread=q.bid>0&&q.ask>=q.bid?100*(q.ask-q.bid)/((q.ask+q.bid)/2):null;mp('quote-details').textContent=q.source+' · '+c.symbol+' · Πώληση '+priceFmt(q.bid,'USD')+' · Αγορά '+priceFmt(q.ask,'USD')+' · Διαφορά '+percent(spread)+' · ώρα λήψης '+new Date(q.at).toLocaleTimeString('el-GR');}
function mpAlertCheck(){
  const a=mobilePro.alert;if(!a||a.done||!state.token||state.offline||navigator.onLine===false||document.hidden||!mobilePro.visible)return;
  const coins=state.snapshot?.coins||[],c=coins.find(c=>c.symbol===a.symbol),q=c&&mobilePro.spot.get(c.id);
  if(!q||Date.now()-q.at>90000)return;let value=q.price,source=q.source;
  if(a.unit!=='USD'){const d=coins.find(c=>c.symbol===a.unit),r=d&&mobilePro.spot.get(d.id);if(!r||Date.now()-r.at>90000)return;value=q.price/r.price;source+=' / '+r.source;}
  const hit=a.dir==='above'?value>=a.price:value<=a.price;if(hit){a.done=true;mp('alert-status').textContent='🔔 '+a.symbol+' '+value.toPrecision(7)+' '+a.unit+' · στόχος '+a.price+' · '+source;}
}
mp('alert-set').onclick=()=>{const price=mp('alert-price').valueAsNumber,symbol=mp('alert-coin').value;if(!(price>0)||!symbol){mp('alert-status').textContent='Επίλεξε νόμισμα και θετική τιμή.';return;}mobilePro.alert={price,symbol,unit:mp('alert-unit').value,dir:mp('alert-dir').value,done:false};mp('alert-status').textContent='Ενεργή τοπική ειδοποίηση '+symbol+' · μόνο όσο είναι ανοιχτή η Αγορά PRO.';mpAlertCheck();};mp('alert-coin').onchange=mpSetAlertUnits;mp('alert-unit').onchange=()=>{mp('alert-caption').textContent=mp('alert-unit').value==='USD'?'Τιμή USD':'Μονάδες προορισμού / 1 νόμισμα';};setInterval(()=>{if(mobilePro.visible&&state.token&&!document.hidden){void mpSpot();if(!mobilePro.historyBusy&&(!mobilePro.loaded||Date.now()-mobilePro.historyAt>=Math.max(60000,Math.min(mpInterval(mpPeriod())*1000,900000))))void mpLoad();}},15000);
function mpZoom(factor){mobilePro.zoom=Math.max(1,Math.min(16,mobilePro.zoom*factor));mobilePro.drawKey='';mpDraw();}
mp('zoom-in').onclick=()=>mpZoom(1.5);mp('zoom-out').onclick=()=>mpZoom(1/1.5);mp('zoom-reset').onclick=()=>{mobilePro.zoom=1;mobilePro.drawKey='';mpDraw();};for(const id of ['chart-type','sma'])mp(id).onchange=()=>{mobilePro.drawKey='';mpDraw();};
mp('chart').addEventListener('pointerdown',e=>{const r=mobilePro.chartRect;if(!r||!mobilePro.chartBars.length)return;const x=e.clientX-mp('chart').getBoundingClientRect().left;const i=Math.max(0,Math.min(mobilePro.chartBars.length-1,Math.floor((x-r.start)/r.dx)));const b=mobilePro.chartBars[i];mp('chart-detail').textContent=new Date(b.t*1000).toLocaleString('el-GR')+' · Άνοιγμα '+priceFmt(b.o,'USD')+' · Υψηλό '+priceFmt(b.h,'USD')+' · Χαμηλό '+priceFmt(b.l,'USD')+' · Κλείσιμο '+priceFmt(b.c,'USD');});
sessionStorage.removeItem(SESSION_KEY);const saved=localStorage.getItem(VAULT_KEY);
if(saved){sessionStorage.removeItem(SESSION_KEY);dom['setup-section'].hidden=true;dom['unlock-section'].hidden=false;}

const positionStatus=document.getElementById('edit-status');
let draftRevision=null,draftSha=null;
function populatePosition(symbol){const c=(state.snapshot?.coins||[]).find(x=>x.symbol===symbol);draftRevision=state.portfolioRevision;draftSha=state.portfolioSha;if(!c)return;document.getElementById('edit-symbol').value=c.symbol;document.getElementById('edit-id').value=c.id;document.getElementById('edit-amount').value=c.amount;document.getElementById('edit-cost').value=state.costBasis?.cost_usd?.[symbol]??'';}
document.getElementById('edit-symbol').addEventListener('change',()=>{const sym=document.getElementById('edit-symbol').value.trim().toUpperCase();if((state.snapshot?.coins||[]).some(x=>x.symbol===sym)){const old=draftRevision,oldSha=draftSha;populatePosition(sym);if(old&&old!==state.portfolioRevision)draftRevision=old;if(oldSha&&oldSha!==state.portfolioSha)draftSha=oldSha;}else{for(const id of ['edit-id','edit-amount','edit-cost'])document.getElementById(id).value='';}});
for(const id of ['edit-symbol','edit-id','edit-amount','edit-cost'])document.getElementById(id).addEventListener('input',()=>{if(draftRevision===null){draftRevision=state.portfolioRevision;draftSha=state.portfolioSha;}});
document.getElementById('edit-reset').addEventListener('click',()=>{draftRevision=state.portfolioRevision;draftSha=state.portfolioSha;const sym=document.getElementById('edit-symbol').value.trim().toUpperCase();if((state.snapshot?.coins||[]).some(c=>c.symbol===sym))populatePosition(sym);else for(const id of ['edit-id','edit-amount','edit-cost'])document.getElementById(id).value='';positionStatus.textContent='Τα πεδία ενημερώθηκαν από την τρέχουσα προβολή.';});
async function privateFile(token,url){const response=await fetch(url,{headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+token,'X-GitHub-Api-Version':'2022-11-28'},cache:'no-store',signal:AbortSignal.timeout(18000)});if(!response.ok)throw Error('GitHub HTTP '+response.status);return response.json();}
async function editPosition(remove){
 const token=state.token;if(state.offline||state.editBusy||state.busy||state.portfolioFetchBusy||navigator.onLine===false||!token||!state.portfolioRevision){positionStatus.textContent='Χρειάζεται συγχρονισμένη σύνδεση.';return;}
 const symbol=document.getElementById('edit-symbol').value.trim().toUpperCase();const id=canonicalId(symbol,document.getElementById('edit-id').value.trim().toLowerCase());const a=document.getElementById('edit-amount').value;const amount=Number(a);const c=document.getElementById('edit-cost').value;const cost=Number(c);
 if(!/^[A-Z0-9]{2,16}$/.test(symbol)||(!remove&&(!/^[a-z0-9-]{2,100}$/.test(id)||a===''||!Number.isFinite(amount)||amount<0||c!==''&&(!Number.isFinite(cost)||cost<=0)))){positionStatus.textContent='Έλεγξε σύμβολο, ID, ποσότητα και κόστος.';return;}
 if(remove&&!confirm('Να αφαιρεθεί το '+symbol+' από το χαρτοφυλάκιο; Δεν γίνεται συναλλαγή.'))return;
 const expected=draftRevision??state.portfolioRevision;if(expected!==state.portfolioRevision||draftSha&&draftSha!==state.portfolioSha){positionStatus.textContent='Οι θέσεις άλλαξαν μετά την έναρξη επεξεργασίας. Πάτησε Ανανέωση πεδίων.';return;}const buttons=['edit-save','edit-delete'].map(x=>document.getElementById(x));state.editBusy=true;buttons.forEach(b=>b.disabled=true);positionStatus.textContent='Έλεγχος και αποστολή…';
 try{const repo=await privateFile(token,'https://api.github.com/repos/'+REPOSITORY);if(repo.private!==true)throw Error('Το repository δεν είναι ιδιωτικό.');const file=await privateFile(token,VERIFY_URL);const data=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(file.content.replace(/\s/g,'')),x=>x.charCodeAt(0))));if((draftSha||state.portfolioSha)&&file.sha!==(draftSha||state.portfolioSha)||validatePrivatePortfolio(data).revision!==expected)throw Error('Οι θέσεις άλλαξαν σε άλλη συσκευή. Ανανέωσε και έλεγξε ξανά την αλλαγή.');const idx=data.coins.findIndex(x=>x.symbol===symbol);if(remove){if(idx<0)throw Error('Το νόμισμα δεν υπάρχει.');if(data.coins.length===1)throw Error('Η διαγραφή του τελευταίου νομίσματος δεν υποστηρίζεται από τον cloud monitor.');data.coins.splice(idx,1);}else{if(data.coins.some(x=>x.symbol!==symbol&&canonicalId(x.symbol,x.coingecko_id)===id))throw Error('Διπλό CoinGecko ID.');if(idx<0&&data.coins.length>=50)throw Error('Μέγιστο 50 νομίσματα.');const quote=await fetch('https://api.coingecko.com/api/v3/coins/markets?'+new URLSearchParams({ids:id,vs_currency:'usd'}),{signal:AbortSignal.timeout(15000)});if(!quote.ok)throw Error('Αδυναμία επαλήθευσης CoinGecko ID.');const result=await quote.json();const asset=Array.isArray(result)?result.find(x=>x.id===id):null;if(!(asset?.current_price>0)||String(asset?.symbol).toUpperCase()!==symbol)throw Error('Άγνωστο ή ασύμβατο CoinGecko ID / σύμβολο.');const coin={symbol,coingecko_id:id,amount};if(idx<0)data.coins.push(coin);else data.coins[idx]=coin;}
 data.cost_basis_usd={...(data.cost_basis_usd??state.costBasis?.cost_usd??{})};if(remove)delete data.cost_basis_usd[symbol];else if(c!=='')data.cost_basis_usd[symbol]=cost;else if(idx<0)delete data.cost_basis_usd[symbol];data.sync_schema=2;data.mobile_synced_at=new Date().toISOString();const revision=validatePrivatePortfolio(data).revision;
 const payload={message:'Sync portfolio from Android / Chrome',content:bytesB64(new TextEncoder().encode(JSON.stringify(data,null,2)+'\n')),sha:file.sha};
 for(let attempt=0;attempt<3;attempt++){if(token!==state.token)throw Error('Η σύνδεση έκλεισε.');let error='';try{const response=await fetch(VERIFY_URL,{method:'PUT',headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+token,'Content-Type':'application/json','X-GitHub-Api-Version':'2022-11-28'},body:JSON.stringify(payload),signal:AbortSignal.timeout(20000)});if(response.ok){error='';break;}if(![409,422,500,502,503,504].includes(response.status))throw Error('GitHub HTTP '+response.status+' · απαιτείται Contents: Read and write.');error='GitHub HTTP '+response.status;}catch(e){if(e.name!=='TimeoutError'&&e.name!=='AbortError'&&e.name!=='TypeError')throw e;error=e.message;}
 const latest=await privateFile(token,VERIFY_URL);const decoded=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(latest.content.replace(/\s/g,'')),x=>x.charCodeAt(0))));if(JSON.stringify(decoded)===JSON.stringify(data))break;if(latest.sha!==file.sha)throw Error('Σύγκρουση αλλαγών. Δεν έγινε αντικατάσταση.');if(attempt===2)throw Error(error||'Αποτυχία αποστολής');await new Promise(r=>setTimeout(r,1500*(attempt+1)));}
 if(token!==state.token)return;const verified=await privateFile(token,VERIFY_URL);const finalData=decodePrivateBlob(verified);if(JSON.stringify(finalData)!==JSON.stringify(data))throw Error('Η νέα έκδοση δεν επιβεβαιώθηκε ή άλλαξε μετά την αποστολή.');
 if(token!==state.token)return;positionStatus.textContent='Αποθηκεύτηκε στο ιδιωτικό GitHub · SHA '+String(verified.sha||'').slice(0,12);await refresh(true);draftRevision=state.portfolioRevision;draftSha=state.portfolioSha;
 }catch(e){positionStatus.textContent='Δεν επιβεβαιώθηκε αποθήκευση: '+e.message+' Τα πεδία διατηρήθηκαν.';}finally{state.editBusy=false;buttons.forEach(b=>b.disabled=state.offline||navigator.onLine===false);}
}
document.getElementById('edit-save').addEventListener('click',()=>editPosition(false));document.getElementById('edit-delete').addEventListener('click',()=>editPosition(true));

// Shared targets are private; no browser storage of rule values or background promise.
function decodePrivateBlob(file){
  if(typeof file?.content!=='string'||!(/^[a-f0-9]{40}$/i.test(file.sha||'')))throw Error('Μη έγκυρο GitHub blob');
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(file.content.replace(/\s/g,'')),x=>x.charCodeAt(0))));
}
const targetEl=id=>document.getElementById('target-'+id);
let targetDraftSha=null;
function renderSharedTargets(){
  if(!targetEl('list')||!state.snapshot)return;
  const online=!!state.token&&!state.offline&&navigator.onLine!==false;
  const fresh=online&&!state.holdingsSyncError&&Date.now()-state.holdingsCheckedAt<=120000;
  targetEl('revision').textContent=state.targetError?'Σφάλμα στόχων: '+state.targetError:(!fresh?'Μη επιβεβαιωμένος συγχρονισμός':state.portfolioSha?'SHA '+state.portfolioSha.slice(0,12)+' · '+new Date(state.holdingsCheckedAt).toLocaleTimeString('el-GR',{timeZone:'Europe/Athens'}):'Δεν επιβεβαιώθηκε SHA');
  mpSetOptions(targetEl('coin'),[...state.snapshot.coins,...state.targets.filter(r=>!state.snapshot.coins.some(c=>c.symbol===r.symbol))]);
  if(!targetDraftSha&&fresh&&state.portfolioSha)loadTargetDraft();
  const list=state.targets.map(r=>r.symbol+' · '+(r.price_below===null?'—':'≤ $'+r.price_below)+' · '+(r.drop_24h===null?'—':'πτώση ≥ '+r.drop_24h+'%')+(r.priority_below===null?'':' · ειδικό ≤ $'+r.priority_below));
  targetEl('list').replaceChildren(...list.map(t=>div('muted',t)));
  for(const k of ['save','delete'])targetEl(k).disabled=!fresh||!state.portfolioSha||!!state.targetError||state.editBusy;
  if(!fresh||document.hidden||state.targetError)return;
  const quotes=new Map(state.snapshot.coins.filter(c=>c.live_quote).map(c=>[c.symbol,{id:c.id,usd:c.price_usd,day:c.day_pct,at:c.quote_at,source:c.quote_source||'CoinGecko'}]));
  const hits=targetTransitions(state.targets,quotes,state.targetLatches,Date.now()/1000);
  if(hits.length){targetEl("banner").hidden=false;targetEl('notice').textContent=hits.map(({rule,level,quote:q})=>(level===2?'ΕΙΔΙΚΟ ΟΡΙΟ · ':'')+rule.symbol+' · '+priceFmt(q.usd,'USD')+' · 24h '+percent(q.day)+' · '+q.source+' · '+new Date(q.at*1000).toLocaleString('el-GR',{timeZone:'Europe/Athens'})).join(' | ');}
}
function loadTargetDraft(){
  targetDraftSha=state.portfolioSha;
  const r=state.targets.find(x=>x.symbol===targetEl('coin').value);
  for(const [id,k] of [['price','price_below'],['drop','drop_24h'],['priority','priority_below']])targetEl(id).value=r?.[k]??'';
}
async function saveSharedTarget(remove=false){
  if(!state.token||state.offline||state.editBusy||state.busy||state.portfolioFetchBusy||navigator.onLine===false||!state.portfolioSha||state.targetError||state.holdingsSyncError||Date.now()-state.holdingsCheckedAt>120000)return;
  const expected=targetDraftSha||state.portfolioSha,token=state.token;
  if(expected!==state.portfolioSha){targetEl('status').textContent='Άλλαξε το SHA. Φόρτωσε ξανά τα πεδία.';return;}
  const symbol=targetEl('coin').value,coin=state.snapshot.coins.find(c=>c.symbol===symbol);
  if(!coin&&!remove)return;
  let next;
  try{
    const others=state.targets.filter(r=>r.symbol!==symbol);
    const val=id=>targetEl(id).value.trim()===''?null:Number(targetEl(id).value);
    next=validateTargets(remove?others:[...others,{symbol:coin.symbol,coingecko_id:coin.id,price_below:val('price'),drop_24h:val('drop'),priority_below:val('priority')}]);
  }catch(e){targetEl('status').textContent=e.message;return;}
  if(!confirm('Αποθήκευση στόχων στο ιδιωτικό GitHub; Δημιουργείται commit και ενδέχεται να εκτελεστούν υπάρχοντα workflows.'))return;
  state.editBusy=true;renderSharedTargets();targetEl('status').textContent='Έλεγχος SHA…';
  try{
    const repo=await privateFile(token,'https://api.github.com/repos/'+REPOSITORY);
    if(repo.private!==true)throw Error('Το repository δεν είναι ιδιωτικό.');
    const file=await privateFile(token,VERIFY_URL),data=decodePrivateBlob(file);
    if(file.sha!==expected||token!==state.token)throw Error('Σύγκρουση SHA ή αποσύνδεση. Ανανέωσε.');
    const positions=validatePrivatePortfolio(data).coins;
    const former=validateTargets(data.monitor_targets===undefined?[]:data.monitor_targets);
    if(next.some(r=>!positions.some(c=>c.symbol===r.symbol&&c.id===r.coingecko_id)&&!former.some(x=>JSON.stringify(x)===JSON.stringify(r))))throw Error('Στόχος εκτός χαρτοφυλακίου/watchlist.');
    data.monitor_targets=next;
    const payload={message:'Update private monitor targets',sha:file.sha,content:bytesB64(new TextEncoder().encode(JSON.stringify(data,null,2)+'\n'))};
    let failed=false;
    try{const response=await fetch(VERIFY_URL,{method:'PUT',headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+token,'Content-Type':'application/json','X-GitHub-Api-Version':'2022-11-28'},body:JSON.stringify(payload),signal:AbortSignal.timeout(20000)});failed=!response.ok;}catch(e){failed=true;}
    if(token!==state.token)return;
    const verified=await privateFile(token,VERIFY_URL);
    if(JSON.stringify(decodePrivateBlob(verified))!==JSON.stringify(data))throw Error(failed?'Δεν επιβεβαιώθηκε εγγραφή ή το GitHub άλλαξε.':'Άλλαξε το GitHub μετά την εγγραφή.');
    if(token!==state.token)return;
    targetEl('status').textContent='Επιβεβαιωμένο GitHub SHA '+verified.sha.slice(0,12);
    await refresh(true);targetDraftSha=state.portfolioSha;
  }catch(e){targetEl('status').textContent=e.message;}
  finally{state.editBusy=false;renderSharedTargets();}
}
if(targetEl('coin')){
  targetEl('dismiss').onclick=()=>{targetEl('banner').hidden=true;};
  targetEl('coin').onchange=loadTargetDraft;
  targetEl('load').onclick=loadTargetDraft;
  targetEl('save').onclick=()=>saveSharedTarget(false);
  targetEl('delete').onclick=()=>saveSharedTarget(true);
  for(const k of ['price','drop','priority'])targetEl(k).oninput=()=>{if(!targetDraftSha)targetDraftSha=state.portfolioSha;};
}
const CHAT_VAULT='cpm_advisor_encrypted_history_v1';let historyKey=null,historySalt=null;
function historyStatus(msg){document.getElementById('history-status').textContent=msg;}
function forgetHistory(){historyKey=null;historySalt=null;localStorage.removeItem(CHAT_VAULT);document.getElementById('history-password').value='';historyStatus('Η αποθηκευμένη μνήμη διαγράφηκε.');}
async function saveHistory(){if(!historyKey||!historySalt)return;const key=historyKey,salt=historySalt,iv=crypto.getRandomValues(new Uint8Array(12));try{const bytes=new TextEncoder().encode(JSON.stringify(advisorHistory.slice(-30).map(m=>({role:m.role,content:String(m.content).slice(0,8000)}))));const cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv},key,bytes);if(historyKey!==key)return;localStorage.setItem(CHAT_VAULT,JSON.stringify({salt:bytesB64(salt),iv:bytesB64(iv),data:bytesB64(new Uint8Array(cipher))}));historyStatus('Η μνήμη αποθηκεύτηκε κρυπτογραφημένα στη συσκευή.');}catch(e){historyStatus('Δεν αποθηκεύτηκε η μνήμη.');}}
document.getElementById('history-enable').addEventListener('click',async()=>{if(!state.token)return;const input=document.getElementById('history-password');const password=input.value;if(password.length<8){historyStatus('Χρειάζονται 8+ χαρακτήρες.');return;}try{const saved=JSON.parse(localStorage.getItem(CHAT_VAULT)||'null');const salt=saved?b64Bytes(saved.salt):crypto.getRandomValues(new Uint8Array(16));const key=await deriveKey(password,salt,['encrypt','decrypt']);if(saved){const raw=await crypto.subtle.decrypt({name:'AES-GCM',iv:b64Bytes(saved.iv)},key,b64Bytes(saved.data));const list=JSON.parse(new TextDecoder().decode(raw));if(!Array.isArray(list))throw Error('invalid history');advisorClearConversation(false);advisorHistory=list.filter(m=>['user','assistant'].includes(m.role)&&typeof m.content==='string').slice(-30);for(let i=0;i<advisorHistory.length;i+=2){const u=advisorHistory[i],a=advisorHistory[i+1];if(u?.role==='user'&&a?.role==='assistant')advisorShowAnswer({text:a.content,intent:'social',cards:[]},u.content);}}historyKey=key;historySalt=salt;input.value='';await saveHistory();}catch(e){historyStatus('Αδυναμία ξεκλειδώματος ή αποθήκευσης μνήμης.');}});
document.getElementById('history-forget').addEventListener('click',()=>{if(confirm('Να διαγραφεί η κρυπτογραφημένη μνήμη;'))advisorClearConversation(true);});
document.getElementById('advisor-share').addEventListener('change',()=>{if(!document.getElementById('advisor-share').checked)advisorClearConversation(true);});
document.getElementById('groq-key').addEventListener('change',()=>{if(advisorHistory.length&& !document.getElementById('advisor-share').checked){advisorHistory=[];void saveHistory();}});

function startDesk(host){
 const $=id=>document.getElementById('d-'+id),root=document.getElementById('desk');
 const node=(name,cls,value)=>{const e=document.createElement(name);if(cls)e.className=cls;if(value!=null)e.textContent=value;return e};
 const add=(e,...children)=>{e.append(...children);return e};
 const button=(name,cb,cls='')=>{let b=node('button',cls,name);b.type='button';b.onclick=cb;return b};
 const pair=(e,k,v,cls='')=>add(e,add(node('div','dpair'),node('span','',k),node('b',cls,v)));
 const colors=['#67ead1','#91afff','#d4a0ff','#ffc67b','#64ccff','#f98f9e','#bce58b','#a1b1c6'];
 const num=(n,d=2)=>Number.isFinite(n)?n.toLocaleString('el-GR',{maximumFractionDigits:d,minimumFractionDigits:d}):'—';
 const qty=n=>Number.isFinite(n)?n.toLocaleString('el-GR',{maximumSignificantDigits:10}):'—';
 const money=(n,unit=currency)=>Number.isFinite(n)?(unit==='usd'?'$':'€')+num(n):'—';
 const price=(n,unit=currency)=>n>0?(unit==='usd'?'$':'€')+(n<1?qty(+n.toPrecision(6)):num(n,n<10?4:2)):'—';
 const percent=n=>Number.isFinite(n)?(n>0?'+':'')+num(n)+'%':'—';
 const stamp=(n,full=false)=>Number.isFinite(n)&&n>0?new Date(n).toLocaleString('el-GR',{timeZone:'Europe/Athens',hour:'2-digit',minute:'2-digit',...(full?{day:'2-digit',month:'2-digit'}:{second:'2-digit'})}):'—';
 const number=id=>{let val=$(id).value.trim().replace(',','.');return /^(?:\d+\.?\d*|\.\d+)$/.test(val)&&Number.isFinite(+val)?+val:NaN};
 let showPurchase=true;
 let currency='usd',page='home',days=7,watch=false,selected='',mode='buy',data=null,coins=[],active=[],total=0,partial=false,points=[],oldest=0,stale=true,lastShape='',hover=-1;
 const icons=['M3 10L12 3 21 10V21H15V14H9V21H3Z','M3 17L10 10 14 14 21 5M14 5H21V12','M3 5H21M6 12H18M9 19H15M8 3V7M15 10V14M11 17V21','M12 2L15 9 22 12 15 15 12 22 9 15 2 12 9 9Z','M3 3H10V10H3ZM14 3H21V10H14ZM3 14H10V21H3ZM14 14H21V21H14Z'];
 function section(name){
  page=name;
  for(const id of ['home','plan','status','tools'])$(id).hidden=name!==id;
  for(const b of $('nav').children)b.classList.toggle('on',b.dataset.tab===name||(b.dataset.tab==='tools'&&host.tools?.[name]&&name!=='market-pro'&&name!=='offline-advisor'));
  host.show?.(name);window.scrollTo(0,0);draw();
 }
 const pages=host.tools?[['home','Αρχική',0],['market-pro','Αγορά',1],['plan','Σενάρια',2],['offline-advisor','Advisor',3],['tools','Μενού',4]]:[['home','Αρχική',0],['plan','Σενάρια',2],['status','Δεδομένα',4]];
 for(const [key,name,i] of pages){
   const b=button('',()=>section(key));b.dataset.tab=key;
   const svg=document.createElementNS('http://www.w3.org/2000/svg','svg'),path=document.createElementNS(svg.namespaceURI,'path');
   svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('width','21');svg.setAttribute('height','21');path.setAttribute('d',icons[i]);svg.append(path);add(b,svg,name);$('nav').append(b);
 }
 for(const [id,title] of Object.entries({...host.tools,status:'Πηγές & εξαγωγή'}))$('links').append(button(title,()=>section(id)));
 $('lock').hidden=!host.lock;$('lock').onclick=host.lock;
 $('refresh').hidden=!host.refresh;
 $('refresh').onclick=async()=>{const b=$('refresh');b.disabled=true;b.textContent='…';try{await host.refresh()}finally{b.disabled=false;b.textContent='↻'}};
 $('currency').onclick=()=>{currency=currency==='usd'?'eur':'usd';$('currency').textContent=currency.toUpperCase();update(data)};
 $('hide').onclick=()=>{let on=root.classList.toggle('mask');$('hide').setAttribute('aria-pressed',String(on));$('hide').setAttribute('aria-label',on?'Εμφάνιση στοιχείων':'Απόκρυψη στοιχείων')};
 const signed=(n,u)=>Number.isFinite(n)?(n<0?'−':n>0?'+':'')+money(Math.abs(n),u):'—';
 const tone=n=>n<0?'neg':n>0?'pos':'';
 function purchasePanel(){
   if(!data)return;
   const box=$('purchase-details'),r=purchaseReport(active);
   box.hidden=!showPurchase;$('purchase-toggle').textContent=showPurchase?'Απόκρυψη':'Εμφάνιση';
   $('purchase-toggle').setAttribute('aria-expanded',String(showPurchase));
   root.classList.toggle('no-purchase',!showPurchase);
   const usable=r.covered>0&&r.percent!==null;
   const card=$('purchase-card'),negative=showPurchase&&usable&&r.usd<0,positive=showPurchase&&usable&&r.usd>0;
   card.classList.toggle('purchase-negative',negative);
   card.classList.toggle('purchase-positive',positive);
   $('purchase-heading').textContent=negative?'Ζημία από αγορά':positive?'Κέρδος από αγορά':'Κέρδος / ζημία από αγορά';
   $('purchase-value').textContent=usable?signed(r.usd,'usd'):'—';
   $('purchase-value').className='dprivate '+tone(r.usd);
   $('purchase-eur').textContent=usable?signed(r.eur,'eur'):'—';
   $('purchase-eur').className='dprivate '+tone(r.usd);
   $('purchase-pct').textContent=usable?percent(r.percent)+' (USD)':'—';
   $('purchase-pct').className='dprivate '+tone(r.usd);
   $('purchase-invested').textContent=usable?money(r.invested,'usd'):'—';
   $('purchase-scope').textContent=r.covered+'/'+active.length+' θέσεις · '+(r.complete?'Πλήρες':usable?'Μερικό':'Χωρίς αποτέλεσμα');
   $('purchase-note').textContent=(r.missingCost.length?'Λείπει μέση τιμή αγοράς: '+r.missingCost.join(', ')+'. ':'')+
     (r.missingQuote.length?'Λείπει τιμή αποτίμησης: '+r.missingQuote.join(', ')+'. ':'')+
     (usable&&!data.demo&&(stale||data.error)?'Ενδεικτικό αποτέλεσμα με τιμές αναφοράς. ':'')+
     (data.costError?'Συγχρονισμός κόστους: '+data.costError+'. ':'')+
     'Μη πραγματοποιημένο αποτέλεσμα ανοικτών θέσεων. EUR σε ισοτιμία τιμών της προβολής. Δεν περιλαμβάνει κλεισμένες συναλλαγές.';
 }
 $('purchase-toggle').onclick=()=>{showPurchase=!showPurchase;purchasePanel();rows()};
 $('watch').onclick=()=>{watch=!watch;$('watch').classList.toggle('on',watch);rows()};
 $('age').onclick=()=>section('status');$('search').oninput=rows;$('sort').onchange=rows;
 for(const b of $('span').children)b.onclick=()=>{days=+b.dataset.days;for(const item of $('span').children)item.classList.toggle('on',item===b);draw()};
 const val=c=>c[currency]*c.q,weight=c=>!partial&&total>0&&c.p?100*val(c)/total:null;
 function inspect(c){watch=!c.q;$('watch').classList.toggle('on',watch);$('search').value='';selected=c.s;rows();$('rows').querySelector('.on')?.scrollIntoView({block:'center',behavior:'smooth'})}
 function rows(){
    let list=coins.filter(c=>(watch?!c.q:c.q>0)&&c.s.includes($('search').value.trim().toUpperCase()));
    const sort=$('sort').value;
    if(sort==='s')list.sort((a,b)=>a.s.localeCompare(b.s));
    if(sort==='n'||sort==='p')list.sort((a,b)=>a.day==null?1:b.day==null?-1:(a.day-b.day)*(sort==='p'?-1:1));
    const box=$('rows');box.replaceChildren();
    if(!list.length)box.append(node('p','dnote',watch?'Δεν υπάρχουν αντίστοιχες καταχωρίσεις με μηδενική ποσότητα.':'Δεν βρέθηκε ενεργή θέση.'));
    for(const c of list){
     const isOpen=selected===c.s;
     const b=button('',()=>{selected=isOpen?'':c.s;rows()},'drow'+(isOpen?' on':''));
     b.setAttribute('aria-expanded',String(isOpen));
     const logo=node('i','dlogo',c.s[0]);logo.style.color=c.color;
     let label=add(node('span','dname'),logo,add(node('span','',c.s),node('small','dprivate',qty(c.q))));
     let right=add(node('span','dprivate',c.p?money(val(c)):'—'),node('small','dphone',weight(c)!=null?num(weight(c),1)+'%':''));
     const trend=c.day==null?'':c.day>=0?'pos':'neg';
     let quote=add(node('span','',price(c[currency])),node('small','dphone '+trend,percent(c.day)));
     const costResult=positionPurchaseResult(c.q,c.usd,c.eur,c.cost);
     if(showPurchase&&c.q>0){
       const v=costResult?costResult[currency]:null;
       right.append(node('small','dpl dprivate '+tone(v),costResult?signed(v,currency)+' · '+percent(costResult.percent)+' USD':'Κόστος/τιμή —'));
     }
     if(!c.recent)quote.append(node('small','warn',c.p?'Ιστορική':'Χωρίς τιμή'));
     add(b,label,quote,node('span','dpill '+trend,percent(c.day)),node('span','',weight(c)!=null?num(weight(c),1)+'%':'—'),right);box.append(b);
     if(isOpen){
       const info=node('div','dinfo');pair(info,'Τιμή USD / EUR',price(c.usd,'usd')+' / '+price(c.eur,'eur'));
       pair(info,'Μέση τιμή αγοράς',price(c.cost,'usd'));
       if(showPurchase&&c.q>0){
         pair(info,'Κόστος θέσης',costResult?money(costResult.invested,'usd'):'—');
         pair(info,'Κέρδος / ζημία USD',costResult?signed(costResult.usd,'usd'):'—',tone(costResult?.usd));
         pair(info,'Κέρδος / ζημία EUR',costResult?signed(costResult.eur,'eur'):'—',tone(costResult?.eur));
         pair(info,'Αποτέλεσμα % (USD)',costResult?percent(costResult.percent):'—',tone(costResult?.usd));
       }pair(info,c.direct?'Ώρα τιμής':'Στιγμιότυπο',stamp(c.at,true));
       pair(info,'Πηγή',c.source);
       info.append(button('Προσομοίωση',()=>{setMode('buy');$('to').value=c.s;simulate();section('plan')}));
       if(host.coin)info.append(button('Ανάλυση',()=>{section('asset-intelligence');host.coin(c.s)}));
       box.append(info);
     }
    }
 }
 function canvas(id){
   const a=$(id),w=a.clientWidth,h=a.clientHeight,s=Math.min(3,window.devicePixelRatio||1);
   a.width=Math.round(w*s);a.height=Math.round(h*s);const ctx=a.getContext('2d');ctx.scale(s,s);return {ctx,w,h};
 }
 function draw(){
   if(!data||page!=='home')return;
   const {ctx,w,h}=canvas('chart');if(!w)return;
   const end=Date.now(),cut=days?end-days*86400000:0;
   let hist=new Map();
   for(const a of data.history||[]){const t=Date.parse(a.at);if(t>=cut&&t<end+60000&&a[currency]!=null&&Number.isFinite(+a[currency])&&+a[currency]>=0)hist.set(t,+a[currency])}
   points=[...hist].sort((a,b)=>a[0]-b[0]);$('tip').hidden=true;$('time').replaceChildren();
   if(points.length<2){ctx.fillStyle='#b4c6de';ctx.textAlign='center';ctx.font='13px Segoe UI, sans-serif';ctx.fillText('Χρειάζονται δύο καταγραφές',w/2,h/2); }
   else {
    let lo=Infinity,hi=-Infinity;for(const a of points){lo=Math.min(lo,a[1]);hi=Math.max(hi,a[1])}
    const first=points[0][0],last=points.at(-1)[0],X=t=>6+(w-12)*(t-first)/(last-first),Y=y=>lo===hi?h/2:12+(h-24)*(hi-y)/(hi-lo);
    const color='#63ebce',g=ctx.createLinearGradient(0,0,0,h);g.addColorStop(0,'#52eac65c');g.addColorStop(1,'#52eac600');
    ctx.strokeStyle='#ffffff13';for(let i=1;i<=3;i++){ctx.beginPath();ctx.moveTo(0,i*h/4);ctx.lineTo(w,i*h/4);ctx.stroke()}
    ctx.beginPath();for(const [t,v] of points)ctx.lineTo(X(t),Y(v));ctx.strokeStyle=color;ctx.lineWidth=2;ctx.lineJoin='round';ctx.stroke();
    ctx.lineTo(w-6,h);ctx.lineTo(6,h);ctx.closePath();ctx.fillStyle=g;ctx.fill();
    const [t,v]=points[hover]||points.at(-1);ctx.fillStyle=color;ctx.beginPath();ctx.arc(X(t),Y(v),4,0,7);ctx.fill();
    if(points[hover]){ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(X(t),0);ctx.lineTo(X(t),h);ctx.stroke();$('tip').hidden=false;$('tip').textContent=stamp(t,true)+'  ·  '+money(v)}
    add($('time'),node('span','',stamp(first,true)),node('span','',stamp(last,true)));
   }
   const r=canvas('ring'),radius=r.w/2;let a=-Math.PI/2;
   for(const c of partial||!total?[{color:'#2d4056'}]:active){
     const b=a+(partial||!total?1:weight(c)/100)*Math.PI*2;
     r.ctx.beginPath();r.ctx.arc(radius,radius,radius*.85,a,Math.max(a,b-.023));r.ctx.strokeStyle=c.color;r.ctx.lineWidth=radius*.22;r.ctx.stroke();a=b;
   }
 }
 function pointer(e){
   if(points.length<2)return;const rect=$('chart').getBoundingClientRect();
   const t=points[0][0]+(e.clientX-rect.left-6)/(rect.width-12)*(points.at(-1)[0]-points[0][0]);
   hover=points.reduce((best,p,i)=>Math.abs(p[0]-t)<Math.abs(points[best][0]-t)?i:best,0);draw()
 }
 $('chart').onpointermove=pointer;$('chart').onpointerdown=pointer;$('chart').onpointerleave=()=>{hover=-1;draw()};
 window.addEventListener('resize',draw);
 function quality(){
    if(!data)return;
    const now=Date.now();
    for(const c of coins)c.recent=!!(c.p&&c.direct&&c.at>0&&now-c.at<300000&&c.at<=now+30000&&!data.offline);
    const times=active.map(c=>c.at);oldest=Math.min(...times);
    const skew=Math.max(...times)-oldest;
    stale=!active.length||active.some(c=>!c.recent)||skew>120000;
    $('age').textContent=data.demo?'ΔΕΙΓΜΑ':data.offline?'Εκτός σύνδεσης':partial?'Ελλιπείς τιμές':!active.length?'Χωρίς θέσεις':stale?'Έλεγχος τιμών':'● '+stamp(oldest);
    $('age').classList.toggle('warn',stale);
    const warning=data.demo?'Δοκιμαστικές τιμές και ποσότητες · καμία σύνδεση με λογαριασμό.':data.error||(!active.length?'Δεν υπάρχουν ενεργές θέσεις.':partial?'Λείπουν τιμές. Εμφανίζεται μόνο το γνωστό μέρος.':stale?'Ιστορικές ή ασύγχρονες ενδείξεις. Πάτησε την ένδειξη ώρας για λεπτομέρειες.':'');
    $('message').hidden=!warning;$('message').textContent=warning;
    $('stamps').replaceChildren();$('health').replaceChildren();
    for(const c of coins)pair($('stamps'),c.s+' · '+c.source,c.p?stamp(c.at,true):'Χωρίς τιμή',c.recent?'pos':'warn');
    pair($('health'),'Πρόσφατες ενεργές',active.filter(c=>c.recent).length+' / '+active.length);
    pair($('health'),'Απόκλιση χρόνου',times.length&&active.every(c=>c.direct)&&Number.isFinite(skew)?num(skew/1000,0)+' δευτ.':'—');
    pair($('health'),'Κάλυψη κόστους',active.filter(c=>c.cost>0).length+' / '+active.length);
    pair($('health'),'Πηγή',data.source);pair($('health'),'Ενημέρωση',stamp(data.at,true));
    pair($('health'),'Καταγραφές',(data.history||[]).length);
    if(data.syncSha)pair($('health'),'GitHub blob SHA',data.syncSha.slice(0,12));
    if(data.syncAt)pair($('health'),'Έλεγχος GitHub',stamp(data.syncAt,true));
    if(data.syncState)pair($('health'),'Κατάσταση GitHub',data.syncState);
 }
 function setMode(name){
   mode=name;const stress=name==='stress',buy=name==='buy';
   for(const b of $('modes').children)b.classList.toggle('on',b.dataset.mode===mode);
   for(const id of ['cash-box','rate-box','fixed-box','coinfee-box','preset'])$(id).hidden=stress;
   $('stress-box').hidden=!stress;$('from-box').hidden=mode!=='swap';
   $('unit').textContent=buy?'Προϋπολογισμός με τέλη · EUR':'Ποσοστό της θέσης (%)';
   $('cash').value=buy?'10':'25';$('preset').replaceChildren();
   for(const x of (buy?[10,20,50,100]:[10,25,50,100]))$('preset').append(button(x+(buy?' €':'%'),()=>{$('cash').value=x;simulate()}));
   fillOptions();simulate()
 }
 function fillOptions(){
    const a=$('from').value,b=$('to').value;
    $('from').replaceChildren(...active.map(c=>new Option(c.s,c.s)));
    if(active.some(c=>c.s===a))$('from').value=a;
    const dest=coins.filter(c=>mode!=='swap'||c.s!==$('from').value);
    $('to').replaceChildren(...dest.map(c=>new Option(c.s,c.s)));
    if(mode==='stress')$('to').prepend(new Option('Όλες οι θέσεις','ALL_ASSETS'));
    if(mode==='stress')$('to').value='ALL_ASSETS';
    else if(dest.some(c=>c.s===b))$('to').value=b;
 }
 for(const b of $('modes').children)b.onclick=()=>setMode(b.dataset.mode);
 $('from').onchange=()=>{fillOptions();simulate()};
 $('slider').oninput=()=>{$('shock').value=$('slider').value;simulate()};
 $('shock').oninput=()=>{$('slider').value=$('shock').value;simulate()};
 for(const id of ['cash','rate','fixed','coinfee','to'])$(id).oninput=simulate;
 $('reset').onclick=()=>{for(const id of ['rate','fixed','coinfee'])$(id).value='0';$('slider').value=$('shock').value='-20';setMode('buy')};
 function simulate(){
    let out=$('result'),projection=$('projection');out.replaceChildren();projection.replaceChildren();
    const fail=msg=>{out.replaceChildren(node('p','dwarning',msg))};
    const a=coins.find(c=>c.s===$('from').value),b=coins.find(c=>c.s===$('to').value);
    let future=coins.map(c=>({...c})),q=0,net=0,fee=0;
    if(partial)return fail('Η αποτίμηση είναι ελλιπής. Περίμενε πλήρεις τιμές.');
    if(mode==='stress'){
       const x=$('shock').valueAsNumber;
       if(!Number.isFinite(x)||x< -100||x>100000)return fail('Επίλεξε μεταβολή από −100% έως 100.000%.');
       for(const y of future)if(!b||y.s===b.s){y.usd*=1+x/100;y.eur*=1+x/100}
    }else{
       if(!b?.p||mode==='swap'&&!a?.p)return fail('Χρειάζονται έγκυρες τιμές για τα επιλεγμένα νομίσματα.');
       const cash=number('cash'),rate=number('rate'),fixed=number('fixed'),withdraw=number('coinfee');
       if(!(cash>0&&rate>=0&&rate<100&&fixed>=0&&withdraw>=0)||mode==='swap'&&cash>100)return fail('Έλεγξε ποσό και τέλη. Δεκτή η υποδιαστολή με κόμμα ή τελεία.');
       const swap=mode==='swap',sold=swap?a.q*(cash/100):0;
       const gross=swap?sold*a.usd:cash*b.usd/b.eur;
       fee=gross*rate/100+fixed+withdraw*b.usd;net=gross-fee;
       if(!(net>0&&Number.isFinite(net)))return fail('Το διαθέσιμο ποσό δεν καλύπτει τα τέλη.');
       q=net/b.usd;
       if(!Number.isFinite(q))return fail('Μη έγκυρη ποσότητα.');
       if(swap)future.find(c=>c.s===a.s).q=Math.max(0,a.q-sold);
       future.find(c=>c.s===b.s).q+=q;
       add(out,node('strong','',qty(q)+' '+b.s),node('p','dmuted','Καθαρή προσθήκη'));
       if(swap)pair(out,'Αφαίρεση '+a.s,qty(sold));
       pair(out,'Τιμή αναφοράς',price(b.usd,'usd'));pair(out,'Νέο υπόλοιπο',qty(b.q+q)+' '+b.s);
       pair(out,'Τέλη συνολικά',money(fee,'usd')+' · '+num(100*fee/gross)+'%',fee>5||fee/gross>.05?'warn':'');
       if(!swap)pair(out,'Νέα μέση τιμή USD',(b.cost>0||!b.q)?price(((b.cost||0)*b.q+gross)/(b.q+q),'usd'):'Άγνωστη αρχική');
       if(!b.recent&&!data.demo)out.append(node('p','dwarning','Ο προορισμός δεν έχει πρόσφατη τιμή.'));
    }
    const next=future.reduce((a,c)=>a+val(c),0);
    if(!Number.isFinite(next))return fail('Εκτός ορίων υπολογισμού.');
    if(mode==='stress')out.append(node('strong','',money(next)));
    pair(out,'Χωρίς κίνηση',money(total));pair(out,'Μετά',money(next));
    if(stale&&!data.demo)out.append(node('p','dwarning','Υποθετικό αποτέλεσμα με παλιές ή ασύγχρονες τιμές.'));
    for(const y of future.sort((x,y)=>val(y)-val(x))){
      const c=coins.find(x=>x.s===y.s);
      if(!y.q&&!c.q)continue;
      const after=next?val(y)*100/next:0;
      pair(projection,y.s+' · '+money(val(y)),(total?num(weight(c))+'%':'—')+' → '+(next?num(after)+'%':'—'));
      const bar=node('div','dbar'),fill=node('i');fill.style.width=after+'%';fill.style.background=y.color;add(projection,add(bar,fill))
    }
 }
 function update(value){
    if(!value)return;data=value;
    coins=data.coins.filter(c=>/^[A-Z0-9._-]{1,20}$/.test(c.s)&&Number.isFinite(c.q)&&c.q>=0).map(c=>({...c,p:c.usd>0&&c.eur>0&&Number.isFinite(c.usd)&&Number.isFinite(c.eur)}));
    for(const c of coins)if(!c.p){c.usd=0;c.eur=0;c.day=null}
    coins.sort((a,b)=>val(b)-val(a));coins.forEach((c,i)=>c.color=colors[i%colors.length]);
    active=coins.filter(c=>c.q>0);partial=active.some(c=>!c.p);total=active.reduce((a,c)=>a+val(c),0);
    $('src').textContent=data.source;$('foot').textContent=data.demo?'DEMO':data.offline?'OFFLINE':'Αθήνα · '+stamp(data.at,true);
    $('title').textContent=partial?'Γνωστή αξία':'Αξία χαρτοφυλακίου';$('total').textContent=money(total);
    const alt=currency==='usd'?'eur':'usd';$('alt').textContent=money(active.reduce((s,c)=>s+c[alt]*c.q,0),alt);
    quality();purchasePanel();
    const daily=partial?null:portfolioDayPct(active.map(c=>({amount:c.q,value_usd:c.q*c.usd,day_pct:c.day})));
    $('day').textContent=percent(daily);$('day').className=daily==null?'':daily>=0?'pos':'neg';
    $('top').textContent=!partial&&total?num(active.slice(0,3).reduce((a,c)=>a+weight(c),0),1)+'%':'—';
    $('count').textContent=active.length+' ενεργές';$('watch').textContent='Λίστα ('+(coins.length-active.length)+')';
    $('legend').replaceChildren();
    for(const c of active){
      const b=button('',()=>inspect(c)),label=node('span','',c.s),dot=node('i','','●');dot.style.color=c.color;
      label.prepend(dot);add(b,label,node('b','',weight(c)!=null?num(weight(c),1)+'%':'—'));$('legend').append(b)
    }
    const shape=coins.map(c=>c.s+!!c.q).sort().join();
    if(shape!==lastShape){lastShape=shape;fillOptions()}
    rows();draw();simulate();
 }
 $('export').onclick=()=>{
    if(!data||!confirm('Το CSV περιέχει τις ποσότητες και τις τιμές σου. Αποθήκευση στη συσκευή;'))return;
    const csv=[['Symbol','Quantity','USD','EUR','24h USD %','Cost USD','Quote or snapshot UTC','Quote time confirmed'],...coins.map(c=>[c.s,c.q,c.usd||'',c.eur||'',c.day??'',c.cost||'',c.at?new Date(c.at).toISOString():'',c.direct?'yes':'no'])];
    const url=URL.createObjectURL(new Blob(['\uFEFF'+csv.map(r=>r.map(v=>typeof v==='string'&&/^[=+@-]/.test(v)?"'"+v:v).join(';')).join('\r\n')],{type:'text/csv;charset=utf-8'}));
    const a=node('a');a.href=url;a.download='Portfolio-'+new Date().toISOString().slice(0,10)+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),2000)
 };
 setMode('buy');section('home');
 setInterval(()=>{if(data&&!document.hidden){quality();purchasePanel();rows();simulate()}},15000);
 return {update,section}
}

// Local vault unlock. Only the two derived AES keys are wrapped. No passwords in storage.
const VaultAccess=typeof window.matchMedia!=='function'?null:(()=>{
 const key='cpm.quick.v15', el=id=>document.getElementById(id);
 let port=null,pending=false,ignore=false;
 const native=location.hostname==='appassets.androidplatform.net';
 const web=()=>!native&&window.isSecureContext&&window.PublicKeyCredential&&navigator.credentials;
 const read=()=>{try{return JSON.parse(localStorage.getItem(key))}catch{return null}};
 const vault=()=>JSON.parse(localStorage.getItem(VAULT_KEY)||'null');
 function update(){
   let b=read(),saved=null;try{saved=vault()}catch{} let supported=native?!!port:!!web();
   const active=saved&&b&&b.tag===saved.salt;
   el('quick-in').hidden=!active||!supported;
   el('quick-setup').hidden=!!active||!supported;
   el('quick-remove').hidden=!b;
   el('quick-in').textContent=native?'Ξεκλείδωμα με βιομετρικά':'Ξεκλείδωμα με passkey';
   el('quick-setup').textContent=native?'Ενεργοποίηση δαχτυλικού αποτυπώματος':'Ενεργοποίηση passkey';
   el('quick-info').textContent=!supported?'Χρησιμοποίησε τον κωδικό της εφαρμογής.':active?
     'Επιβεβαίωσε στη συσκευή ή χρησιμοποίησε τον κωδικό σου.':
     'Για ενεργοποίηση, γράψε τον κωδικό ξεκλειδώματος και πάτησε το κουμπί. '+(native?'Απαιτούνται ισχυρά βιομετρικά.':'Χρειάζεται passkey με PRF. Το κινητό επιλέγει αποτύπωμα, πρόσωπο ή PIN.');
 }
 window.addEventListener('message',e=>{
   if(native&&e.data==='cpm-local-v1'&&e.ports.length===1&&!port){port=e.ports[0];update();}
 });
 function call(message){
   const channel=port;
   if(!channel)return Promise.reject(Error('device'));
   return new Promise((ok,no)=>{
     let finished=false;
     const finish=(error,value)=>{if(finished)return;finished=true;clearTimeout(timer);channel.onmessage=null;error?no(error):ok(value);};
     const retire=()=>{if(port===channel){port=null;try{channel.close()}catch{}update();}finish(Error('device timeout'));};
     const timer=setTimeout(retire,95000);
     channel.onmessage=e=>{try{finish(null,e.data==='ok'?{}:JSON.parse(e.data))}catch{finish(Error('device'))}};
     try{channel.postMessage(JSON.stringify(message))}catch{retire();}
   });
 }
 function clear(){localStorage.removeItem(key);if(port&&!pending)call({action:'clear'}).catch(()=>{});update()}
 const random=n=>crypto.getRandomValues(new Uint8Array(n));
 const b64=buf=>bytesB64(new Uint8Array(buf));
 async function prf(b,enroll){
   let secret;
   const opts=()=>({challenge:random(32),timeout:90000,extensions:{prf:{eval:{first:b64Bytes(b.salt)}}}});
   if(enroll){
     const credential=await navigator.credentials.create({publicKey:{...opts(),
       rp:{name:'Portfolio Monitor'},user:{id:random(32),name:'Portfolio Monitor',displayName:'Portfolio Monitor'},
       pubKeyCredParams:[{type:'public-key',alg:-7},{type:'public-key',alg:-257}],
       authenticatorSelection:{authenticatorAttachment:'platform',residentKey:'preferred',userVerification:'required'},
       attestation:'none'}});
     const ext=credential.getClientExtensionResults().prf;
     if(!ext?.enabled&&!ext?.results?.first)throw Error('prf');
     b.id=b64(credential.rawId);secret=ext.results?.first;
   }
   if(!secret){
     const cred=await navigator.credentials.get({publicKey:{...opts(),userVerification:'required',
       allowCredentials:[{type:'public-key',id:b64Bytes(b.id)}]}});
     secret=cred.getClientExtensionResults().prf?.results?.first;
   }
   if(!secret||secret.byteLength!==32)throw Error('prf');
   return crypto.subtle.importKey('raw',secret,'AES-GCM',false,[enroll?'encrypt':'decrypt']);
 }
 async function material(pass,record){
   const enc=new TextEncoder(),salt=b64Bytes(record.salt),suffix=enc.encode('CPM-offline-snapshot-v1');
   const base=await crypto.subtle.importKey('raw',enc.encode(pass),'PBKDF2',false,['deriveBits']);
   const derive=s=>crypto.subtle.deriveBits({name:'PBKDF2',salt:s,iterations:210000,hash:'SHA-256'},base,256);
   const pair=new Uint8Array(64);
   pair.set(new Uint8Array(await derive(salt)));pair.set(new Uint8Array(await derive(new Uint8Array([...salt,...suffix]))),32);
   return pair;
 }
 async function unlock(enroll){
   if(pending||state.busy)return;
   pending=true;clearError();
   const ids=['quick-in','quick-setup','quick-remove','unlock','use-new-token'];
   ids.forEach(id=>el(id).disabled=true);
   let data;
   try{
     clearError();const v=vault(),b=enroll?{tag:v.salt,salt:b64(random(32)),iv:b64(random(12))}:read();
     if(!b||b.tag!==v.salt)throw Error('vault');
     const aad=new TextEncoder().encode(v.salt);
     if(enroll){
       const pass=el('unlock-pass').value;el('unlock-pass').value='';
       await unlockEncryptedToken(pass);
       data=await material(pass,v);
       if(native)Object.assign(b,await call({action:'wrap',data:b64(data)}));
       else b.data=b64(await crypto.subtle.encrypt({name:'AES-GCM',iv:b64Bytes(b.iv),additionalData:aad},await prf(b,true),data));
       if(vault()?.salt!==v.salt)throw Error('vault');
       localStorage.setItem(key,JSON.stringify(b));update();
       el('quick-info').textContent='Έτοιμο. Πάτησε ξεκλείδωμα για είσοδο.';return;
     }
     if(native)data=b64Bytes((await call({action:'unwrap',iv:b.iv,data:b.data})).data);
     else data=new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:b64Bytes(b.iv),additionalData:aad},await prf(b,false),b64Bytes(b.data)));
     if(data.length!==64||vault()?.salt!==v.salt)throw Error('vault');
     const tokenKey=await crypto.subtle.importKey('raw',data.slice(0,32),'AES-GCM',false,['decrypt']);
     const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:b64Bytes(v.iv)},tokenKey,b64Bytes(v.data));
     const offline=await crypto.subtle.importKey('raw',data.slice(32),'AES-GCM',false,['encrypt','decrypt']);
     el('unlock-pass').value='';
     await beginSession(new TextDecoder().decode(plain),'','',{tag:v.salt,key:offline});
   }catch(e){
     showError(e.message==='prf'?'Η συσκευή δεν υποστηρίζει PRF. Χρησιμοποίησε τον κωδικό σου.':
       e.message?.includes('Λανθασμένος')?e.message:'Η επιβεβαίωση δεν ολοκληρώθηκε. Μπορείς να μπεις με τον κωδικό σου.');
   }finally{if(data)data.fill(0);pending=false;ids.forEach(id=>el(id).disabled=false)}
 }
 el('quick-in').onclick=()=>unlock(false);
 el('quick-setup').onclick=()=>unlock(true);
 el('quick-remove').onclick=()=>{if(confirm('Αφαίρεση γρήγορης εισόδου από αυτή την εφαρμογή; Ο κωδικός παραμένει ενεργός.'))clear()};
 function lock(){
   if(!state.token)return;
   state.targetLatches.clear();state.targets=[];smaClear();state.token='';
   sessionStorage.removeItem(SESSION_KEY);
   document.body.classList.add('vault-locked');location.reload();
 }
 el('lock').onclick=lock;
 let hiddenAt=0;
 document.addEventListener('visibilitychange',()=>{
   if(!state.token)return;
   if(document.hidden){hiddenAt=Date.now();document.body.classList.add('vault-curtain')}
   else if(hiddenAt&&Date.now()-hiddenAt>=60000)lock();
   else document.body.classList.remove('vault-curtain');
 },true);
 window.addEventListener('pageshow',e=>{if(e.persisted&&state.token)lock()});
 update();
 return {clear,update,lock}
})();

function attachMobile(){
 const id=x=>document.getElementById(x);
 const tools={'holdings':'Ποσότητες & επεξεργασία','asset-intelligence':'Ανάλυση θέσης',performance:'Ιστορικό αξίας','strategy-pro':'Εργαστήριο στρατηγικής',classic:'Κλασική προβολή & κόστος','market-pro':'Διαγράμματα αγοράς & κοινοί στόχοι','offline-advisor':'AI Advisor'};
 const app=startDesk({tools,lock:VaultAccess.lock,refresh:async()=>{await refresh();await refreshMarketPrices();feed()},
   show(name){
     const old=id('legacy');
     old.hidden=!tools[name];old.dataset.view=name;
     for(const el of old.children)el.classList.toggle('d-visible',el.id===name||name==='classic');
     if(name==='performance'||name==='classic')requestAnimationFrame(drawChart);
     if(name==='market-pro')requestAnimationFrame(()=>{mobilePro.drawKey='';mobileRender()});
   },
   coin(s){dom['analysis-select'].value=s;renderInsights()}
 });
 function feed(){
    const snap=state.snapshot;if(!snap||dom.dashboard.hidden)return;
    const at=Date.parse(snap.updated_at);
    const offline=state.offline||!navigator.onLine;
    app.update({at:state.holdingsCheckedAt||at,offline,costError:state.costBasisError,syncSha:state.portfolioSha,syncAt:state.holdingsCheckedAt,syncState:offline?'Offline':state.holdingsSyncError?'Αναμονή':Date.now()-state.holdingsCheckedAt<=120000?'Επιβεβαιωμένο':'Εκκρεμεί έλεγχος',source:offline?'Offline':'GitHub · '+(snap.market_provider||'CoinGecko'),history:snap.history||[],
      error:state.holdingsSyncError?'Δεν ανανεώθηκαν οι ποσότητες από το GitHub. Εμφανίζεται η τελευταία καταγραφή.':state.marketError?'Προσωρινά χωρίς νέα λήψη τιμών. Δες την ώρα ανά νόμισμα.':'',
      coins:snap.coins.map(c=>({s:c.symbol,q:+c.amount,usd:c.price_usd,eur:c.price_eur,day:c.day_pct,
       cost:state.costBasis?.cost_usd?.[c.symbol],direct:!!c.live_quote&&Number.isFinite(c.quote_at),
       at:c.live_quote?c.quote_at*1000:at,source:c.live_quote?(c.quote_source||'CoinGecko'):'GitHub'}))});
    id('d-vault').textContent=localStorage.getItem(VAULT_KEY)?
      'Η σύνδεση είναι αποθηκευμένη κρυπτογραφημένα. Για ρύθμιση γρήγορης εισόδου πάτησε το λουκέτο. Αυτόματο κλείδωμα μετά από ένα λεπτό στο παρασκήνιο.':
      'Η σύνδεση είναι προσωρινή. Με κλείδωμα θα χρειαστείς ξανά token. Για γρήγορη είσοδο σύνδεσε τη συσκευή με κρυπτογραφημένη αποθήκευση.';
 }
 id('d-forget').onclick=()=>{if(confirm('Να αφαιρεθεί η αποθηκευμένη σύνδεση και το offline αντίγραφο από τη συσκευή;')){logout();location.reload()}};
 if(location.hostname==='appassets.androidplatform.net')id('d-export').hidden=true;
 id('legacy').addEventListener('click',e=>{const a=e.target.closest('a[href^="#"]');if(a&&tools[a.hash.slice(1)]){e.preventDefault();app.section(a.hash.slice(1))}});
 document.addEventListener('keydown',e=>{if(e.key==='Escape'&&state.token)app.section('home')});
 window.addEventListener('offline',feed);window.addEventListener('online',feed);
 window.cpmAnalysis=()=>app.section('asset-intelligence');window.cpmHome=()=>app.section('home');
 window.cpmFeed=feed;feed();
}
if(typeof window!=='undefined'&&typeof window.matchMedia==='function'&&document.getElementById('desk')){
 attachMobile();
}

function renderInvestmentResearch(snapshot, holdings){
 const host=document.getElementById('investment-research-sync');if(!host)return;
 host.replaceChildren();const add=(tag,t)=>{const e=document.createElement(tag);e.textContent=t;host.append(e);};
 const age=Date.now()-Date.parse(snapshot?.collected_at);if(!Number.isFinite(age)||age< -120000||age>900000||!Array.isArray(snapshot?.rows)){add('p','Επενδυτική έρευνα: παλιά ή μη διαθέσιμη. Αναμονή.');return;}
 add('p','Συγχρονισμένη έρευνα Desktop · '+new Date(snapshot.collected_at).toLocaleString('el-GR'));
 for(const r of snapshot.rows){const h=holdings.find(x=>x.symbol===r.symbol);if(!Number.isFinite(r.quantity)||Math.abs((h?.amount??0)-r.quantity)>1e-10|| (h&&r.coingecko_id&&h.id!==canonicalId(r.symbol,r.coingecko_id))){add('p',r.symbol+' · αλλαγή ποσότητας — απαιτείται νέα έρευνα');continue;}
 const t=r.tokenomics||{};const priceAge=Date.now()-Date.parse(r.price_timestamp);const secondaryAge=Date.now()-Date.parse(r.coinpaprika_timestamp);const valid=r.crosschecked===true&&secondaryAge>=-30000&&secondaryAge<=300000&&Number.isFinite(r.price_usd)&&r.price_usd>0&&priceAge>=-30000&&priceAge<=300000;
 add('p',String(r.symbol)+' · '+(valid?'$'+r.price_usd+' · έρευνα, όχι εντολή αγοράς':'Αναμονή · μη επιβεβαιωμένη τιμή')+' · '+(Number.isFinite(r.weight_pct)?r.weight_pct.toFixed(2)+'%':'άγνωστο βάρος'));
 const unlocks=t.unlocks||{};for(const k of ['7d','30d','90d']){const u=unlocks[k];if(u&&Number.isFinite(u.pct_circulating)&&u.pct_circulating>0)add('small',k+' · καταγεγραμμένα unlocks '+u.pct_circulating.toFixed(2)+'% (όχι εγγύηση πληρότητας)');} const news=r.fundamentals?.news?.items;if(Array.isArray(news))for(const item of news.slice(0,2))add('small',String(item.title||'')+' · '+String(item.published_at||'')+' ');
 }
}

// Expire displayed research even if refresh fails or the tab stays open.
if(typeof window!=='undefined')setInterval(()=>{if(state.token&&state.investmentResearch){const {snapshot,holdings}=state.investmentResearch;renderInvestmentResearch(snapshot,holdings);}},30000);
