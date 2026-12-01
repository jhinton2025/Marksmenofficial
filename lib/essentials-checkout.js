// MARKSMEN Essentials: Stripe-hosted checkout. No card details touch this server.
const STORE = 'marksmen_essentials_v1';
const SITE = 'https://marksmenofficial.com';
const ORIGINS = new Set([SITE, 'https://www.marksmenofficial.com']);
const PRODUCTS = ['black','white','keychain'];
const PRICES = {black:1799,white:1799,keychain:1999};
const validSession = id => typeof id === 'string' && /^cs_(test|live)_[A-Za-z0-9]{10,250}$/.test(id);
function config() {
  const secret = process.env.STRIPE_SECRET_KEY || '';
  const rate = process.env.STRIPE_SHIPPING_RATE_ID || '';
  const tax = process.env.STRIPE_AUTOMATIC_TAX;
  if (!/^(sk|rk)_(test|live)_/.test(secret) || !/^shr_[A-Za-z0-9]+$/.test(rate) || !['true','false'].includes(tax)) throw Error('Checkout configuration incomplete');
  return {secret, rate, tax};
}
async function stripe(path, secret, form, idem) {
  const headers = {Authorization: 'Bearer '+secret, 'Stripe-Version':'2025-04-30.basil'};
  if(form) headers['Content-Type']='application/x-www-form-urlencoded';
  if(idem) headers['Idempotency-Key']=idem;
  const res=await fetch('https://api.stripe.com/v1/'+path,{method:form?'POST':'GET',headers,body:form,signal:AbortSignal.timeout(15000)});
  const data=await res.json();
  if(!res.ok){const e=Error('Stripe request failed');e.status=res.status;e.code=data.error?.code;throw e;}
  return data;
}
function permitted(q,r){r.set('Cache-Control','no-store');const origin=q.get('origin');if(origin&&!ORIGINS.has(origin)){r.status(403).json({error:'Origin not allowed.'});return false;}return true;}
// Best-effort instance-local throttle; configure Vercel Firewall for distributed limits.
const hits = new Map();
function limited(q){const now=Date.now();for(const [k,v] of hits)if(v.until<=now)hits.delete(k);const key=q.ip||'unknown';const v=hits.get(key)||{n:0,until:now+60000};v.n++;hits.set(key,v);return v.n>15;}
module.exports=function(app){
 app.post('/api/checkout/create',async(q,r)=>{
  if(!permitted(q,r))return;
  if(limited(q))return r.status(429).json({error:'Too many requests. Try again shortly.'});
  const {bag:input,requestId}=q.body||{};
  const bag=input&&typeof input==='object'&&!Array.isArray(input)?{...input,keychain:input.keychain===undefined?0:input.keychain}:input;
  if(!bag||typeof bag!=='object'||Array.isArray(bag)||Object.keys(bag).some(k=>!PRODUCTS.includes(k))||!PRODUCTS.every(c=>Number.isInteger(bag[c])&&bag[c]>=0&&bag[c]<=99)||bag.black+bag.white+bag.keychain<1||typeof requestId!=='string'||!/^[a-f0-9-]{36}$/i.test(requestId))return r.status(400).json({error:'Invalid shopping bag.'});
  try{
   const {secret,rate,tax}=config();
   const p=new URLSearchParams({mode:'payment',success_url:SITE+'/checkout-success.html?session_id={CHECKOUT_SESSION_ID}',cancel_url:SITE+'/products.html?checkout=cancelled','payment_method_types[0]':'card','shipping_address_collection[allowed_countries][0]':'US','shipping_options[0][shipping_rate]':rate,'automatic_tax[enabled]':tax,'adaptive_pricing[enabled]':'false','metadata[store]':STORE,'metadata[black]':String(bag.black),'metadata[white]':String(bag.white),'metadata[keychain]':String(bag.keychain),'payment_intent_data[metadata][store]':STORE,'payment_intent_data[metadata][black]':String(bag.black),'payment_intent_data[metadata][white]':String(bag.white),'payment_intent_data[metadata][keychain]':String(bag.keychain)});
   let i=0;for(const c of PRODUCTS){if(!bag[c])continue;const k=`line_items[${i++}]`;p.set(k+'[quantity]',String(bag[c]));p.set(k+'[price_data][currency]','usd');p.set(k+'[price_data][unit_amount]',String(PRICES[c]));p.set(k+'[price_data][tax_behavior]','exclusive');p.set(k+'[price_data][product_data][name]',c==='keychain'?'MARKSMEN Carbon Fiber Keychain':'MARKSMEN Performance Crew Socks — '+c[0].toUpperCase()+c.slice(1));p.set(k+'[price_data][product_data][images][0]',SITE+(c==='keychain'?'/assets/keychain/1.webp':'/assets/socks/'+c+'/1.webp'));}
   const s=await stripe('checkout/sessions',secret,p,'marksmen-'+requestId);
   if(!validSession(s.id)||typeof s.url!=='string'||new URL(s.url).origin!=='https://checkout.stripe.com')throw Error('Invalid checkout response');
   r.json({ok:true,id:s.id,url:s.url});
  }catch(e){console.error('Essentials checkout create:',e.message,e.code||'');r.status(503).json({error:'Checkout is temporarily unavailable. Please try again or contact MARKSMEN.'});}
 });
 app.post('/api/checkout/status',async(q,r)=>{
  if(!permitted(q,r))return;
  if(limited(q))return r.status(429).json({error:'Too many requests. Try again shortly.'});
  const id=q.body?.sessionId;if(!validSession(id))return r.status(400).json({error:'Invalid checkout reference.'});
  try{
   const {secret}=config();const s=await stripe('checkout/sessions/'+encodeURIComponent(id),secret);
   if(s.metadata?.store!==STORE||s.mode!=='payment'||s.currency!=='usd')return r.status(404).json({error:'Order not found.'});
   const paid=s.payment_status==='paid'&&s.status==='complete';
   r.json({ok:true,paid,status:s.status,test:!s.livemode,amount:paid?s.amount_total:null});
  }catch(e){console.error('Essentials checkout status:',e.message,e.code||'');r.status(e.status===404?404:503).json({error:'Could not verify this payment. Please contact MARKSMEN if you have been charged.'});}
 });
};
