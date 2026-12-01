// MARKSMEN cart checkout: essentials + custom jacket deposits, Stripe-hosted.
// No card details touch this server. Every price is set here, never by the browser.
const STORE = 'marksmen_essentials_v1';
const SITE = 'https://marksmenofficial.com';
const ORIGINS = new Set([SITE, 'https://www.marksmenofficial.com']);
const PRODUCTS = ['black', 'white', 'keychain'];
const PRICES = { black: 1799, white: 1799, keychain: 1999 };
const NAMES = { black: 'MARKSMEN Performance Crew Socks — Black', white: 'MARKSMEN Performance Crew Socks — White', keychain: 'MARKSMEN Carbon Fiber Keychain' };
// Stripe product tax codes (verified against docs.stripe.com/tax/tax-codes):
// txcd_30011000 = Clothing & Footwear, txcd_99999999 = General - Tangible Goods
const TAX_CODES = { black: 'txcd_30011000', white: 'txcd_30011000', keychain: 'txcd_99999999' };
const JACKET_TAX_CODE = 'txcd_30011000';
const IMAGES = { black: '/assets/socks/black/1.webp', white: '/assets/socks/white/1.webp', keychain: '/assets/keychain/1.webp' };

// Custom jacket pricing — must match custom-order.js on the site.
const JACKET_BASE = 799;
const COMPLEXITY = { simple: 0, standard: 100, complex: 250 };
const PATCHES = { 0: 0, 3: 75, 6: 150, 9: 250, 13: 350 };
const DEPOSIT_RATE = 0.25;
const MAX_CUSTOM = 5;
const ORDER_ID = /^[A-Za-z0-9-]{3,40}$/;

const validSession = id => typeof id === 'string' && /^cs_(test|live)_[A-Za-z0-9]{10,250}$/.test(id);
const usd = c => '$' + (c / 100).toFixed(2).replace(/\.00$/, '');

function jacketEstimate(payload) {
  const p = payload || {};
  const c = Object.prototype.hasOwnProperty.call(COMPLEXITY, p.complexity) ? COMPLEXITY[p.complexity] : COMPLEXITY.standard;
  const patches = PATCHES[Number(p.patchCount)] || 0;
  return JACKET_BASE + c + patches; // dollars
}

function config() {
  const secret = process.env.STRIPE_SECRET_KEY || '';
  const rate = process.env.STRIPE_SHIPPING_RATE_ID || '';
  const tax = process.env.STRIPE_AUTOMATIC_TAX;
  if (!/^(sk|rk)_(test|live)_/.test(secret) || !/^shr_[A-Za-z0-9]+$/.test(rate) || !['true', 'false'].includes(tax)) throw Error('Checkout configuration incomplete');
  return { secret, rate, tax };
}
async function stripe(path, secret, form, idem) {
  const headers = { Authorization: 'Bearer ' + secret, 'Stripe-Version': '2025-04-30.basil' };
  if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (idem) headers['Idempotency-Key'] = idem;
  const res = await fetch('https://api.stripe.com/v1/' + path, { method: form ? 'POST' : 'GET', headers, body: form, signal: AbortSignal.timeout(15000) });
  const data = await res.json();
  if (!res.ok) { const e = Error('Stripe request failed'); e.status = res.status; e.code = data.error?.code; throw e; }
  return data;
}
function permitted(q, r) { r.set('Cache-Control', 'no-store'); const origin = q.get('origin'); if (origin && !ORIGINS.has(origin)) { r.status(403).json({ error: 'Origin not allowed.' }); return false; } return true; }
// Best-effort instance-local throttle; configure Vercel Firewall for distributed limits.
const hits = new Map();
function limited(q) { const now = Date.now(); for (const [k, v] of hits) if (v.until <= now) hits.delete(k); const key = q.ip || 'unknown'; const v = hits.get(key) || { n: 0, until: now + 60000 }; v.n++; hits.set(key, v); return v.n > 15; }

module.exports = function (app, deps = {}) {
  const supabase = deps.supabase;

  app.post('/api/checkout/create', async (q, r) => {
    if (!permitted(q, r)) return;
    if (limited(q)) return r.status(429).json({ error: 'Too many requests. Try again shortly.' });
    const { bag: input, custom: customInput = [], requestId } = q.body || {};
    const bag = input && typeof input === 'object' && !Array.isArray(input) ? { black: 0, white: 0, keychain: 0, ...input } : null;
    const custom = Array.isArray(customInput) ? [...new Set(customInput.map(String))] : null;
    const badBag = !bag || Object.keys(bag).some(k => !PRODUCTS.includes(k)) || !PRODUCTS.every(c => Number.isInteger(bag[c]) && bag[c] >= 0 && bag[c] <= 99);
    const badCustom = !custom || custom.length > MAX_CUSTOM || custom.some(id => !ORDER_ID.test(id));
    if (badBag || badCustom || typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(requestId)) return r.status(400).json({ error: 'Invalid shopping bag.' });
    const goodsCount = bag.black + bag.white + bag.keychain;
    if (goodsCount + custom.length < 1) return r.status(400).json({ error: 'Your bag is empty.' });

    try {
      const { secret, rate, tax } = config();

      // Look up each custom order that was saved when the customer submitted the form
      let jackets = [];
      if (custom.length) {
        if (!supabase) throw Error('Custom orders unavailable');
        const { data, error } = await supabase.from('custom_orders').select('order_id,email,payload').in('order_id', custom);
        if (error) throw error;
        const found = new Map((data || []).map(row => [String(row.order_id), row]));
        const missing = custom.filter(id => !found.has(id));
        if (missing.length) return r.status(400).json({ error: `Custom order ${missing.join(', ')} was not found. Remove it from your bag or contact MARKSMEN.` });
        jackets = custom.map(id => {
          const row = found.get(id), estimate = jacketEstimate(row.payload);
          return { id, email: row.email, estimate, deposit: Math.round(estimate * 100 * DEPOSIT_RATE) };
        });
      }

      const meta = { store: STORE, black: String(bag.black), white: String(bag.white), keychain: String(bag.keychain), custom: jackets.map(j => j.id).join(','), custom_deposit_cents: String(jackets.reduce((s, j) => s + j.deposit, 0)) };
      const p = new URLSearchParams({
        mode: 'payment',
        success_url: SITE + '/checkout-success.html?session_id={CHECKOUT_SESSION_ID}',
        cancel_url: SITE + '/cart.html?checkout=cancelled',
        'payment_method_types[0]': 'card',
        'shipping_address_collection[allowed_countries][0]': 'US',
        'automatic_tax[enabled]': tax,
        'adaptive_pricing[enabled]': 'false'
      });
      // Shipping is charged only when essentials ship now; jacket shipping is arranged later.
      if (goodsCount) p.set('shipping_options[0][shipping_rate]', rate);
      for (const [k, v] of Object.entries(meta)) { p.set(`metadata[${k}]`, v); p.set(`payment_intent_data[metadata][${k}]`, v); }
      if (jackets.length) {
        p.set('payment_intent_data[description]', 'MARKSMEN custom jacket deposit: ' + meta.custom);
        const emails = [...new Set(jackets.map(j => String(j.email || '').trim().toLowerCase()).filter(Boolean))];
        if (emails.length === 1 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emails[0])) p.set('customer_email', emails[0]);
      }

      let i = 0;
      for (const c of PRODUCTS) {
        if (!bag[c]) continue;
        const k = `line_items[${i++}]`;
        p.set(k + '[quantity]', String(bag[c]));
        p.set(k + '[price_data][currency]', 'usd');
        p.set(k + '[price_data][unit_amount]', String(PRICES[c]));
        p.set(k + '[price_data][tax_behavior]', 'exclusive');
        p.set(k + '[price_data][product_data][name]', NAMES[c]);
        p.set(k + '[price_data][product_data][images][0]', SITE + IMAGES[c]);
        p.set(k + '[price_data][product_data][tax_code]', TAX_CODES[c]);
      }
      for (const j of jackets) {
        const k = `line_items[${i++}]`;
        p.set(k + '[quantity]', '1');
        p.set(k + '[price_data][currency]', 'usd');
        p.set(k + '[price_data][unit_amount]', String(j.deposit));
        p.set(k + '[price_data][tax_behavior]', 'exclusive');
        p.set(k + '[price_data][product_data][name]', `MARKSMEN Custom Racing Jacket — 25% Deposit (Order ${j.id})`);
        p.set(k + '[price_data][product_data][description]', `Estimated total ${usd(j.estimate * 100)}. Balance invoiced after design approval.`);
        p.set(k + '[price_data][product_data][metadata][order_id]', j.id);
        p.set(k + '[price_data][product_data][tax_code]', JACKET_TAX_CODE);
      }

      const s = await stripe('checkout/sessions', secret, p, 'marksmen-' + requestId);
      if (!validSession(s.id) || typeof s.url !== 'string' || new URL(s.url).origin !== 'https://checkout.stripe.com') throw Error('Invalid checkout response');
      r.json({ ok: true, id: s.id, url: s.url });
    } catch (e) {
      console.error('Checkout create:', e.message, e.code || '');
      r.status(503).json({ error: 'Checkout is temporarily unavailable. Please try again or contact MARKSMEN.' });
    }
  });

  app.post('/api/checkout/status', async (q, r) => {
    if (!permitted(q, r)) return;
    if (limited(q)) return r.status(429).json({ error: 'Too many requests. Try again shortly.' });
    const id = q.body?.sessionId; if (!validSession(id)) return r.status(400).json({ error: 'Invalid checkout reference.' });
    try {
      const { secret } = config(); const s = await stripe('checkout/sessions/' + encodeURIComponent(id), secret);
      if (s.metadata?.store !== STORE || s.mode !== 'payment' || s.currency !== 'usd') return r.status(404).json({ error: 'Order not found.' });
      const paid = s.payment_status === 'paid' && s.status === 'complete';
      const customOrders = paid && s.metadata?.custom ? s.metadata.custom.split(',').filter(Boolean) : [];
      r.json({ ok: true, paid, status: s.status, test: !s.livemode, amount: paid ? s.amount_total : null, customOrders });
    } catch (e) {
      console.error('Checkout status:', e.message, e.code || '');
      r.status(e.status === 404 ? 404 : 503).json({ error: 'Could not verify this payment. Please contact MARKSMEN if you have been charged.' });
    }
  });
};

module.exports.jacketEstimate = jacketEstimate;
