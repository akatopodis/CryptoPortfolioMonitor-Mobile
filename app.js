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
const MARKET_INTERVAL_MS=30000; // Browser may throttle or suspend timers in background.
const MARKET_MAX_AGE_SECONDS=1200;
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
const state = {token:'', snapshot:null, cloudSnapshot:null, marketAt:0, marketCount:0, marketError:'', marketBusy:false, lastMarketAttempt:0, marketRetryAt:0, costBasis:null, portfolioRevision:null, portfolioFetchBusy:false, holdingsCheckedAt:0, holdingsSyncError:"", currency:'USD', busy:false, chartPoints:[], chartBounds:null, selectedPoint:-1,chartDays:7,chartZoom:1};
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
function asPositiveNumber(v){return typeof v==='number'&&Number.isFinite(v)&&v>0?v:null;}
function validateCostBasis(data){
  if(!data||data.schema!==1||typeof data.cost_usd!=='object'||data.cost_usd===null||Array.isArray(data.cost_usd))throw Error('Μη έγκυρα δεδομένα κόστους στο ιδιωτικό GitHub.');
  const safe={};
  for(const [sym,raw] of Object.entries(data.cost_usd)){
    if(!/^[A-Z0-9]{2,16}$/.test(sym))continue;
    const x=asPositiveNumber(raw);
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
  const avg=state.costBasis?.cost_usd?.[coin.symbol];
  if(asPositiveNumber(avg)===null||!(Number(coin.amount)>0)||!(Number(coin.price_usd)>0)||!(Number(coin.price_eur)>0))return null;
  const qty=Number(coin.amount),usd=qty*(Number(coin.price_usd)-avg);
  return {usd,eur:usd*(Number(coin.price_eur)/Number(coin.price_usd)),
    invested:qty*avg,qty,avg};
}
function portfolioCostResult(){
  const coins=state.snapshot?.coins||[];let usd=0,eur=0,invested=0,covered=0,missing=[];
  for(const c of coins){
    if(!(Number(c.amount)>0))continue;
    const entry=coinCostResult(c);
    if(entry){usd+=entry.usd;eur+=entry.eur;invested+=entry.invested;covered++;}
    else missing.push(c.symbol);
  }
  return {usd,eur,invested,covered,missing,complete:covered>0&&!missing.length,
    percent:invested>0?usd/invested*100:null};
}

function direction(v){return v==null||!Number.isFinite(+v)?'flat':+v>0?'up':+v<0?'down':'flat';}
function text(id,value){dom[id].textContent=value;}
function div(cls,value){const e=document.createElement('div');if(cls)e.className=cls;if(value!==undefined)e.textContent=value;return e;}
function showError(message){dom['login-error'].textContent=message;dom['login-error'].hidden=false;}
function clearError(){dom['login-error'].hidden=true;dom['login-error'].textContent='';}
function setStatus(kind,message){dom.status.className='top-status '+kind;dom.status.replaceChildren();let dot=document.createElement('i');dom.status.append(dot,document.createTextNode(message));}
async function getPrivateJson(token,url){
  const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),18000);
  try{
    const response=await fetch(url,{headers:{'Accept':'application/vnd.github+json','Authorization':'Bearer '+token,'X-GitHub-Api-Version':'2022-11-28'},cache:'no-store',signal:controller.signal});
    if(response.status===401||response.status===403)throw Error('Το GitHub token δεν είναι έγκυρο ή δεν έχει Contents: Read-only.');
    if(response.status===404){const e=new Error('Το cloud snapshot δεν έχει δημιουργηθεί ακόμη. Περίμενε τον επόμενο έλεγχο GitHub Actions.');e.code='not_found';throw e;}
    if(response.status===429)throw Error('Προσωρινό όριο GitHub API. Δοκίμασε σε λίγο.');
    if(!response.ok)throw Error('GitHub HTTP '+response.status);
    const result=await response.json();
    if(typeof result.content!=='string'||result.encoding!=='base64')throw Error('Μη αναμενόμενη απάντηση GitHub.');
    const raw=atob(result.content.replace(/\s/g,''));const bytes=Uint8Array.from(raw,c=>c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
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
function overlayPrivateHoldings(snapshot,privatePortfolio){
  const old=new Map(snapshot.coins.map(c=>[c.symbol,c]));
  const coins=privatePortfolio.coins.map(position=>{
    const reference=old.get(position.symbol);
    const matched=reference&&reference.id===position.id;
    const usd=matched&&Number.isFinite(+reference.price_usd)&&+reference.price_usd>0?+reference.price_usd:null;
    const eur=matched&&Number.isFinite(+reference.price_eur)&&+reference.price_eur>0?+reference.price_eur:null;
    return {...(matched?reference:{}), ...position,
      price_usd:usd,price_eur:eur,
      value_usd:usd===null?null:position.amount*usd,
      value_eur:eur===null?null:position.amount*eur,
      quotes_available:usd!==null&&eur!==null};
  });
  const knownUsd=coins.reduce((t,c)=>t+(c.value_usd===null?0:c.value_usd),0);
  const knownEur=coins.reduce((t,c)=>t+(c.value_eur===null?0:c.value_eur),0);
  coins.forEach(c=>{c.weight_pct=knownUsd>0&&c.value_usd!==null?100*c.value_usd/knownUsd:0});
  const missing=coins.filter(c=>c.value_usd===null||c.value_eur===null).map(c=>c.symbol);
  const previousUsd=Number(snapshot.total.usd),previousEur=Number(snapshot.total.eur);
  const previousDeltaUsd=Number(snapshot.total.change_from_baseline_usd);
  const previousDeltaEur=Number(snapshot.total.change_from_baseline_eur_est);
  const baselineUsd=Number.isFinite(previousUsd)&&Number.isFinite(previousDeltaUsd)?previousUsd-previousDeltaUsd:null;
  const baselineEur=Number.isFinite(previousEur)&&Number.isFinite(previousDeltaEur)?previousEur-previousDeltaEur:null;
  const total={...snapshot.total,usd:missing.length?null:knownUsd,eur:missing.length?null:knownEur,
    change_from_baseline_usd:!missing.length&&baselineUsd!==null?knownUsd-baselineUsd:null,
    change_from_baseline_eur_est:!missing.length&&baselineEur!==null?knownEur-baselineEur:null,
    change_from_baseline_pct:!missing.length&&baselineUsd>0?(knownUsd-baselineUsd)/baselineUsd*100:null};
  // Do not present incomplete totals as complete, and do not fabricate historical data.
  return {...snapshot,coins,total,reference_baseline_usd:baselineUsd,reference_baseline_eur:baselineEur,
    position_sync_at:new Date().toISOString(),position_sync_missing:missing};
}
// Live market quotes are read-only and independent of the Windows PC.
// Only CoinGecko asset IDs are sent; never quantities, wallet data, GitHub tokens or costs.
// Historical chart points always remain genuine GitHub snapshot observations.
function buildMarketView(base,quotes,nowSeconds){
  if(!base||!Array.isArray(base.coins)||!quotes||typeof quotes!=='object')throw Error('Invalid market data');
  let accepted=0;
  const coins=base.coins.map(c=>{
    const id=String(c.id||'');
    if(!/^[a-z0-9-]{2,80}$/.test(id))return {...c};
    const q=quotes[id];
    if(!q||typeof q!=='object')return {...c};
    const usd=q.usd,eur=q.eur,at=q.last_updated_at;
    if(typeof usd!=='number'||typeof eur!=='number'||!Number.isFinite(usd)||!Number.isFinite(eur)||usd<=0||eur<=0||!Number.isFinite(at)||at>nowSeconds+300||nowSeconds-at>MARKET_MAX_AGE_SECONDS)return {...c};
    const amount=Number(c.amount);
    if(!Number.isFinite(amount)||amount<0)return {...c};
    accepted++;
    const day=Number(q.usd_24h_change);
    return {...c,price_usd:usd,price_eur:eur,value_usd:amount*usd,value_eur:amount*eur,
      day_pct:Number.isFinite(day)?day:c.day_pct,live_quote:true};
  });
  if(!accepted)throw Error('No current market quotes available');
  const missing=coins.filter(c=>!Number.isFinite(c.value_usd)||!Number.isFinite(c.value_eur)).map(c=>c.symbol);
  const usd=coins.reduce((t,c)=>t+(Number.isFinite(c.value_usd)?c.value_usd:0),0);
  const eur=coins.reduce((t,c)=>t+(Number.isFinite(c.value_eur)?c.value_eur:0),0);
  const weighted=coins.reduce((t,c)=>t+(Number.isFinite(Number(c.day_pct))?Number(c.value_usd||0)*Number(c.day_pct):0),0);
  const validWeight=coins.reduce((t,c)=>t+(Number.isFinite(Number(c.day_pct))?Number(c.value_usd||0):0),0);
  const baselineUsd=Number.isFinite(base.reference_baseline_usd)?base.reference_baseline_usd:
    (Number(base.total.usd)-Number(base.total.change_from_baseline_usd||0));
  const baselineEur=Number.isFinite(base.reference_baseline_eur)?base.reference_baseline_eur:
    (Number(base.total.eur)-Number(base.total.change_from_baseline_eur_est||0));
  const total={...base.total,usd:missing.length?null:usd,eur:missing.length?null:eur,change_from_baseline_usd:missing.length?null:usd-baselineUsd,
    change_from_baseline_eur_est:missing.length?null:eur-baselineEur,
    change_from_baseline_pct:!missing.length&&baselineUsd>0?100*(usd-baselineUsd)/baselineUsd:null,
    day_pct_est:validWeight>0?weighted/validWeight:null};
  coins.forEach(c=>{c.weight_pct=usd>0?100*Number(c.value_usd||0)/usd:0;});
  return {...base,coins,total,position_sync_missing:missing,market_overlay:true,market_count:accepted};
}
function marketStatus(){
  if(!dom['market-source'])return;
  const live=state.marketAt&&Date.now()-state.marketAt<180000;
  dom['market-source'].textContent=live?'LIVE MARKET · CoinGecko':'CLOUD SNAPSHOT · GitHub';
  dom['market-source'].classList.toggle('live',!!live);
  dom['market-message'].textContent=live
    ?'Τιμές αγοράς από CoinGecko · '+state.marketCount+' / '+state.snapshot.coins.length+' assets · '+new Date(state.marketAt).toLocaleTimeString('el-GR',{hour:'2-digit',minute:'2-digit'})+' · Ιστορικό μόνο από Cloud'
    :(state.marketError?'Live feed μη διαθέσιμο · Χρήση τελευταίου Cloud snapshot · '+state.marketError:'Αναμονή ζωντανών τιμών · Ιστορικό μόνο από Cloud');
}
async function refreshMarketPrices(){
  if(state.marketBusy||!state.token||!state.cloudSnapshot||document.hidden||Date.now()<state.marketRetryAt)return;
  const ids=[...new Set(state.cloudSnapshot.coins.map(c=>String(c.id||'')).filter(id=>/^[a-z0-9-]{2,80}$/.test(id)))];
  if(!ids.length){state.marketError='Δεν υπάρχουν έγκυρα CoinGecko IDs';marketStatus();return;}
  const sessionToken=state.token;const marketBase=state.cloudSnapshot;
  state.marketBusy=true;state.lastMarketAttempt=Date.now();
  const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),12000);
  try{
    const url=MARKET_API+'?ids='+encodeURIComponent(ids.join(','))+'&vs_currencies=usd%2Ceur&include_24hr_change=true&include_last_updated_at=true';
    const r=await fetch(url,{method:'GET',headers:{Accept:'application/json'},cache:'no-store',signal:controller.signal,credentials:'omit'});
    if(!r.ok)throw Error(r.status===429?'CoinGecko rate limit':'Market HTTP '+r.status);
    const q=await r.json();
    const view=buildMarketView(marketBase,q,Math.floor(Date.now()/1000));
    if(!state.token||state.token!==sessionToken||state.cloudSnapshot!==marketBase)return;
    state.snapshot=view;state.marketAt=Date.now();state.marketCount=view.market_count;state.marketError='';state.marketRetryAt=0;
    render();
  }catch(e){
    if(!state.token||state.token!==sessionToken||state.cloudSnapshot!==marketBase)return;
    state.marketError=e.name==='AbortError'?'Timeout αγοράς':String(e.message||'API error').slice(0,100);
    state.marketRetryAt=Date.now()+(state.marketError.includes('rate limit')?300000:60000);
    // When the direct provider fails, never silently mark old prices as live.
    if(!state.marketAt||Date.now()-state.marketAt>180000){state.snapshot=state.cloudSnapshot;state.marketAt=0;render();}
    marketStatus();
  }finally{clearTimeout(timeout);state.marketBusy=false;}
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
async function beginSession(token,rememberPassword=''){
  if(state.busy)return;
  state.busy=true;dom.connect.disabled=true;dom.unlock.disabled=true;clearError();setStatus('warn','Σύνδεση…');
  try{
    let snapshot;
    try{snapshot=validateSnapshot(await getPrivateJson(token,SNAPSHOT_URL));}
    catch(e){
      if(e.code==='not_found'){
        await getPrivateJson(token,VERIFY_URL); // distinguish missing snapshot from bad token
      }
      throw e;
    }
    const portfolio=validatePrivatePortfolio(await getPrivateJson(token,VERIFY_URL));
    let costBasis=portfolio.basis, costBasisError='';
    if(!costBasis){try{costBasis=await getOptionalCostBasis(token);}catch(err){costBasisError=err.message||'Αδυναμία ανάγνωσης στοιχείων αγοράς';}}
    snapshot=overlayPrivateHoldings(snapshot,portfolio);
    if(rememberPassword){await storeEncryptedToken(token,rememberPassword);}
    state.token=token;
    sessionStorage.setItem(SESSION_KEY,token);
    state.cloudSnapshot=snapshot;state.snapshot=snapshot;state.marketAt=0;state.marketError='';
    state.portfolioRevision=portfolio.revision;state.holdingsCheckedAt=Date.now();state.holdingsSyncError='';
    state.costBasis=costBasis;
    state.costBasisError=costBasisError;
    dom['login-screen'].hidden=true;dom.dashboard.hidden=false;dom['mobile-dock'].hidden=false;
    render();void refreshMarketPrices();
  }catch(e){setStatus('fail','Αποσυνδεδεμένο');showError(e.message||'Αποτυχία σύνδεσης.');}
  finally{state.busy=false;dom.connect.disabled=false;dom.unlock.disabled=false;}
}
function render(){
  const s=state.snapshot;if(!s)return;
  const isUSD=state.currency==='USD';
  dom['usd-btn'].classList.toggle('active',isUSD);dom['eur-btn'].classList.toggle('active',!isUSD);
  const ageMinutes=(Date.now()-Date.parse(s.updated_at))/60000;
  const live=state.marketAt&&Date.now()-state.marketAt<180000;
  setStatus(live?'online':ageMinutes>45?'warn':'online',live?'Live market':ageMinutes>45?'Παλιές τιμές':'Cloud online');
  text('last-updated','Τελευταία cloud καταγραφή: '+new Date(s.updated_at).toLocaleString('el-GR',{dateStyle:'medium',timeStyle:'short'})+(ageMinutes>45?' · ΠΑΛΙΕΣ ΤΙΜΕΣ':''));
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
  text('result-coverage',report.covered+'/'+(report.covered+report.missing.length)+' θέσεις'+(report.complete?' · ΣΥΝΟΛΟ':' · ΜΕΡΙΚΟ'));
  text('cost-sync-notice',report.complete?'Υπολογισμός με μέση τιμή αγοράς ανά coin. EUR: μετατροπή με τρέχουσα ισοτιμία.':
    (report.covered?'Λείπουν τιμές αγοράς: '+report.missing.join(', ')+'. Εμφανίζεται μόνο το γνωστό μέρος.':
      'Δεν έχουν συγχρονιστεί τιμές αγοράς από τα Windows. Η μεταβολή από βάση αναφοράς δεν είναι οικονομικό αποτέλεσμα.')+
    (state.costBasisError?' · GitHub: '+state.costBasisError:''));
  text('daily-change',percent(s.total.day_pct_est));dom['daily-change'].className=direction(s.total.day_pct_est);
  text('coin-count',String(s.coins.length));text('small-count',String(s.coins.length));text('source','CoinGecko · GitHub Actions');
  text('footer-update','Cloud: '+new Date(s.updated_at).toLocaleString('el-GR'));
  text('chart-currency',state.currency);
  renderCoins();renderInsights();renderMarketBrief();drawChart();marketStatus();advisorRenderContext();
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
  const age=(Date.now()-updated)/60000,stale=!Number.isFinite(age)||age>3&&!!state.marketAt||!state.marketAt&&age>45;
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
    (coin?'Δεν υπάρχει τιμή αγοράς για το '+coin.symbol:'Δεν υπάρχουν διαθέσιμα στοιχεία κόστους.'));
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
    const showCoin=()=>{populatePosition(c.symbol);dom['analysis-select'].value=c.symbol;renderInsights();document.getElementById('asset-intelligence').scrollIntoView({behavior:'smooth',block:'start'});};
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
        cost?signedMoney(cost.usd,'USD')+'  /  '+signedMoney(cost.eur,'EUR'):'— · Χωρίς τιμή αγοράς'));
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
async function refresh(){
  if(state.busy||!state.token)return;state.busy=true;dom.refresh.disabled=true;
  try{
    const snapshot=validateSnapshot(await getPrivateJson(state.token,SNAPSHOT_URL));
    const portfolio=validatePrivatePortfolio(await getPrivateJson(state.token,VERIFY_URL));
    const latest=overlayPrivateHoldings(snapshot,portfolio);
    let basis=portfolio.basis,error='';
    if(!basis){try{basis=await getOptionalCostBasis(state.token);}catch(e){error=e.message||'Σφάλμα λήψης τιμών αγοράς';}}
    state.cloudSnapshot=latest;state.snapshot=latest;state.marketAt=0;state.portfolioRevision=portfolio.revision;
    state.holdingsCheckedAt=Date.now();state.holdingsSyncError='';
    state.costBasis=basis;state.costBasisError=error;render();
    void refreshMarketPrices();
  }
  catch(e){setStatus('fail','Σφάλμα Cloud');text('last-updated','Δεν ήταν δυνατή η νέα λήψη: '+e.message+' · Προβάλλονται οι τελευταίες τιμές');}
  finally{state.busy=false;dom.refresh.disabled=false;}
}
async function refreshPrivatePositions(){
  if(state.busy||state.portfolioFetchBusy||!state.token||document.hidden)return;
  state.portfolioFetchBusy=true;
  const token=state.token;
  try{
    const portfolio=validatePrivatePortfolio(await getPrivateJson(token,VERIFY_URL));
    if(token!==state.token||!state.cloudSnapshot)return;
    state.holdingsCheckedAt=Date.now();state.holdingsSyncError='';
    if(portfolio.revision===state.portfolioRevision){
      if(dom['holdings-sync-status'])dom['holdings-sync-status'].textContent='ΘΕΣΕΙΣ + ΚΟΣΤΟΣ: Private GitHub · έλεγχος '+new Date(state.holdingsCheckedAt).toLocaleTimeString('el-GR',{hour:'2-digit',minute:'2-digit'});
      return;
    }
    const synced=overlayPrivateHoldings(state.cloudSnapshot,portfolio);
    state.cloudSnapshot=synced;state.snapshot=synced;state.marketAt=0;
    state.portfolioRevision=portfolio.revision;
    if(portfolio.basis)state.costBasis=portfolio.basis;
    render();void refreshMarketPrices();
  }catch(e){if(token===state.token){state.holdingsSyncError=String(e.message||'network error').slice(0,85);setStatus('warn','Holdings sync pending');if(dom['holdings-sync-status'])dom['holdings-sync-status'].textContent='ΘΕΣΕΙΣ: αναμονή · '+state.holdingsSyncError;}}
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
 const response=await fetch(url,{signal:AbortSignal.timeout(15000),cache:'no-store'});if(!response.ok)throw Error('CoinGecko HTTP '+response.status);const data=await response.json();const dict=Object.fromEntries(data.map(x=>[x.id,x]));const pct=x=>typeof x==='number'&&Number.isFinite(x)?x.toFixed(2)+'%':'—';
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
 }else if(!key){answer='Για ελεύθερη συνομιλία χρειάζεται δωρεάν Groq API key. Οι θέσεις σου είναι διαθέσιμες τοπικά.';}
 else{
  advisorVoiceStatus.textContent=share?'AI · με πρόσβαση στις θέσεις':'AI · χωρίς πρόσβαση στις θέσεις';
  let market='';try{market=await marketResearch(raw,share);}catch(e){market='Δεν ήταν διαθέσιμες οι τιμές αγοράς.';}
  const context=share?JSON.stringify(holdings):'Δεν έχει δοθεί άδεια πρόσβασης στις θέσεις.';
  const messages=[{role:'system',content:'Είσαι ο αναλυτής του χαρτοφυλακίου. Κατανόησε Greeklish, λάθη και ελληνικά. Απάντησε φυσικά ελληνικά, 40–90 λέξεις, συμπέρασμα πρώτο. Χρησιμοποίησε τις τρέχουσες θέσεις της εφαρμογής αντί παλιών μηνυμάτων. Μην επαναλαμβάνεις τον πίνακα. Για swap σύγκρινε προοπτική, κίνδυνο, κόστος και διακράτηση. Πτώση δεν σημαίνει αυτόματα ευκαιρία. Μην επινοείς νέα ή τιμές. Δεν υπάρχει ζωντανή έρευνα ειδήσεων. Δεν εκτελείς συναλλαγές. Δεν είσαι χρηματοοικονομικός σύμβουλος.'},...advisorHistory.slice(-16),{role:'user',content:'Τρέχουσες καταχωρισμένες θέσεις (τιμές τελευταίου στιγμιότυπου): '+context+'\nΔεδομένα αγοράς: '+market+'\nΕρώτηση: '+raw}];
  try{const res=await fetch('https://api.groq.com/openai/v1/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({model:'openai/gpt-oss-120b',messages,max_completion_tokens:2200,reasoning_effort:'medium',include_reasoning:false}),signal:AbortSignal.timeout(55000)});if(!res.ok)throw Error('HTTP '+res.status);const result=await res.json();const content=result.choices?.[0]?.message?.content;if(typeof content!=='string'||!content.trim())throw Error('Κενή απάντηση');answer=content.trim();}catch(e){answer='Το online AI δεν απάντησε ('+e.message+'). Έλεγξε το κλειδί και τα δωρεάν όρια.';}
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



function logout(){document.getElementById('groq-key').value='';advisorClearConversation(false);historyKey=null;historySalt=null;document.getElementById('history-password').value='';document.getElementById('advisor-share').checked=false;draftRevision=null;state.portfolioRevision=null;for(const id of ['edit-symbol','edit-id','edit-amount','edit-cost'])document.getElementById(id).value='';sessionStorage.removeItem(SESSION_KEY);localStorage.removeItem(VAULT_KEY);state.token='';state.snapshot=null;state.cloudSnapshot=null;state.marketAt=0;state.marketRetryAt=0;state.marketError='';state.costBasis=null;dom.dashboard.hidden=true;dom['mobile-dock'].hidden=true;dom['login-screen'].hidden=false;dom.token.value='';dom['unlock-pass'].value='';dom['remember-pass'].value='';dom.remember.checked=false;dom['remember-pass-wrap'].hidden=true;dom['setup-section'].hidden=false;dom['unlock-section'].hidden=true;clearError();setStatus('','Αποσυνδεδεμένο');}
dom.connect.addEventListener('click',()=>{const token=dom.token.value.trim();if(!token){showError('Συμπλήρωσε το GitHub token.');return;}const password=dom.remember.checked?dom['remember-pass'].value:'';if(dom.remember.checked&&password.length<8){showError('Ο κωδικός αποθήκευσης πρέπει να έχει τουλάχιστον 8 χαρακτήρες.');return;}beginSession(token,password);});
dom.token.addEventListener('keydown',e=>{if(e.key==='Enter')dom.connect.click()});
dom.remember.addEventListener('change',()=>dom['remember-pass-wrap'].hidden=!dom.remember.checked);
dom.unlock.addEventListener('click',async()=>{try{clearError();const token=await unlockEncryptedToken(dom['unlock-pass'].value);beginSession(token);}catch(e){showError(e.message);}});
dom['unlock-pass'].addEventListener('keydown',e=>{if(e.key==='Enter')dom.unlock.click()});
dom['use-new-token'].addEventListener('click',()=>{localStorage.removeItem(VAULT_KEY);dom['unlock-section'].hidden=true;dom['setup-section'].hidden=false;clearError();});
dom.refresh.addEventListener('click',async()=>{await refresh();if(state.token)await refreshMarketPrices();});dom.lock.addEventListener('click',logout);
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
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&state.token){void refresh();}});
// Cloud snapshots can be slower than market quotes; they are fetched separately.
setInterval(()=>{if(state.token&&!document.hidden)void refreshMarketPrices()},MARKET_INTERVAL_MS);
setInterval(()=>{if(state.token&&!document.hidden)void refresh()},300000);
setInterval(()=>{if(state.token&&!document.hidden)void refreshPrivatePositions()},HOLDINGS_INTERVAL_MS);
if('serviceWorker' in navigator)window.addEventListener('load',()=>navigator.serviceWorker.register('./sw.js').catch(()=>{}));
const session=sessionStorage.getItem(SESSION_KEY);const saved=localStorage.getItem(VAULT_KEY);
if(session){beginSession(session);}else if(saved){dom['setup-section'].hidden=true;dom['unlock-section'].hidden=false;}

const positionStatus=document.getElementById('edit-status');
let draftRevision=null;
function populatePosition(symbol){const c=(state.snapshot?.coins||[]).find(x=>x.symbol===symbol);draftRevision=state.portfolioRevision;if(!c)return;document.getElementById('edit-symbol').value=c.symbol;document.getElementById('edit-id').value=c.id;document.getElementById('edit-amount').value=c.amount;document.getElementById('edit-cost').value=state.costBasis?.cost_usd?.[symbol]??'';}
document.getElementById('edit-symbol').addEventListener('change',()=>{const sym=document.getElementById('edit-symbol').value.trim().toUpperCase();if((state.snapshot?.coins||[]).some(x=>x.symbol===sym)){const old=draftRevision;populatePosition(sym);if(old&&old!==state.portfolioRevision)draftRevision=old;}else{for(const id of ['edit-id','edit-amount','edit-cost'])document.getElementById(id).value='';}});
for(const id of ['edit-symbol','edit-id','edit-amount','edit-cost'])document.getElementById(id).addEventListener('input',()=>{if(draftRevision===null)draftRevision=state.portfolioRevision;});
document.getElementById('edit-reset').addEventListener('click',()=>{draftRevision=state.portfolioRevision;const sym=document.getElementById('edit-symbol').value.trim().toUpperCase();if((state.snapshot?.coins||[]).some(c=>c.symbol===sym))populatePosition(sym);else for(const id of ['edit-id','edit-amount','edit-cost'])document.getElementById(id).value='';positionStatus.textContent='Τα πεδία ενημερώθηκαν από την τρέχουσα προβολή.';});
async function privateFile(token,url){const response=await fetch(url,{headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+token,'X-GitHub-Api-Version':'2022-11-28'},cache:'no-store',signal:AbortSignal.timeout(18000)});if(!response.ok)throw Error('GitHub HTTP '+response.status);return response.json();}
async function editPosition(remove){
 const token=state.token;if(!token||!state.portfolioRevision){positionStatus.textContent='Χρειάζεται συγχρονισμένη σύνδεση.';return;}
 const symbol=document.getElementById('edit-symbol').value.trim().toUpperCase();const id=canonicalId(symbol,document.getElementById('edit-id').value.trim().toLowerCase());const a=document.getElementById('edit-amount').value;const amount=Number(a);const c=document.getElementById('edit-cost').value;const cost=Number(c);
 if(!/^[A-Z0-9]{2,16}$/.test(symbol)||(!remove&&(!/^[a-z0-9-]{2,100}$/.test(id)||a===''||!Number.isFinite(amount)||amount<0||c!==''&&(!Number.isFinite(cost)||cost<=0)))){positionStatus.textContent='Έλεγξε σύμβολο, ID, ποσότητα και κόστος.';return;}
 if(remove&&!confirm('Να αφαιρεθεί το '+symbol+' από το χαρτοφυλάκιο; Δεν γίνεται συναλλαγή.'))return;
 const expected=draftRevision??state.portfolioRevision;if(expected!==state.portfolioRevision){positionStatus.textContent='Οι θέσεις άλλαξαν μετά την έναρξη επεξεργασίας. Πάτησε Ανανέωση πεδίων.';return;}const buttons=['edit-save','edit-delete'].map(x=>document.getElementById(x));buttons.forEach(b=>b.disabled=true);positionStatus.textContent='Έλεγχος και αποστολή…';
 try{const repo=await privateFile(token,'https://api.github.com/repos/'+REPOSITORY);if(repo.private!==true)throw Error('Το repository δεν είναι ιδιωτικό.');const file=await privateFile(token,VERIFY_URL);const data=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(file.content.replace(/\s/g,'')),x=>x.charCodeAt(0))));if(validatePrivatePortfolio(data).revision!==expected)throw Error('Οι θέσεις άλλαξαν σε άλλη συσκευή. Ανανέωσε και έλεγξε ξανά την αλλαγή.');const idx=data.coins.findIndex(x=>x.symbol===symbol);if(remove){if(idx<0)throw Error('Το νόμισμα δεν υπάρχει.');if(data.coins.length===1)throw Error('Η διαγραφή του τελευταίου νομίσματος δεν υποστηρίζεται από τον cloud monitor.');data.coins.splice(idx,1);}else{if(data.coins.some(x=>x.symbol!==symbol&&canonicalId(x.symbol,x.coingecko_id)===id))throw Error('Διπλό CoinGecko ID.');if(idx<0&&data.coins.length>=50)throw Error('Μέγιστο 50 νομίσματα.');const quote=await fetch('https://api.coingecko.com/api/v3/coins/markets?'+new URLSearchParams({ids:id,vs_currency:'usd'}),{signal:AbortSignal.timeout(15000)});if(!quote.ok)throw Error('Αδυναμία επαλήθευσης CoinGecko ID.');const result=await quote.json();const asset=Array.isArray(result)?result.find(x=>x.id===id):null;if(!(asset?.current_price>0)||String(asset?.symbol).toUpperCase()!==symbol)throw Error('Άγνωστο ή ασύμβατο CoinGecko ID / σύμβολο.');const coin={symbol,coingecko_id:id,amount};if(idx<0)data.coins.push(coin);else data.coins[idx]=coin;}
 data.cost_basis_usd={...(data.cost_basis_usd??state.costBasis?.cost_usd??{})};if(remove)delete data.cost_basis_usd[symbol];else if(c!=='')data.cost_basis_usd[symbol]=cost;else if(idx<0)delete data.cost_basis_usd[symbol];data.sync_schema=2;data.mobile_synced_at=new Date().toISOString();const revision=validatePrivatePortfolio(data).revision;
 const payload={message:'Sync portfolio from Android / Chrome',content:bytesB64(new TextEncoder().encode(JSON.stringify(data,null,2)+'\n')),sha:file.sha};
 for(let attempt=0;attempt<3;attempt++){if(token!==state.token)throw Error('Η σύνδεση έκλεισε.');let error='';try{const response=await fetch(VERIFY_URL,{method:'PUT',headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+token,'Content-Type':'application/json','X-GitHub-Api-Version':'2022-11-28'},body:JSON.stringify(payload),signal:AbortSignal.timeout(20000)});if(response.ok){error='';break;}if(![409,422,500,502,503,504].includes(response.status))throw Error('GitHub HTTP '+response.status+' · απαιτείται Contents: Read and write.');error='GitHub HTTP '+response.status;}catch(e){if(e.name!=='TimeoutError'&&e.name!=='AbortError'&&e.name!=='TypeError')throw e;error=e.message;}
 const latest=await privateFile(token,VERIFY_URL);const decoded=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(latest.content.replace(/\s/g,'')),x=>x.charCodeAt(0))));if(validatePrivatePortfolio(decoded).revision===revision)break;if(latest.sha!==file.sha)throw Error('Σύγκρουση αλλαγών. Δεν έγινε αντικατάσταση.');if(attempt===2)throw Error(error||'Αποτυχία αποστολής');await new Promise(r=>setTimeout(r,1500*(attempt+1)));}
 positionStatus.textContent='Αποθηκεύτηκε στο ιδιωτικό GitHub.';await refresh();draftRevision=state.portfolioRevision;
 }catch(e){positionStatus.textContent='Δεν επιβεβαιώθηκε αποθήκευση: '+e.message+' Τα πεδία διατηρήθηκαν.';}finally{buttons.forEach(b=>b.disabled=false);}
}
document.getElementById('edit-save').addEventListener('click',()=>editPosition(false));document.getElementById('edit-delete').addEventListener('click',()=>editPosition(true));

const CHAT_VAULT='cpm_advisor_encrypted_history_v1';let historyKey=null,historySalt=null;
function historyStatus(msg){document.getElementById('history-status').textContent=msg;}
function forgetHistory(){historyKey=null;historySalt=null;localStorage.removeItem(CHAT_VAULT);document.getElementById('history-password').value='';historyStatus('Η αποθηκευμένη μνήμη διαγράφηκε.');}
async function saveHistory(){if(!historyKey||!historySalt)return;const key=historyKey,salt=historySalt,iv=crypto.getRandomValues(new Uint8Array(12));try{const bytes=new TextEncoder().encode(JSON.stringify(advisorHistory.slice(-30).map(m=>({role:m.role,content:String(m.content).slice(0,8000)}))));const cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv},key,bytes);if(historyKey!==key)return;localStorage.setItem(CHAT_VAULT,JSON.stringify({salt:bytesB64(salt),iv:bytesB64(iv),data:bytesB64(new Uint8Array(cipher))}));historyStatus('Η μνήμη αποθηκεύτηκε κρυπτογραφημένα στη συσκευή.');}catch(e){historyStatus('Δεν αποθηκεύτηκε η μνήμη.');}}
document.getElementById('history-enable').addEventListener('click',async()=>{if(!state.token)return;const input=document.getElementById('history-password');const password=input.value;if(password.length<8){historyStatus('Χρειάζονται 8+ χαρακτήρες.');return;}try{const saved=JSON.parse(localStorage.getItem(CHAT_VAULT)||'null');const salt=saved?b64Bytes(saved.salt):crypto.getRandomValues(new Uint8Array(16));const key=await deriveKey(password,salt,['encrypt','decrypt']);if(saved){const raw=await crypto.subtle.decrypt({name:'AES-GCM',iv:b64Bytes(saved.iv)},key,b64Bytes(saved.data));const list=JSON.parse(new TextDecoder().decode(raw));if(!Array.isArray(list))throw Error('invalid history');advisorClearConversation(false);advisorHistory=list.filter(m=>['user','assistant'].includes(m.role)&&typeof m.content==='string').slice(-30);for(let i=0;i<advisorHistory.length;i+=2){const u=advisorHistory[i],a=advisorHistory[i+1];if(u?.role==='user'&&a?.role==='assistant')advisorShowAnswer({text:a.content,intent:'social',cards:[]},u.content);}}historyKey=key;historySalt=salt;input.value='';await saveHistory();}catch(e){historyStatus('Αδυναμία ξεκλειδώματος ή αποθήκευσης μνήμης.');}});
document.getElementById('history-forget').addEventListener('click',()=>{if(confirm('Να διαγραφεί η κρυπτογραφημένη μνήμη;'))advisorClearConversation(true);});
document.getElementById('advisor-share').addEventListener('change',()=>{if(!document.getElementById('advisor-share').checked)advisorClearConversation(true);});
document.getElementById('groq-key').addEventListener('change',()=>{if(advisorHistory.length&& !document.getElementById('advisor-share').checked){advisorHistory=[];void saveHistory();}});
