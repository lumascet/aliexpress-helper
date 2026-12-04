// ==UserScript==
// @name         AliExpress Unshittified
// @namespace    local.aliexpress-helper
// @version      0.8.1
// @description  The AliExpress website, fixed: search sorted by price + shipping + import charges, the same product from other sellers, and AliExpress's exact checkout price on product page, list and cart.
// @license      MIT
// @match        https://*.aliexpress.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @inject-into  page
// @sandbox      JavaScript
// @run-at       document-start
// @noframes
// ==/UserScript==

/*
 * Data sources (all AliExpress's own endpoints, called the same way its pages call them):
 *  - search results:  POST /fn/search-pc/index            (same origin, plain fetch)
 *  - product details: mtop.aliexpress.pdp.pc.query         (via the page's window.lib.mtop)
 *  - same product:    mtop.relationrecommend.AliexpressRecommend.recommend, appId 19587
 *                     = the image search behind "Ähnliche Artikel" (via window.lib.mtop)
 * window.lib.mtop exists on de.aliexpress.com (and other localized hosts), not on www.aliexpress.com.
 */
(function () {
  'use strict';

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  if (W.__AEH_LOADED__) return;
  W.__AEH_LOADED__ = true;

  const VERSION = '0.8.1';
  const EU = new Set('AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE'.split(' '));
  const PRODUCT_TTL = 6 * 3600e3;
  const CACHE_MAX = 400;
  const DEFAULTS = { pages: 2, choiceFree: false, duty: 6.36, minScore: 0.8, matchCount: 10, autoDetails: 10, hideAds: false, theme: 'dark' };
  const SITE_HOST = { deu: 'de', fra: 'fr', esp: 'es', ita: 'it', nld: 'nl', pol: 'pl', por: 'pt', glo: 'www' };

  // ---------------------------------------------------------------- storage
  const hasGM = typeof GM_getValue === 'function' && typeof GM_setValue === 'function';
  const store = {
    get(k, d) {
      try {
        if (hasGM) return GM_getValue(k, d);
        const v = localStorage.getItem('aeh:' + k);
        return v == null ? d : JSON.parse(v);
      } catch (e) { return d; }
    },
    set(k, v) {
      try {
        if (hasGM) GM_setValue(k, v);
        else localStorage.setItem('aeh:' + k, JSON.stringify(v));
        return true;
      } catch (e) { console.warn('[AEH] store.set failed', k, e); return false; }
    },
  };

  // ---------------------------------------------------------------- helpers
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function cookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|; )' + name.replace(/[.$?*|{}()[\]\\/+^]/g, '\\$&') + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }
  function num(s) {
    if (s == null || s === '') return null;
    if (typeof s === 'number') return isFinite(s) ? s : null;
    const m = String(s).replace(/\s/g, '').match(/(\d[\d.,]*)/);
    if (!m) return null;
    let t = m[1];
    if (/,\d{1,2}$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
    else t = t.replace(/,/g, '');
    const v = parseFloat(t);
    return isNaN(v) ? null : v;
  }
  function absImg(u) {
    if (!u) return '';
    u = String(u);
    return u.startsWith('//') ? 'https:' + u : u;
  }
  function thumb(u) {
    u = absImg(u);
    return /\.(jpe?g|png|webp)$/i.test(u) ? u + '_120x120.jpg' : u;
  }
  function imgKey(u) {
    return String(u || '').split('/').pop().replace(/_\d+x\d+.*$/, '').replace(/\.(jpe?g|png|webp|avif).*$/i, '');
  }
  function normImg(u) {
    // same normalisation AliExpress's own "find similar" uses
    return absImg(u).replace(/(?:https?:)?\/\/(.+\.com\/kf\/)(.+?)\/.+(png|jpg).*$/, 'https://$1$2.$3');
  }
  function parseSold(s) {
    const m = String(s || '').match(/([\d.,]+)\s*(k|tsd)?/i);
    if (!m) return 0;
    let v = parseFloat(m[1].replace(/[.,](?=\d{3}(\D|$))/g, '').replace(',', '.')) || 0;
    if (m[2]) v *= 1000;
    return v;
  }
  function median(a) {
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y);
    const h = s.length >> 1;
    return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
  }

  // ---------------------------------------------------------------- locale
  const usuc = new URLSearchParams(cookie('aep_usuc_f'));
  const REGION = (usuc.get('region') || 'AT').toUpperCase();
  const CURRENCY = usuc.get('c_tp') || 'EUR';
  const LOCALE = usuc.get('b_locale') || 'de_DE';
  const SITE = usuc.get('site') || 'glo';
  const LANG = LOCALE.split('_')[0] + '_' + REGION; // pdp answers "not available at your location" for de_DE when shipping to AT
  const LOCAL_HOST = (SITE_HOST[SITE] || 'www') + '.aliexpress.com';
  let fmtCur;
  try { fmtCur = new Intl.NumberFormat(LOCALE.replace('_', '-'), { style: 'currency', currency: CURRENCY }); }
  catch (e) { fmtCur = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }); }
  const money = (v) => (v == null || isNaN(v) ? '–' : fmtCur.format(v));

  // ---------------------------------------------------------------- errors + queue
  class CaptchaError extends Error {}
  class NoLibError extends Error {}

  /** AliExpress's own slider check: its request library puts this overlay on the page and holds the request until it is solved. */
  function captchaVisible() {
    for (const w of document.querySelectorAll('.J_MIDDLEWARE_FRAME_WIDGET')) {
      if (w.offsetWidth > 0 && getComputedStyle(w).display !== 'none') return true;
    }
    return false;
  }
  let captchaWatch = null;
  function watchCaptcha() {
    if (captchaWatch) return;
    captchaWatch = setInterval(() => {
      const on = captchaVisible();
      if (on !== st.captcha) { st.captcha = on; renderStatus(); }
      if (!on) { clearInterval(captchaWatch); captchaWatch = null; queue.pump(); }
    }, 1000);
  }

  const queue = (() => {
    const jobs = [];
    let active = 0;
    let paused = false;
    let lastStart = 0;
    // one request at a time with a randomised gap: bursts of product requests make AliExpress show its slider check
    const CONC = 1;
    const GAP = () => 1300 + Math.random() * 900;
    const counts = {}; // tag -> {total, done}
    function pump() {
      if (paused) return;
      if (jobs.length && captchaVisible()) { st.captcha = true; renderStatus(); watchCaptcha(); return; }
      while (active < CONC && jobs.length) {
        const job = jobs.shift();
        active++;
        const wait = Math.max(0, lastStart + GAP() - Date.now());
        lastStart = Date.now() + wait;
        setTimeout(async () => {
          let requeued = false;
          if (captchaVisible()) { jobs.unshift(job); active--; pump(); return; }
          try {
            job.resolve(await job.fn());
          } catch (e) {
            if (e instanceof CaptchaError) {
              paused = true;
              requeued = true;
              jobs.unshift(job);
              setPause(e.message || 'AliExpress asked for a verification');
            } else job.reject(e);
          } finally {
            active--;
            if (!requeued && counts[job.tag]) counts[job.tag].done++;
            onProgress();
            pump();
          }
        }, wait);
      }
    }
    return {
      add(fn, tag = 'x') {
        (counts[tag] ||= { total: 0, done: 0 }).total++;
        return new Promise((resolve, reject) => { jobs.push({ fn, tag, resolve, reject }); pump(); });
      },
      clear(tag) {
        for (let i = jobs.length - 1; i >= 0; i--) {
          if (jobs[i].tag === tag) { jobs[i].reject(new Error('cancelled')); jobs.splice(i, 1); }
        }
        counts[tag] = { total: 0, done: 0 };
      },
      resume() { paused = false; pump(); },
      pump,
      progress(tag) { return counts[tag] || { total: 0, done: 0 }; },
    };
  })();

  // ---------------------------------------------------------------- AliExpress access
  async function getLib(ms = 20000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (W.lib && W.lib.mtop && typeof W.lib.mtop.request === 'function') return W.lib.mtop;
      await sleep(250);
    }
    return null;
  }
  async function mtop(opts) {
    const lib = await getLib();
    if (!lib) throw new NoLibError('no AliExpress request library on this page');
    try {
      // the library waits silently while its slider check is open; give up only when no check is showing
      let idle = 0;
      let timer;
      const watchdog = new Promise((resolve, reject) => {
        timer = setInterval(() => {
          if (captchaVisible()) { idle = 0; if (!st.captcha) { st.captcha = true; renderStatus(); watchCaptcha(); } return; }
          idle += 1000;
          if (idle > 30000) reject(new Error('AliExpress did not answer (timeout)'));
        }, 1000);
      });
      try { return await Promise.race([lib.request(opts), watchdog]); }
      finally { clearInterval(timer); }
    } catch (e) {
      const ret = (e && e.ret && e.ret.join ? e.ret.join(';') : '') || String((e && e.message) || e);
      if (/RGV587|USER_VALIDATE|punish|BAXIA|x5sec|FAIL_SYS_ILLEGAL_ACCESS/i.test(ret)) throw new CaptchaError(ret);
      throw new Error(ret);
    }
  }

  const catNames = store.get('catNames', {});
  function rememberCats(refine) {
    let changed = false;
    for (const g of refine || []) {
      if (g.type !== 'category') continue;
      for (const c of g.content || []) {
        const id = String(c.selectedValue || '');
        if (id && c.text && catNames[id] !== c.text) { catNames[id] = c.text; changed = true; }
      }
    }
    if (changed) store.set('catNames', catNames);
  }
  // AliExpress's search stopped listing category names (12-04: no "category" refine group any more) and the product data
  // carries only ids, so a category can be given a name by hand (click its chip in the list); that name wins.
  const catLabels = store.get('catLabels', {});
  const catKnown = (id) => !!(id && (catLabels[id] || catNames[id]));
  const catName = (id) => (id ? catLabels[id] || catNames[id] || '#' + id : '');
  function nameCat(id) {
    if (!id) return;
    const v = prompt(`Name for AliExpress category #${id} (empty = no name):`, catLabels[id] || catNames[id] || '');
    if (v == null) return;
    if (v.trim()) catLabels[id] = v.trim().slice(0, 40);
    else delete catLabels[id];
    store.set('catLabels', catLabels);
    scheduleRender();
  }
  // ---------------------------------------------------------------- customs groups
  // AliExpress charges import once per HS code and parcel (its checkout text: "Charged once per product category (HS
  // code)"). Its category ids don't carry the HS code, and several map to the same one (12-04: 440504 and 100000356,
  // both cables, were charged once together), so which categories share one is learned from the exact checkout price
  // (learnTariff) and kept here: same = category → another category of its group, diff = "a|b" groups known apart.
  const tariff = Object.assign({ same: {}, diff: {} }, store.get('tariff', {}));
  if (!tariff.seeded) { // measured at checkout 12-04
    Object.assign(tariff.same, { 100000356: '440504' });
    ['15370310|440504', '153713|15370310', '15370304|15370310', '201610201|440504'].forEach((k) => { tariff.diff[k] = 1; });
    tariff.seeded = 1;
    store.set('tariff', tariff);
  }
  const saveTariff = () => store.set('tariff', tariff);
  /** The customs group of a category: one category stands for all that share its HS code. */
  function tg(cat) {
    let c = cat;
    for (let i = 0; i < 30 && c && tariff.same[c] && tariff.same[c] !== c; i++) c = tariff.same[c];
    return c;
  }
  const pairKey = (a, b) => (a < b ? a + '|' + b : b + '|' + a);
  const tariffApart = (a, b) => !!tariff.diff[pairKey(tg(a), tg(b))];
  function tariffSame(a, b) {
    const ra = tg(a);
    const rb = tg(b);
    if (!ra || !rb || ra === rb) return;
    tariff.same[rb] = ra;
    for (const k of Object.keys(tariff.diff)) { // what was known apart from b's group now holds for a's group
      const [x, y] = k.split('|');
      if (x !== rb && y !== rb) continue;
      delete tariff.diff[k];
      const other = x === rb ? y : x;
      if (tg(other) !== ra) tariff.diff[pairKey(ra, tg(other))] = 1;
    }
    saveTariff();
  }
  function tariffApartSet(a, b) {
    const ra = tg(a);
    const rb = tg(b);
    if (!ra || !rb || ra === rb || tariff.diff[pairKey(ra, rb)]) return;
    tariff.diff[pairKey(ra, rb)] = 1;
    saveTariff();
  }

  /**
   * Colour chips for categories: the same colour = the same customs group (one import charge per parcel), letters for
   * categories without a name in the order given.
   */
  function catChips(ids) {
    const order = [...new Set(ids.filter(Boolean))];
    const ix = new Map(order.map((id, i) => [id, i]));
    const gix = new Map([...new Set(order.map(tg))].map((g, i) => [g, i]));
    const label = (id) => (catKnown(id) ? catName(id) : 'Category ' + (ix.has(id) ? String.fromCharCode(65 + (ix.get(id) % 26)) : '?'));
    const chip = (id, extra = '') => {
      if (!id) return `<span class="tag" title="Category not known yet: counted as its own import charge">category ?${extra}</span>`;
      const mates = order.filter((c) => c !== id && tg(c) === tg(id)).map(label);
      const title = `AliExpress category #${id}.` + (mates.length ? ` Same customs group as ${mates.join(', ')}: AliExpress charges them once per parcel (learned at checkout).` : ' The same colour = one import charge per parcel.') + ' Click to name it.';
      return `<button class="tag catc c${(gix.has(tg(id)) ? gix.get(tg(id)) : 0) % 8}" data-act="cat-name" data-cat="${esc(id)}" title="${esc(title)}">${esc(label(id))}${extra}</button>`;
    };
    /** a customs group's categories: "Datenkabel + Telefonleitung" */
    const group = (cats, extra = '') => [...cats].map((c) => chip(c)).join('<span class="plus">+</span>') + (extra ? `<span class="muted">${extra}</span>` : '');
    return { label, chip, group, order };
  }

  const decoder = document.createElement('textarea');
  function tagText(s) {
    const html = (s.materials || []).filter((m) => m.type === 'TEXT').map((m) => m.value).join(' ')
      || (s.tagContent && s.tagContent.tagText) || '';
    decoder.innerHTML = String(html).replace(/<[^>]*>/g, '');
    return decoder.value.replace(/\s#[0-9A-F]{6,8}\b.*$/i, '').replace(/\s+/g, ' ').trim(); // drop trailing colour codes
  }

  function parseSearchItem(it, idx) {
    const u = (it.trace && it.trace.utLogMap) || {};
    let shipFrom = '';
    try { shipFrom = JSON.parse(decodeURIComponent((it.trace && it.trace.pdpParams && it.trace.pdpParams.pdp_cdi) || '')).shipFrom || ''; } catch (e) { /* ignore */ }
    const tags = (it.sellingPoints || []).map((s) => ({ src: s.source || '', text: tagText(s) }));
    const tag = (re) => tags.find((t) => re.test(t.src));
    const cats = String(u.categoryId || '').split(',').filter(Boolean);
    const sp = (it.prices && it.prices.salePrice) || {};
    const choiceShip = tag(/^platformFreeShipping/i); // "Kostenloser Versand ab €10.00"
    const pack = tag(/^large_package/i); // "4 Pckg.,€0.77/Pckg."
    const packM = pack && pack.text.match(/^(\d+)\s*([^,]*),\s*(.+?)\/\s*(.*)$/);
    const low = tag(/lowestprice/i); // "Niedrigster Preis seit 30 Tagen: €2.68"
    const bulk = tag(/bulk/i); // "Jedes €1.57, ≥ 2 Stücke"
    return {
      id: String(it.productId),
      idx,
      title: (it.title && it.title.displayTitle) || '',
      img: absImg(it.image && it.image.imgUrl),
      price: sp.minPrice != null ? +sp.minPrice : num(sp.formattedPrice),
      choice: u.isChoice === 'true',
      cat: cats[cats.length - 1] || (it.trace && it.trace.exposure && it.trace.exposure.postCategoryId) || '',
      shipFrom: String(shipFrom || '').toUpperCase(),
      ad: u.is_all_platform === '1' || !!(it.allPlatformInfo && it.allPlatformInfo.adTag) || !!(it.p4p && Object.keys(it.p4p).length),
      rating: (it.evaluation && +it.evaluation.starRating) || null,
      sold: (it.trade && it.trade.tradeDesc) || '',
      soldN: parseSold(it.trade && it.trade.tradeDesc),
      threePlus: !!tag(/^npieces$/),
      freeShip: !!tag(/^Free_?Shipping/i),
      choiceThr: choiceShip ? num(choiceShip.text) || 10 : null,
      local: !!tag(/^local(plus)?_flag/i),
      pack: packM ? { n: +packM[1], each: num(packM[3]), text: pack.text } : null,
      low30: low ? num(low.text.split(':').pop()) : null,
      bulk: bulk ? bulk.text : '',
      score: num(String(u.item_pic_dsm_score || '').split(',')[3]),
    };
  }

  async function searchApi(query, page, srcSort, filters) {
    const data = Object.assign({ SearchText: query, page, g: 'y', origin: 'y' }, filters || {});
    if (srcSort && srcSort !== 'default') data.sortType = srcSort;
    const r = await fetch('/fn/search-pc/index', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json;charset=UTF-8' },
      body: JSON.stringify({ target: 'root', data, eventName: 'onChange', dependency: [] }),
    });
    if (!r.ok) throw new Error('search HTTP ' + r.status);
    let j;
    try { j = await r.json(); } catch (e) { throw new CaptchaError('search answered with a non-JSON page (verification?)'); }
    const res = j && j.data && j.data.result;
    if (!res || !res.mods) throw new Error((j && j.errorMessage) || 'search returned no data');
    rememberCats(res.mods.searchRefineFilters && res.mods.searchRefineFilters.content);
    return {
      items: ((res.mods.itemList && res.mods.itemList.content) || []).map(parseSearchItem),
      total: (res.pageInfo && res.pageInfo.totalResults) || 0,
    };
  }

  function parsePrice(pi) {
    if (!pi) return null;
    const parts = String(pi.salePriceLocal || '').split('|');
    if (parts.length >= 3) {
      const i = parts[1].replace(/\D/g, '');
      const c = parts[2].replace(/\D/g, '');
      if (i !== '') return +(i + '.' + (c || '0'));
    }
    return num(pi.salePriceString);
  }

  function parseProduct(id, R) {
    const g = (R.GLOBAL_DATA && R.GLOBAL_DATA.globalData) || {};
    const pinfo = g.productInfo || {};
    const props = ((R.SKU && R.SKU.skuProperties) || []).map((p) => ({
      id: String(p.skuPropertyId),
      name: p.skuPropertyName || '',
      values: (p.skuPropertyValues || []).map((v) => ({
        id: String(v.propertyValueIdLong != null ? v.propertyValueIdLong : v.propertyValueId),
        name: v.propertyValueDefinitionName || v.propertyValueDisplayName || v.propertyValueName || '',
        img: absImg(v.skuPropertyImageSummPath || v.skuPropertyImagePath || ''),
      })),
    }));
    const nameOf = {};
    props.forEach((p) => p.values.forEach((v) => { nameOf[p.id + ':' + v.id] = v.name; }));
    const priceMap = (R.PRICE && R.PRICE.skuIdStrPriceInfoMap) || {};
    let skus = ((R.SKU && R.SKU.skuPaths) || []).map((p) => {
      const sid = String(p.skuIdStr || p.skuId);
      const keys = String(p.path || '').split(';').filter(Boolean);
      let text = keys.map((k) => nameOf[k] || '').filter(Boolean).join(' / ');
      if (!text) text = String(p.skuAttr || '').split(';').map((x) => x.split('#')[1] || '').filter(Boolean).join(' / ');
      return { id: sid, text, path: keys, attr: String(p.skuAttr || ''), price: parsePrice(priceMap[sid]), stock: +p.skuStock || 0, ok: p.salable !== 'false' };
    }).filter((s) => s.price != null);
    if (!skus.length) {
      const pr = parsePrice(R.PRICE && R.PRICE.targetSkuPriceInfo);
      if (pr != null) skus = [{ id: String((R.SKU && R.SKU.selectedSkuIdStr) || (R.PRICE && R.PRICE.selectedSkuId) || ''), text: '', price: pr, stock: 0, ok: true }];
    }
    const opts = ((R.SHIPPING && R.SHIPPING.deliveryLayoutInfo) || [])
      .map((o) => o.bizData || {})
      .map((b) => ({
        fee: b.shippingFee === 'free' ? 0 : num(b.displayAmount),
        from: String(b.shipFromCode || '').toUpperCase(),
        fromName: b.shipFrom || '',
        dmin: +b.deliveryDayMin || null,
        dmax: +b.deliveryDayMax || null,
        provider: b.deliveryProviderName || b.company || '',
        code: b.deliveryOptionCode || '', // the shipping method id that Buy now and Add to cart send
        date: b.deliveryDate || '',
        choice: b.choiceFreeShipping === 'yes' || !!b.logisticsComposeThreshold,
        threshold: num(b.logisticsComposeThreshold),
      }))
      .filter((o) => o.fee != null)
      .sort((a, b) => a.fee - b.fee || (a.dmax || 99) - (b.dmax || 99));
    const rating = R.PC_RATING || {};
    const ci = pinfo.categoryInfo || {};
    const bb = R.BOTTOM_BAR_PC || {};
    const cartBtn = (bb.buttonMap && bb.buttonMap.addToCart) || {};
    const some = (o) => (o && typeof o === 'object' && Object.keys(o).length ? o : null);
    return {
      id: String(id),
      t: Date.now(),
      title: (R.PRODUCT_TITLE && R.PRODUCT_TITLE.text) || g.subject || '',
      img: absImg((R.HEADER_IMAGE_PC && R.HEADER_IMAGE_PC.imagePathList && R.HEADER_IMAGE_PC.imagePathList[0]) || g.image || ''),
      cat: String(ci.leafCategoryId || g.categoryId || pinfo.categoryId || ''),
      storeId: String(g.storeId || ''),
      storeName: g.storeName || '',
      rating: num(rating.rating),
      reviews: num(rating.totalValidNum),
      sold: rating.otherText || '',
      skus,
      props: props.length > 1 || (props[0] && props[0].values.length > 1) ? props : [],
      images: ((R.HEADER_IMAGE_PC && R.HEADER_IMAGE_PC.imagePathList) || []).slice(0, 10).map(absImg),
      specs: (((R.PRODUCT_PROP_PC && R.PRODUCT_PROP_PC.showedProps) || []).slice(0, 30))
        .map((p) => [String(p.attrName || ''), String(p.attrValue || '')]).filter((p) => p[0] && p[1] && !/high-concerned chemical/i.test(p[0])),
      selSku: String((R.SKU && R.SKU.selectedSkuIdStr) || ''),
      ship: opts[0] || null,
      ships: opts.slice(0, 5),
      // what AliExpress's own Buy now / Add to cart buttons send along (see confirmUrl, addToAeCart)
      order: {
        url: bb.orderUrl || '',
        cart: some(Object.assign({}, cartBtn.extraMap && cartBtn.extraMap.pdpCartParams, bb.pdpCartParams)),
        cartSku: some(bb.cartParamsSkuMap),
        buy: some(bb.pdpBuyParams),
        buySku: some(bb.buyParamsSkuMap),
        noCart: String(bb.hideAddCart) === 'true' || cartBtn.enable === 'false',
        noBuy: String(bb.hideBuyNow) === 'true',
      },
      shipFromVariant: props.some((p) => /ship|versand|envío|envio|livraison|spedi|wysyłk/i.test(p.name)),
    };
  }

  // product cache
  const pcache = (() => {
    const raw = store.get('pcache', {});
    const now = Date.now();
    const keep = Object.entries(raw).filter(([k, v]) => k.startsWith('v3:') && v && now - v.t < PRODUCT_TTL).sort((a, b) => b[1].t - a[1].t).slice(0, CACHE_MAX);
    return Object.fromEntries(keep);
  })();
  let saveTimer = null;
  function saveCacheSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      // localStorage holds ~5 MB per site: drop the oldest half until it fits
      for (let i = 0; i < 4 && !store.set('pcache', pcache); i++) {
        const old = Object.entries(pcache).sort((a, b) => a[1].t - b[1].t);
        old.slice(0, Math.ceil(old.length / 2)).forEach(([k]) => delete pcache[k]);
      }
    }, 1500);
  }
  const pkey = (id) => 'v3:' + REGION + ':' + CURRENCY + ':' + id;
  const cached = (id) => {
    const v = pcache[pkey(id)];
    return v && Date.now() - v.t < PRODUCT_TTL ? v : null;
  };
  const inflight = new Map();
  const perr = new Map(); // productId -> last error message

  async function fetchProduct(id) {
    const res = await mtop({
      api: 'mtop.aliexpress.pdp.pc.query', v: '1.0', type: 'GET', dataType: 'jsonp', timeout: 15000,
      data: {
        productId: String(id), _lang: LANG, _currency: CURRENCY, country: REGION, province: '', city: '', channel: '',
        pdp_ext_f: '', pdpNPI: '', sourceType: '', clientType: 'pc',
        ext: JSON.stringify({ site: SITE, crawler: false, signedIn: false, host: location.host }),
      },
    });
    const R = res && res.data && res.data.result;
    if (!R) throw new Error('empty product answer');
    const g = (R.GLOBAL_DATA && R.GLOBAL_DATA.globalData) || {};
    if (g.errorCode || g.bigBossBan === 'true') {
      return { id: String(id), t: Date.now(), unavailable: g.bigBossBanTip || g.errorCode || 'not available', skus: [], ship: null, title: g.subject || '' };
    }
    return parseProduct(id, R);
  }

  function getProduct(id, tag = 'x', force = false) {
    id = String(id);
    if (!force) {
      const c = cached(id);
      if (c) return Promise.resolve(c);
    }
    if (inflight.has(id)) return inflight.get(id);
    const p = queue.add(() => fetchProduct(id), tag)
      .then((P) => { pcache[pkey(id)] = P; perr.delete(id); choiceFeeMemo = undefined; saveCacheSoon(); return P; })
      .catch((e) => { if (String(e && e.message) !== 'cancelled') perr.set(id, String((e && e.message) || e)); throw e; })
      .finally(() => inflight.delete(id));
    inflight.set(id, p);
    return p;
  }

  async function imageSearch(P, skuId, page) {
    const params = {
      appId: '19587', isNewImageSearch: true, shpt_co: REGION, _currency: CURRENCY, searchBizScene: 'imageSearch', locale: LOCALE,
      _state: '', _city: '', cookieId: cookie('cna') || 'pc-default-cookie', pageSize: 60, page, selectedStyleTab: 0,
      osf: 'detail_bigimg', clientType: 'pc', sversion: 10000, sortOrder: 'default', sortType: 'default',
      image: normImg(P.img), productId: P.id, skuId: skuId || '',
    };
    const res = await mtop({
      api: 'mtop.relationrecommend.AliexpressRecommend.recommend', v: '1.0', appKey: '24815441', timeout: 15000, type: 'POST',
      data: { appId: '19587', params: JSON.stringify(params) },
    });
    const d = (res && res.data) || {};
    return {
      items: ((d.mods && d.mods.itemList && d.mods.itemList.content) || []).map(parseSearchItem),
      total: (d.pageInfo && d.pageInfo.totalResults) || 0,
    };
  }

  // ---------------------------------------------------------------- variant matching
  const UNIT_RE = /(\d+(?:[.,]\d+)?)\s*(mm|cm|meters?|metres?|meter|ft|feet|m|watts?|w|tb|gb|mah|v|pcs|pc|pieces?|stück|stueck|stk|er[- ]?pack|pack)(?![a-zäöü])/gi;
  const KIND = {
    mm: ['len', 0.001], cm: ['len', 0.01], m: ['len', 1], meter: ['len', 1], meters: ['len', 1], metre: ['len', 1], metres: ['len', 1], ft: ['len', 0.3048], feet: ['len', 0.3048],
    w: ['watt', 1], watt: ['watt', 1], watts: ['watt', 1], gb: ['gb', 1], tb: ['gb', 1024], mah: ['mah', 1], v: ['volt', 1],
    pcs: ['pcs', 1], pc: ['pcs', 1], piece: ['pcs', 1], pieces: ['pcs', 1], 'stück': ['pcs', 1], stueck: ['pcs', 1], stk: ['pcs', 1], erpack: ['pcs', 1], 'er-pack': ['pcs', 1], 'er pack': ['pcs', 1], pack: ['pcs', 1],
  };
  const featMemo = new Map();
  function features(text) {
    text = String(text || '');
    if (featMemo.has(text)) return featMemo.get(text);
    const f = { all: {} };
    UNIT_RE.lastIndex = 0;
    let m;
    while ((m = UNIT_RE.exec(text))) {
      const k = KIND[m[2].toLowerCase()];
      if (!k) continue;
      const v = Math.round(parseFloat(m[1].replace(',', '.')) * k[1] * 1000) / 1000;
      if (f[k[0]] == null) f[k[0]] = v;
      (f.all[k[0]] ||= []).push(v);
    }
    f.words = new Set(text.toLowerCase().replace(UNIT_RE, ' ').split(/[^a-z0-9äöüß]+/).filter((w) => w && !/^\d+$/.test(w)));
    if (featMemo.size > 5000) featMemo.clear();
    featMemo.set(text, f);
    return f;
  }
  const KINDS = ['len', 'watt', 'gb', 'mah', 'volt', 'pcs'];
  const close = (a, b) => Math.abs(a - b) <= Math.max(0.02 * Math.abs(b), 1e-6);

  /** Pick the variant of P that matches refText. Returns {sku, unsure} or null when no variant fits. */
  function matchSku(P, refText) {
    const skus = (P.skus || []).filter((s) => s.ok !== false && s.price != null);
    if (!skus.length) return null;
    const ref = features(refText);
    const kinds = KINDS.filter((k) => ref[k] != null);
    if (!kinds.length && !ref.words.size) return { sku: skus.reduce((a, b) => (b.price < a.price ? b : a)), unsure: false };
    const anyHas = {};
    kinds.forEach((k) => { anyHas[k] = skus.some((s) => features(s.text)[k] != null); });
    const titleF = features(P.title);
    let best = null;
    for (const s of skus) {
      const f = features(s.text);
      let reject = false;
      let unsure = false;
      for (const k of kinds) {
        if (f[k] == null) {
          if (anyHas[k]) { reject = true; break; }
          if (!(titleF.all[k] || []).some((v) => close(v, ref[k]))) unsure = true;
        } else if (!close(f[k], ref[k])) { reject = true; break; }
      }
      if (reject) continue;
      let ov = 0;
      ref.words.forEach((w) => { if (f.words.has(w)) ov++; });
      const score = ref.words.size ? ov / ref.words.size : 1;
      if (!best || score > best.score || (score === best.score && s.price < best.sku.price)) best = { sku: s, score, unsure };
    }
    if (!best) return null;
    return { sku: best.sku, unsure: best.unsure || (ref.words.size > 0 && best.score < 1 && skus.length > 1) };
  }

  /** Price basis for a product: matched variant, cheapest, or median variant. */
  function pricing(P, variant, basis) {
    const skus = (P.skus || []).filter((s) => s.ok !== false && s.price != null);
    if (!skus.length) return null;
    const prices = skus.map((s) => s.price);
    const min = Math.min(...prices);
    const max = Math.max(...prices);
    const med = median(prices);
    const bait = skus.length >= 3 && min < 0.35 * med;
    let pick;
    let unsure = false;
    if (variant && variant.trim()) {
      const m = matchSku(P, variant);
      if (!m) return { none: true, min, max, bait };
      pick = m.sku;
      unsure = m.unsure;
    } else if (basis === 'median') {
      pick = skus.reduce((a, b) => (Math.abs(b.price - med) < Math.abs(a.price - med) ? b : a));
    } else {
      pick = skus.reduce((a, b) => (b.price < a.price ? b : a));
    }
    return { sku: pick, price: pick.price, unsure, min, max, bait };
  }

  function shipFee(P) {
    if (!P || !P.ship) return null;
    if (P.ship.choice && settings.choiceFree) return 0;
    return P.ship.fee;
  }
  const isEU = (cc) => EU.has(String(cc || '').toUpperCase());

  /** Shipping known from the search card alone: free, or free above the Choice threshold (if the user assumes they reach it). */
  function cardShip(it) {
    if (it.freeShip) return 0;
    if (it.choiceThr != null) return settings.choiceFree ? 0 : typicalChoiceFee();
    return null;
  }
  /** The Choice shipping fee below the threshold, learned from loaded products (e.g. 1,99 € to AT); null until seen twice. */
  let choiceFeeMemo;
  function typicalChoiceFee() {
    if (choiceFeeMemo !== undefined) return choiceFeeMemo;
    const counts = {};
    const pre = pkey('');
    for (const [k, P] of Object.entries(pcache)) {
      if (k.startsWith(pre) && P && P.ship && P.ship.choice && P.ship.threshold && P.ship.fee > 0) counts[P.ship.fee] = (counts[P.ship.fee] || 0) + 1;
    }
    const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    choiceFeeMemo = top && top[1] >= 2 ? +top[0] : null;
    return choiceFeeMemo;
  }

  /**
   * Everything a result row needs. Before the product details are loaded the row is an estimate from the search card:
   * lb = cheapest variant + known shipping (0 when not known yet) + duty, a lower bound for the real total.
   */
  function rowFor(it, variant, basis) {
    const P = cached(it.id);
    const row = { it, P, loading: inflight.has(it.id) };
    if (!P) {
      row.prelim = true;
      row.from = it.shipFrom;
      row.eu = it.local || isEU(it.shipFrom);
      row.duty = row.eu ? 0 : settings.duty;
      row.price = it.price;
      row.ship = cardShip(it);
      if (perr.has(it.id)) row.failed = perr.get(it.id).slice(0, 70);
      row.lb = it.price == null ? null : it.price + (row.ship || 0) + row.duty;
      return row;
    }
    if (P.unavailable) { row.unavailable = P.unavailable; return row; }
    const pr = pricing(P, variant, basis);
    row.pr = pr;
    row.from = (P.ship && P.ship.from) || it.shipFrom;
    row.ship = shipFee(P);
    row.eu = isEU(row.from) || (!!it.local && !(P.ship && P.ship.from));
    row.duty = row.eu ? 0 : settings.duty;
    if (!pr || pr.none) { row.noVariant = true; return row; }
    row.price = pr.price;
    row.total = row.ship == null ? null : pr.price + row.ship + row.duty;
    row.lb = row.total;
    return row;
  }
  const rowKey = (r) => (r.total != null ? r.total : r.prelim && r.lb != null ? r.lb : null);

  /**
   * Which listing to load details for next: the unloaded row with the lowest lower bound. With prune, stop once the
   * cheapest exact total already found is at or below every remaining lower bound (no unloaded listing can beat it).
   */
  function nextTarget(rows, prune) {
    let best = Infinity;
    if (prune) rows.forEach((r) => { if (r.total != null && !(r.pr && r.pr.unsure)) best = Math.min(best, r.total); });
    let pick = null;
    for (const r of rows) {
      if (!r.prelim || r.loading || r.failed || r.lb == null) continue;
      if (!pick || r.lb < pick.lb) pick = r;
    }
    if (!pick || pick.lb >= best) return null;
    return pick.it.id;
  }

  /** Load product details one listing at a time (the queue paces them), re-deciding after each answer. */
  async function driveDetails(holder, tag, getRows, cap, prune) {
    const run = (holder.run = (holder.run || 0) + 1);
    holder.driving = true;
    scheduleRender();
    let n = 0;
    try {
      while (n < cap && holder.run === run) {
        const id = nextTarget(getRows(), prune);
        if (!id) break;
        n++;
        const p = getProduct(id, tag);
        scheduleRender();
        try { await p; } catch (e) { if (String(e && e.message) === 'cancelled') break; }
        scheduleRender();
      }
    } finally {
      if (holder.run === run) { holder.driving = false; scheduleRender(); }
    }
    return n;
  }

  // ---------------------------------------------------------------- state
  const settings = Object.assign({}, DEFAULTS, store.get('settings', {}));
  // v0.4: AliExpress now labels most results "Werbeanzeige", so hiding ads is no longer the default
  if ((settings.sv || 0) < 2) settings.hideAds = false;
  // v0.4: AliExpress's checkout charged 6.36 $ import charges for one item to AT (2026-12-04), not the 3 € EU duty alone
  if ((settings.sv || 0) < 3 && settings.duty === 3) settings.duty = 6.36;
  settings.sv = 3;
  const saveSettings = () => store.set('settings', settings);
  let basket = store.get('basket', []);
  const saveBasket = () => { store.set('basket', basket); renderLauncher(); };

  const st = {
    tab: 'search',
    open: false,
    pause: '',
    captcha: false,
    search: { query: '', srcSort: 'default', filters: {}, page: 0, items: [], total: 0, loading: false, error: '', gen: 0, variant: '', basis: 'min', cat: '', choice: false, eu: false, free: false, maxTotal: 0, minRating: 0, sort: 'total' },
    same: { P: null, skuId: '', filter: '', cands: [], loading: false, error: '', gen: 0, page: 0, total: 0 },
  };

  function queryFromUrl(href) {
    const u = new URL(href || location.href);
    let q = u.searchParams.get('SearchText') || u.searchParams.get('searchText') || '';
    if (!q) {
      const m = u.pathname.match(/\/w\/wholesale-(.+?)\.html/);
      if (m) {
        let s = m[1];
        for (let i = 0; i < 3; i++) { try { const d = decodeURIComponent(s); if (d === s) break; s = d; } catch (e) { break; } }
        q = s.replace(/-/g, ' ');
      }
    }
    return q.trim();
  }
  const URL_FILTERS = ['catId', 'CatId', 'selectedSwitches', 'shpf_co', 'minPrice', 'maxPrice', 'attr', 'postCatIds', 'pr', 'isFreeShip', 'isFavorite'];
  function filtersFromUrl(href) {
    const u = new URL(href || location.href);
    const f = {};
    URL_FILTERS.forEach((k) => { const v = u.searchParams.get(k); if (v) f[k] = v; });
    return f;
  }

  // ---------------------------------------------------------------- actions: search
  async function runSearch() {
    const S = st.search;
    const gen = ++S.gen;
    queue.clear('search');
    Object.assign(S, { items: [], total: 0, loading: true, error: '' });
    renderBody();
    const filters = S.filters || {};
    S.page = 0;
    try {
      for (let page = 1; page <= settings.pages; page++) {
        const r = await searchApi(S.query, page, S.srcSort, filters);
        if (gen !== S.gen) return;
        S.total = r.total;
        S.page = page;
        addResults(r.items);
        scheduleRender();
        if (!r.items.length) break;
        if (page < settings.pages) await sleep(600);
      }
    } catch (e) {
      if (gen === S.gen) S.error = e instanceof CaptchaError ? 'AliExpress wants a verification. Solve it on any AliExpress page, then search again.' : String(e.message || e);
    } finally {
      if (gen === S.gen) { S.loading = false; scheduleRender(); }
    }
    if (gen === S.gen && !S.error) driveSearch(settings.autoDetails, true);
  }

  function addResults(items) {
    const S = st.search;
    const seen = new Set(S.items.map((x) => x.id));
    for (const it of items) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      it.idx = S.items.length;
      S.items.push(it);
    }
  }

  /** The next page of search results, appended to the list. */
  async function loadMoreResults() {
    const S = st.search;
    if (S.loading || !S.query) return;
    const gen = S.gen;
    S.loading = true;
    scheduleRender();
    try {
      const r = await searchApi(S.query, S.page + 1, S.srcSort, S.filters || {});
      if (gen !== S.gen) return;
      S.page++;
      S.total = r.total;
      addResults(r.items);
    } catch (e) {
      if (gen === S.gen) toast(e instanceof CaptchaError ? 'AliExpress wants a verification first.' : 'More results failed: ' + String(e.message || e));
    } finally {
      if (gen === S.gen) { S.loading = false; scheduleRender(); }
    }
    if (gen === S.gen) driveSearch(settings.autoDetails, true);
  }

  /**
   * Details for the search tab: by default only as many as can still change which listing is cheapest. When the search
   * is split (searchTopic), the matches first; the other listings only on "Check 10 more", once the matches are done.
   */
  function driveSearch(cap, prune) {
    queue.clear('search');
    const pick = () => {
      const { rows } = searchRows();
      const main = rows.filter((r) => !r.off);
      return main.length === rows.length || prune || nextTarget(main, false) ? main : rows;
    };
    return driveDetails(st.search, 'search', pick, cap, prune);
  }
  let redriveTimer;
  function redriveSearchSoon() {
    clearTimeout(redriveTimer);
    redriveTimer = setTimeout(() => { if (st.search.items.length && !st.search.loading) driveSearch(settings.autoDetails, true); }, 900);
  }

  // ---------------------------------------------------------------- actions: same product
  async function startSame(pid, skuId, filter) {
    const T = st.same;
    const gen = ++T.gen;
    queue.clear('same');
    Object.assign(T, { P: null, skuId: skuId || '', filter: filter == null ? null : filter, cands: [], loading: true, error: '', page: 0, total: 0 });
    renderBody();
    try {
      if (!(await getLib(20000))) throw new NoLibError('Products can only be loaded on ' + LOCAL_HOST + '.');
      const P = await getProduct(pid, 'same');
      if (gen !== T.gen) return;
      if (P.unavailable) throw new Error('This product is not available for ' + REGION + ': ' + P.unavailable);
      T.P = P;
      if (!T.skuId || !P.skus.some((s) => s.id === T.skuId)) T.skuId = P.selSku && P.skus.some((s) => s.id === P.selSku) ? P.selSku : (P.skus[0] && P.skus[0].id) || '';
      if (T.filter == null) {
        const s = P.skus.find((x) => x.id === T.skuId);
        T.filter = (s && s.text) || '';
      }
      renderBody();
      await loadCandidates(gen);
    } catch (e) {
      if (gen === T.gen) T.error = e instanceof CaptchaError ? 'AliExpress wants a verification. Solve it, then press Resume.' : String(e.message || e);
    } finally {
      if (gen === T.gen) { T.loading = false; renderBody(); }
    }
    if (gen === T.gen && T.P && !T.error) driveSame(settings.matchCount, true);
  }

  /** Pull image-search pages ("Ähnliche Artikel") until about 20 more listings pass the similarity threshold. */
  async function loadCandidates(gen) {
    const T = st.same;
    if (!T.P) return;
    T.loading = true;
    scheduleRender();
    const good = () => T.cands.filter(isMatchCand).length;
    const want = good() + 20;
    let pages = 0;
    try {
      while (good() < want && pages < 3 && (T.page === 0 || T.cands.length < T.total)) {
        if (pages) await sleep(800);
        T.page++;
        pages++;
        const r = await imageSearch(T.P, T.skuId, T.page);
        if (gen !== T.gen) return;
        T.total = r.total;
        const have = new Set(T.cands.map((c) => c.id));
        r.items.forEach((it) => { if (!have.has(it.id) && it.id !== T.P.id) { it.sameImg = imgKey(it.img) === imgKey(T.P.img); T.cands.push(it); } });
        scheduleRender();
        if (!r.items.length) break;
      }
    } finally {
      if (gen === T.gen) { T.loading = false; scheduleRender(); }
    }
  }

  /** A similar listing worth comparing: above the similarity threshold, or using the very same photo file. */
  const isMatchCand = (c) => c.sameImg || c.score >= settings.minScore;

  function sameRows() {
    const T = st.same;
    if (!T.P) return [];
    const orig = { id: T.P.id, title: T.P.title, img: T.P.img, idx: -1, isOrig: true };
    return [orig, ...T.cands.filter(isMatchCand)].map((it) => rowFor(it, T.filter, 'min'));
  }
  function driveSame(cap, prune) {
    queue.clear('same');
    return driveDetails(st.same, 'same', sameRows, cap, prune);
  }
  let redriveSameTimer;
  function redriveSameSoon() {
    clearTimeout(redriveSameTimer);
    redriveSameTimer = setTimeout(() => { if (st.same.P && !st.same.loading) driveSame(settings.matchCount, true); }, 900);
  }

  // ---------------------------------------------------------------- actions: basket
  function addToBasket(pid, skuId, qty = 1) {
    const P = cached(pid);
    if (!P) return;
    const sku = P.skus.find((s) => s.id === skuId) || P.skus[0];
    if (!sku) return;
    const ex = basket.find((l) => l.pid === P.id && l.skuId === sku.id);
    if (ex) ex.qty += qty;
    else {
      basket.push({
        pid: P.id, skuId: sku.id, skuText: sku.text, title: P.title, img: P.img, price: sku.price, qty,
        shipFee: P.ship ? P.ship.fee : null, choice: !!(P.ship && P.ship.choice), threshold: (P.ship && P.ship.threshold) || null,
        from: (P.ship && P.ship.from) || '', storeId: P.storeId, storeName: P.storeName, cat: P.cat,
        added: Date.now(),
      });
    }
    saveBasket();
    toast('Added to your list: ' + (sku.text || P.title.slice(0, 40)));
  }

  async function refreshBasket() {
    const ids = [...new Set(basket.map((l) => l.pid))];
    await Promise.allSettled(ids.map((id) => getProduct(id, 'basket', true)));
    basket.forEach((l) => {
      const P = cached(l.pid);
      if (!P || P.unavailable) { l.stale = true; return; }
      const s = P.skus.find((x) => x.id === l.skuId);
      l.stale = !s;
      if (s) l.price = s.price;
      if (P.cat) l.cat = P.cat;
      if (P.ship) { l.shipFee = P.ship.fee; l.choice = !!P.ship.choice; l.threshold = P.ship.threshold || null; l.from = P.ship.from || l.from; }
    });
    saveBasket();
    renderBody();
  }

  // ---------------------------------------------------------------- import charges: once per customs group and parcel
  // Measured at checkout 12-04 (to AT): about 6.36 $ for each customs group (HS code) in each parcel. More pieces, or
  // more items of the same group in the same parcel, add nothing; the same group in two parcels is charged twice. All
  // Choice items travel as one parcel (also from different stores), every other store sends its own. EU-warehouse items
  // pay none. (The EU's flat duty per item category and parcel since 1 July 2026; AliExpress shows the merge as "import
  // charge reduction".) Groups = AliExpress categories joined by what checkout showed (see tariff); the exact checkout
  // price has the final word.
  const lineCat = (l) => l.cat || (cached(l.pid) && cached(l.pid).cat) || '';
  const basketParcel = (l) => ({ parcel: l.choice ? 'choice' : 'store:' + (l.storeId || l.pid), parcelName: l.choice ? 'Choice' : l.storeName || 'Store' });
  /** xs: [{ parcel, parcelName, cat, eu, ref }] → one group per (parcel, customs group) outside EU warehouses = one import charge each. */
  function dutyGroups(xs) {
    const m = new Map();
    for (const x of xs) {
      if (x.eu) continue;
      const k = x.parcel + '|' + (x.cat ? tg(x.cat) : 'item:' + x.ref);
      if (!m.has(k)) m.set(k, { parcel: x.parcel, parcelName: x.parcelName, cat: x.cat, cats: new Set(), xs: [] });
      const g = m.get(k);
      if (x.cat) g.cats.add(x.cat);
      g.xs.push(x);
    }
    return [...m.values()];
  }
  const basketDutyGroups = () => dutyGroups(basket.map((l) => Object.assign(basketParcel(l), { cat: lineCat(l), eu: isEU(l.from), ref: l.pid, l })));

  /**
   * Learn customs groups from the list's exact checkout price. Charged as estimated: the groups in each parcel are
   * really apart. Charged less: some of them share an HS code, so pairs from one parcel are priced on their own (two
   * items, nothing ordered) until it is clear which: 1 charge = same group, 2 = apart. A few requests, once per pair.
   */
  const tlearn = { running: false, done: new Set(), note: '' };
  /** Two items priced on their own: cart lines by their cart id (the quantity doesn't change the charge), list lines as Buy now. */
  function pairOrder(xa, xb) {
    if (xa.cartId && xb.cartId) return { orderFrom: 'SELECTIVE_CARTS', items: [{ cartId: xa.cartId }, { cartId: xb.cartId }] };
    const items = [xa, xb].map((x) => {
      const l = x.l;
      const P = l && cached(l.pid);
      const sku = P && P.skus.find((s) => s.id === l.skuId);
      return P && sku ? buyItem(P, sku, 1) : null;
    });
    return items.includes(null) ? null : { orderFrom: 'BUY_NOW', items };
  }
  function learnTariff(dgroups, exactN) {
    const sig = dgroups.map((g) => g.parcel + ':' + [...g.cats].map(tg).join(',')).sort().join(';') + '=' + exactN;
    if (tlearn.running || tlearn.done.has(sig)) return;
    tlearn.done.add(sig);
    const byParcel = new Map();
    dgroups.filter((g) => g.cat).forEach((g) => { if (!byParcel.has(g.parcel)) byParcel.set(g.parcel, []); byParcel.get(g.parcel).push(g); });
    const pairs = [];
    for (const gs of byParcel.values()) for (let i = 0; i < gs.length; i++) for (let j = i + 1; j < gs.length; j++) pairs.push([gs[i], gs[j]]);
    if (exactN === dgroups.length) { pairs.forEach(([a, b]) => tariffApartSet(a.cat, b.cat)); return; }
    if (exactN > dgroups.length) return; // charged more than counted: nothing this can explain
    const open = pairs.filter(([a, b]) => tg(a.cat) !== tg(b.cat) && !tariffApart(a.cat, b.cat)).slice(0, 8);
    if (!open.length) return;
    tlearn.running = true;
    tlearn.note = '';
    scheduleRender();
    (async () => {
      let merged = 0;
      for (const [a, b] of open) {
        if (tg(a.cat) === tg(b.cat) || tariffApart(a.cat, b.cat)) continue; // settled by an earlier answer
        const order = pairOrder(a.xs[0], b.xs[0]);
        if (!order) continue;
        try {
          const q = await fetchQuote(order);
          const n = settings.duty ? Math.round(q.dutyNet / settings.duty) : 0;
          if (n === 1) { tariffSame(a.cat, b.cat); merged++; } else if (n === 2) tariffApartSet(a.cat, b.cat);
        } catch (e) { break; } // signed out, slider, … : try again another time
        await sleep(700);
      }
      tlearn.running = false;
      tlearn.note = merged ? `Learned from AliExpress’s checkout: ${merged} more categor${merged === 1 ? 'y shares' : 'ies share'} a customs group (one charge).` : '';
      scheduleRender();
    })();
  }

  function basketSummary() {
    let goods = 0;
    const choice = { goods: 0, fee: 0, thr: null, n: 0 };
    const stores = {};
    for (const l of basket) {
      const g = (l.price || 0) * l.qty;
      goods += g;
      if (l.choice) {
        choice.goods += g;
        choice.n += l.qty;
        choice.fee = Math.max(choice.fee, l.shipFee || 0);
        choice.thr = l.threshold || choice.thr || 10;
      } else {
        const k = l.storeId || l.pid;
        (stores[k] ||= { name: l.storeName || 'Store', fee: 0, n: 0 });
        stores[k].fee += l.shipFee || 0;
        stores[k].n += l.qty;
      }
    }
    const choiceShip = choice.n ? (choice.goods >= (choice.thr || 10) ? 0 : choice.fee) : 0;
    const storeShip = Object.values(stores).reduce((a, s) => a + s.fee, 0);
    const ship = choiceShip + storeShip;
    const dgroups = basketDutyGroups();
    const duty = dgroups.length * settings.duty;
    return { goods, choice, choiceShip, stores, storeShip, ship, dgroups, dutyN: dgroups.length, duty, total: goods + ship + duty };
  }

  // ---------------------------------------------------------------- captcha pause
  function setPause(msg) {
    st.pause = msg;
    renderStatus();
  }
  function onProgress() {
    renderStatus();
  }

  // ---------------------------------------------------------------- app: AliExpress, unshittified (full page)
  const CSS = `
  :host { all: initial; }
  [hidden] { display: none !important; }
  * { box-sizing: border-box; }
  .app { position: fixed; inset: 0; z-index: 999000; overflow: auto; overscroll-behavior: contain;
    /* AliExpress colours: its Buy-now red (a shade darker for 4.5:1 white text), near-black text and buttons, greys, the green of "free shipping", the Choice yellow */
    --bg: #f5f5f5; --card: #fff; --ink: #191919; --ink2: #333; --muted: #666; --faint: #707070; --line: #e8e8e8;
    --accent: #ec0632; --accent-soft: #fff0f2; --accent-ink: #d3031c; --dark: #191919;
    --good: #017a3a; --good-soft: #e8f6ee; --bad: #d3031c; --bad-soft: #fdecee; --choice: #191919; --choice-soft: #ffe14b; --warn-soft: #fff6e0;
    --warn-ink: #7a4b00; --warn-line: #f3dfb8; --top-bg: rgba(255,255,255,.94); --field: #fff; --hover: #eef0f3; --soft: #f0f1f4; --tag-ink: #444a54;
    --seg: #eaecf0; --seg-on: #fff; --img: #eef0f2; --box: #f5f6f8; --line-strong: #c8cdd5; --qbtn: #f4f5f7; --qbtn-hover: #e9ebef; --btn-hover: #fafbfc;
    --on-dark: #fff; --dark-hover: #333; --search-line: #191919; --ring: rgba(25,25,25,.08); --shadow: rgba(16,24,40,.10); --flag-bg: rgba(255,255,255,.94);
    --same-bg: #e8eefc; --same-ink: #2948a3;
    background: var(--bg); color: var(--ink); font: 14px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; -webkit-font-smoothing: antialiased; }
  button, input, select { font: inherit; color: inherit; }
  a { color: inherit; text-decoration: none; }
  h1, h2, h3 { letter-spacing: -.015em; }

  /* header */
  .top { position: sticky; top: 0; z-index: 5; display: flex; align-items: center; gap: 22px; height: 64px; padding: 0 28px;
    background: var(--top-bg); backdrop-filter: saturate(1.4) blur(8px); border-bottom: 1px solid var(--line); }
  .brand { font-weight: 800; font-size: 19px; letter-spacing: -.03em; white-space: nowrap; }
  .brand { color: var(--accent); }
  .brand span { color: var(--ink); font-weight: 600; margin-left: 3px; }
  .search { flex: 1; max-width: 660px; display: flex; height: 44px; border: 2px solid var(--search-line); border-radius: 999px; background: var(--field); overflow: hidden; transition: border-color .15s, box-shadow .15s; }
  .search:focus-within { border-color: var(--search-line); box-shadow: 0 0 0 3px var(--ring); }
  .search input { flex: 1; min-width: 0; border: 0; outline: 0; padding: 0 18px; background: transparent; font-size: 15px; }
  .search button { border: 0; background: var(--dark); color: var(--on-dark); padding: 0 24px; font-weight: 600; cursor: pointer; border-radius: 999px; margin: 3px; }
  .search button:hover { filter: brightness(1.08); }
  .nav { margin-left: auto; display: flex; align-items: center; gap: 4px; }
  .navbtn { border: 0; background: transparent; padding: 8px 12px; border-radius: 8px; cursor: pointer; font-weight: 500; display: inline-flex; align-items: center; gap: 7px; white-space: nowrap; }
  .navbtn:hover { background: var(--hover); }
  .navbtn.sub { color: var(--muted); font-weight: 400; }
  .count { background: var(--accent); color: #fff; border-radius: 999px; font-size: 11px; font-weight: 700; padding: 1px 7px; line-height: 16px; }
  .banner { display: flex; gap: 12px; align-items: center; justify-content: center; padding: 10px 28px; font-size: 13px; background: var(--warn-soft); color: var(--warn-ink); border-bottom: 1px solid var(--warn-line); }
  .banner a { text-decoration: underline; }

  /* shared */
  .wrap { max-width: 1440px; margin: 0 auto; padding: 24px 28px 60px; }
  .btn { border: 1px solid var(--line); background: var(--field); border-radius: 9px; padding: 7px 13px; cursor: pointer; font-weight: 500; font-size: 13px;
    display: inline-flex; align-items: center; justify-content: center; gap: 6px; white-space: nowrap; }
  .btn:hover { border-color: var(--line-strong); background: var(--btn-hover); }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn.primary:hover { filter: brightness(1.08); background: var(--accent); }
  .btn.sm { padding: 4px 10px; font-size: 12px; border-radius: 7px; }
  .btn.ghost { border-color: transparent; background: transparent; color: var(--muted); }
  .btn.ghost:hover { background: var(--hover); color: var(--ink); }
  .btn.dark { background: var(--dark); border-color: var(--dark); color: var(--on-dark); }
  .btn.dark:hover { background: var(--dark-hover); }
  .btn[disabled] { opacity: .45; pointer-events: none; }
  .field { width: 100%; height: 36px; border: 1px solid var(--line); border-radius: 8px; padding: 0 10px; background: var(--field); outline: 0; }
  .field:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
  .field.inline { width: auto; height: 30px; display: inline-block; }
  .muted { color: var(--muted); }
  .hint { font-size: 12px; color: var(--faint); margin-top: 6px; line-height: 1.45; }
  .note { font-size: 12px; color: var(--faint); margin-top: 14px; line-height: 1.5; }
  .center { text-align: center; }
  .empty { padding: 80px 20px; text-align: center; color: var(--muted); }
  .empty h2 { color: var(--ink); margin: 0 0 6px; }
  .spin { display: inline-block; width: 11px; height: 11px; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: spin .8s linear infinite; vertical-align: -1px; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .seg { display: flex; background: var(--seg); border-radius: 10px; padding: 3px; gap: 2px; }
  .seg button { flex: 1; border: 0; background: transparent; border-radius: 7px; padding: 5px 10px; font-size: 13px; cursor: pointer; color: var(--muted); white-space: nowrap; }
  .seg button.on { background: var(--seg-on); color: var(--ink); box-shadow: 0 1px 2px rgba(0,0,0,.08); font-weight: 600; }
  .tags { display: flex; flex-wrap: wrap; gap: 4px; }
  .tag { font-size: 11px; padding: 2px 7px; border-radius: 6px; background: var(--soft); color: var(--tag-ink); white-space: nowrap; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
  .tag.good, .tag.eu { background: var(--good-soft); color: var(--good); }
  .tag.bad { background: var(--bad-soft); color: var(--bad); }
  .tag.choice { background: var(--choice-soft); color: var(--choice); font-weight: 600; }
  .tag.same { background: var(--same-bg); color: var(--same-ink); }
  .tag.ad { background: var(--hover); color: var(--muted); }
  .total { font-size: 20px; font-weight: 750; letter-spacing: -.01em; font-variant-numeric: tabular-nums; }
  .total .pre { font-size: 14px; color: var(--muted); font-weight: 600; margin-right: 3px; }
  .break { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .dim { opacity: .5; }
  .bad { color: var(--bad); }

  /* home */
  .home { max-width: 760px; margin: 14vh auto 0; text-align: center; padding: 0 24px 60px; }
  .home h1 { font-size: 36px; margin: 0 0 10px; }
  .home p { color: var(--muted); margin: 0 auto 28px; font-size: 15px; max-width: 560px; }
  .home .search { max-width: none; height: 54px; }
  .home .search input { font-size: 17px; padding: 0 24px; }
  .recent { margin-top: 18px; display: flex; gap: 8px; flex-wrap: wrap; justify-content: center; }
  .recent a { padding: 6px 13px; border-radius: 999px; background: var(--field); border: 1px solid var(--line); font-size: 13px; color: var(--ink2); }
  .recent a:hover { border-color: var(--accent); color: var(--accent); }
  .homelist { display: inline-block; margin-top: 30px; padding: 12px 18px; border-radius: 12px; background: var(--field); border: 1px solid var(--line); }
  .homelist:hover { border-color: var(--accent); }

  /* search */
  .layout { display: grid; grid-template-columns: 250px minmax(0, 1fr); gap: 30px; align-items: start; }
  .filters { position: sticky; top: 88px; display: flex; flex-direction: column; gap: 22px; max-height: calc(100vh - 100px); overflow: auto; padding: 2px 6px 20px 2px; }
  .fgroup h4 { margin: 0 0 8px; font-size: 11px; text-transform: uppercase; letter-spacing: .07em; color: var(--muted); font-weight: 650; }
  .check { display: flex; align-items: center; gap: 9px; padding: 4px 0; cursor: pointer; }
  .check input { accent-color: var(--accent); width: 16px; height: 16px; margin: 0; }
  .cats { display: flex; flex-direction: column; gap: 1px; }
  .cats button { display: flex; justify-content: space-between; gap: 8px; width: 100%; border: 0; background: transparent; padding: 6px 8px; border-radius: 7px; cursor: pointer; text-align: left; }
  .cats button:hover { background: var(--hover); }
  .cats button.on { background: var(--accent-soft); color: var(--accent-ink); font-weight: 600; }
  .cats small { color: var(--faint); font-variant-numeric: tabular-nums; }
  .toolbar { display: flex; align-items: center; gap: 12px; margin-bottom: 18px; flex-wrap: wrap; min-height: 34px; }
  .toolbar .sum { color: var(--muted); display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .toolbar .sum b { color: var(--ink); }
  .toolbar .seg { margin-left: auto; flex: 0 0 auto; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(214px, 1fr)); gap: 16px; }
  .offhead { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 12px; margin: 30px 0 14px; padding-top: 18px; border-top: 1px solid var(--line-strong); }
  .offhead h3 { margin: 0; font-size: 16px; }
  .offhead .muted { flex: 1 1 320px; font-size: 12.5px; }
  .card { background: var(--card); border-radius: 10px; overflow: hidden; display: flex; flex-direction: column; transition: box-shadow .15s, transform .15s; }
  .card:hover { box-shadow: 0 8px 28px var(--shadow); transform: translateY(-1px); }
  .ph { position: relative; display: block; aspect-ratio: 1; background: var(--img); }
  .ph img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .flags { position: absolute; left: 8px; top: 8px; display: flex; gap: 4px; flex-wrap: wrap; }
  .flag { font-size: 11px; font-weight: 650; padding: 2px 8px; border-radius: 999px; background: var(--flag-bg); box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  .flag.choice { color: var(--choice); background: var(--choice-soft); } .flag.eu { color: var(--good); } .flag.ad { color: var(--muted); }
  .info { padding: 12px 14px 14px; display: flex; flex-direction: column; gap: 6px; flex: 1; }
  .t { font-size: 13px; line-height: 1.35; color: var(--ink2); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; min-height: 2.7em; }
  .t:hover { color: var(--accent); text-decoration: underline; }
  .vt { font-size: 12px; color: var(--ink2); }
  .meta { font-size: 12px; color: var(--faint); display: flex; gap: 4px 10px; flex-wrap: wrap; margin-top: auto; padding-top: 2px; }
  .card .acts { display: flex; gap: 6px; }
  .loadmore { display: flex; justify-content: center; padding: 30px 0 4px; }

  /* product */
  .back { border: 0; background: none; padding: 0; color: var(--muted); cursor: pointer; margin-bottom: 18px; display: inline-flex; gap: 6px; }
  .back:hover { color: var(--ink); }
  .item-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 36px; align-items: start; }
  .gallery .main { aspect-ratio: 1; background: var(--field); border-radius: 18px; overflow: hidden; }
  .gallery .main img { width: 100%; height: 100%; object-fit: contain; display: block; }
  .thumbs { display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap; }
  .thumbs button { width: 62px; height: 62px; padding: 0; border: 2px solid transparent; border-radius: 10px; overflow: hidden; cursor: pointer; background: var(--field); }
  .thumbs button.on { border-color: var(--accent); }
  .thumbs img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .buybox { background: var(--card); border-radius: 18px; padding: 26px; position: sticky; top: 88px; }
  .buybox h1 { font-size: 19px; line-height: 1.35; margin: 0 0 8px; font-weight: 650; }
  .bmeta { font-size: 13px; color: var(--muted); display: flex; gap: 4px 12px; flex-wrap: wrap; margin-bottom: 10px; }
  .vgroup { margin-top: 18px; }
  .vlabel { font-size: 13px; color: var(--muted); margin-bottom: 8px; }
  .vlabel b { color: var(--ink); font-weight: 600; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; }
  .chip { border: 1.5px solid var(--line); background: var(--field); border-radius: 10px; padding: 6px 11px; cursor: pointer; font-size: 13px; display: inline-flex; align-items: center; gap: 8px; max-width: 100%; }
  .chip img { width: 30px; height: 30px; border-radius: 6px; object-fit: cover; margin: -3px 0 -3px -6px; }
  .chip:hover { border-color: var(--line-strong); }
  .chip.on { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-ink); font-weight: 600; }
  .chip.na { opacity: .38; }
  .qty { display: inline-flex; align-items: center; border: 1px solid var(--line); border-radius: 9px; overflow: hidden; background: var(--field); }
  .qty button { width: 32px; height: 32px; border: 0; background: var(--qbtn); cursor: pointer; font-size: 16px; }
  .qty button:hover { background: var(--qbtn-hover); }
  .qty input { width: 42px; height: 32px; border: 0; text-align: center; outline: 0; background: transparent; color: inherit; font: inherit; font-weight: 600; }
  .qty.sm button, .qty.sm input { height: 28px; } .qty.sm button { width: 28px; }
  .costs { margin-top: 20px; border-top: 1px solid var(--line); padding-top: 14px; display: flex; flex-direction: column; gap: 8px; font-variant-numeric: tabular-nums; }
  .costs .row { display: flex; justify-content: space-between; gap: 12px; }
  .costs .row > span:first-child { color: var(--muted); }
  .costs .row.total { font-size: 24px; font-weight: 750; padding-top: 10px; border-top: 1px dashed var(--line); margin-top: 2px; }
  .costs .row.total > span:first-child { color: var(--ink); font-size: 15px; font-weight: 600; align-self: center; }
  .cta { display: flex; gap: 10px; margin-top: 18px; }
  .cta .btn { flex: 1; padding: 12px 16px; font-size: 14px; }
  section.block { margin-top: 44px; }
  .sec-head { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; margin-bottom: 14px; }
  .sec-head h2 { font-size: 19px; margin: 0; }
  .sec-head .ctl { display: flex; gap: 8px; align-items: center; margin-left: auto; flex-wrap: wrap; }
  .rows { display: flex; flex-direction: column; gap: 8px; }
  .srow { display: grid; grid-template-columns: 64px 64px minmax(0, 1fr) 170px 86px 150px; gap: 16px; align-items: center; background: var(--card); border-radius: 14px; padding: 10px 16px; }
  .srow.mine { box-shadow: inset 0 0 0 2px var(--accent); }
  .srow .score { font-size: 12px; color: var(--muted); text-align: center; display: flex; flex-direction: column; gap: 4px; align-items: center; }
  .srow .pic img { width: 64px; height: 64px; border-radius: 9px; object-fit: cover; background: var(--img); display: block; }
  .srow .ti { font-size: 13px; display: -webkit-box; -webkit-line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden; color: var(--ink2); }
  .srow .ti:hover { color: var(--accent); }
  .sub { font-size: 12px; color: var(--muted); margin-top: 4px; display: flex; gap: 4px 6px; flex-wrap: wrap; align-items: center; }
  .srow .pr { text-align: right; }
  .srow .pr .total { font-size: 17px; }
  .srow .delta { text-align: right; font-weight: 650; font-variant-numeric: tabular-nums; }
  .srow .acts { display: flex; gap: 6px; justify-content: flex-end; flex-wrap: wrap; }
  .neg { color: var(--good); } .pos { color: var(--bad); }
  .specs { display: grid; grid-template-columns: repeat(auto-fill, minmax(330px, 1fr)); gap: 0 36px; background: var(--card); border-radius: 14px; padding: 6px 22px; margin: 0; }
  .specs div { display: flex; justify-content: space-between; gap: 16px; padding: 10px 0; border-bottom: 1px solid var(--line); font-size: 13px; }
  .specs dt { color: var(--muted); flex: none; max-width: 45%; } .specs dd { margin: 0; text-align: right; min-width: 0; overflow-wrap: anywhere; }

  /* list */
  .page-head { display: flex; align-items: baseline; gap: 14px; flex-wrap: wrap; margin-bottom: 18px; }
  .page-head h2 { margin: 0; font-size: 24px; }
  .list-grid { display: grid; grid-template-columns: minmax(0, 1fr) 350px; gap: 28px; align-items: start; }
  .group { background: var(--card); border-radius: 16px; padding: 18px 22px 8px; margin-bottom: 16px; }
  .ghead { display: flex; align-items: baseline; gap: 10px; }
  .ghead h3 { margin: 0; font-size: 16px; }
  .ghead .gship { margin-left: auto; font-weight: 600; font-variant-numeric: tabular-nums; }
  .bar { height: 6px; background: var(--seg); border-radius: 99px; overflow: hidden; margin: 12px 0 6px; }
  .bar i { display: block; height: 100%; background: var(--accent); border-radius: 99px; }
  .line { display: grid; grid-template-columns: 64px minmax(0, 1fr) auto 96px auto; gap: 16px; align-items: center; padding: 14px 0; border-top: 1px solid var(--line); margin-top: 10px; }
  .line + .line { margin-top: 0; }
  .line img { width: 64px; height: 64px; border-radius: 9px; object-fit: cover; display: block; background: var(--img); }
  .line .ti { font-size: 13px; display: -webkit-box; -webkit-line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden; }
  .line .ti:hover { color: var(--accent); }
  .lprice { text-align: right; font-variant-numeric: tabular-nums; }
  .lacts { display: flex; gap: 4px; flex-wrap: wrap; justify-content: flex-end; max-width: 210px; }
  .sumcard { background: var(--card); border-radius: 16px; padding: 22px; position: sticky; top: 88px; }
  .sumcard h3 { margin: 0; font-size: 16px; }
  .sumcard .costs { margin-top: 12px; }
  .sumcard .cta .btn { padding: 9px 12px; font-size: 13px; }

  .cta2 { display: flex; gap: 8px; margin-top: 8px; flex-wrap: wrap; }
  .qnote { font-size: 12px; color: var(--muted); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .qnote a { color: var(--accent-ink); font-weight: 600; }
  .costs .row.total .tag, .costs .row.total .muted { font-size: 11px; font-weight: 600; margin-left: 4px; vertical-align: 2px; }
  .cline { grid-template-columns: 22px 64px minmax(0, 1fr) auto 96px auto; }
  .cline.busy { opacity: .6; }
  .qty button[disabled] { opacity: .35; cursor: default; }
  .ck { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; }
  .ck input { accent-color: var(--accent); width: 17px; height: 17px; margin: 0; cursor: pointer; }
  .sumcard .ck.all { margin-top: 12px; font-size: 13px; }
  .cart .ghead { align-items: center; }
  .cart .note .btn { margin-left: 6px; }
  .account { display: inline-flex; align-items: center; margin: 0 4px; }
  .account .btn { padding: 7px 14px; }
  .orders .group { padding-bottom: 14px; }
  .oline { grid-template-columns: 64px minmax(0, 1fr) auto; }
  .ofoot { display: flex; justify-content: flex-end; align-items: center; gap: 12px; padding-top: 12px; border-top: 1px solid var(--line); }
  .ofoot .muted { margin-right: auto; font-size: 12px; }
  .ghead h3 a:hover { color: var(--accent); }
  .page-head .glabel { margin-left: auto; font-size: 12px; color: var(--muted); }
  button.catc { border: 0; font-family: inherit; cursor: pointer; font-weight: 600; }
  button.catc:hover { filter: brightness(.95); text-decoration: underline; }
  .catc.c0 { background: #e8eefc; color: #2948a3; } .catc.c1 { background: #fdeadb; color: #9a4a00; }
  .catc.c2 { background: #dff3f0; color: #0b6b62; } .catc.c3 { background: #f1e6fc; color: #6b2fa3; }
  .catc.c4 { background: #fde6ee; color: #a3264f; } .catc.c5 { background: #fff1c2; color: #6e5200; }
  .catc.c6 { background: #e4ebf0; color: #34505e; } .catc.c7 { background: #e6f2da; color: #3f6b1e; }
  .ghead .catc { font-size: 14px; padding: 4px 11px; border-radius: 8px; }
  .hint.duty { margin: 8px 0 2px; display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
  .page-head .seg { align-self: center; }
  .dutybox { margin-top: 14px; padding: 12px 14px; border-radius: 12px; background: var(--box); font-size: 12.5px; }
  .dutybox .dh { font-weight: 650; margin-bottom: 6px; }
  .dutybox .drow { display: grid; grid-template-columns: 74px minmax(0, 1fr) auto; gap: 8px; align-items: start; padding: 4px 0; }
  .dutybox .pn { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dutybox .dc { display: flex; flex-wrap: wrap; gap: 4px; }
  .dutybox .dn { color: var(--muted); margin-top: 6px; }
  .dutybox .qnote { margin-top: 6px; }
  .qnote.good { color: var(--good); font-weight: 600; }
  .plus, .sep { color: var(--muted); font-size: 11px; margin: 0 1px; }
  .why { margin: 10px 0 2px; font-size: 13px; line-height: 1.45; }
  .psub { display: flex; justify-content: space-between; gap: 12px; margin-top: 14px; padding: 7px 12px; border-radius: 9px; background: var(--box); font-size: 12.5px; }
  .psub .pname { font-weight: 650; }
  .psub .pwhat { color: var(--muted); font-variant-numeric: tabular-nums; }
  .psub + .line { border-top: 0; margin-top: 2px; }
  .cdot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 5px; vertical-align: 0; flex: none; }
  .cdot.c0 { background: #2948a3; } .cdot.c1 { background: #d9730d; } .cdot.c2 { background: #0f9488; } .cdot.c3 { background: #8b45d1; }
  .cdot.c4 { background: #d23a6e; } .cdot.c5 { background: #c9a000; } .cdot.c6 { background: #5f7d8c; } .cdot.c7 { background: #5f9a2e; }

  /* dark (the default): the same parts, dark surfaces; AliExpress red stays for buttons */
  .app.dark { color-scheme: dark;
    --bg: #111214; --card: #1b1c1f; --ink: #ececee; --ink2: #d2d3d6; --muted: #9b9ea4; --faint: #8c8f95; --line: #2d2f34;
    --accent-soft: rgba(240,6,51,.18); --accent-ink: #ff6f86; --dark: #ececee; --on-dark: #141517; --dark-hover: #fff; --search-line: #3a3d43;
    --good: #3ac476; --good-soft: rgba(58,196,118,.14); --bad: #ff6070; --bad-soft: rgba(255,96,112,.14); --choice-soft: #ffd83a;
    --warn-soft: #2e2510; --warn-ink: #f0c36a; --warn-line: #4a3a14; --top-bg: rgba(22,23,26,.92); --field: #222327; --hover: #2a2c31;
    --soft: #2a2c30; --tag-ink: #c9cbd0; --seg: #25272b; --seg-on: #3a3c42; --img: #26282c; --box: #222327; --line-strong: #4a4d54;
    --qbtn: #2a2c30; --qbtn-hover: #34373c; --btn-hover: #27292d; --ring: rgba(255,255,255,.07); --shadow: rgba(0,0,0,.45);
    --flag-bg: rgba(24,25,28,.88); --same-bg: rgba(110,150,255,.16); --same-ink: #a9c1ff; }
  .app.dark .catc.c0 { background: rgba(110,150,255,.18); color: #a9c1ff; } .app.dark .catc.c1 { background: rgba(255,154,60,.17); color: #ffbb80; }
  .app.dark .catc.c2 { background: rgba(46,196,178,.16); color: #74e0d2; } .app.dark .catc.c3 { background: rgba(176,124,240,.18); color: #d4b0ff; }
  .app.dark .catc.c4 { background: rgba(255,107,157,.17); color: #ffa3c2; } .app.dark .catc.c5 { background: rgba(229,192,46,.17); color: #f2d675; }
  .app.dark .catc.c6 { background: rgba(143,176,192,.17); color: #b3cad6; } .app.dark .catc.c7 { background: rgba(140,200,96,.17); color: #b3df92; }
  .app.dark .cdot.c0 { background: #6f95ff; } .app.dark .cdot.c1 { background: #ff9a3c; } .app.dark .cdot.c2 { background: #2ec4b2; } .app.dark .cdot.c3 { background: #b07cf0; }
  .app.dark .cdot.c4 { background: #ff6b9d; } .app.dark .cdot.c5 { background: #e5c02e; } .app.dark .cdot.c6 { background: #8fb0c0; } .app.dark .cdot.c7 { background: #8cc860; }
  .app.dark button.catc:hover { filter: brightness(1.15); }
  .app.dark .modal { background: rgba(0,0,0,.6); }

  /* modal, pill, toast */
  .modal { position: fixed; inset: 0; z-index: 20; background: rgba(15,18,25,.42); display: none; align-items: center; justify-content: center; }
  .modal.on { display: flex; }
  .dialog { background: var(--card); border-radius: 18px; width: min(560px, 92vw); padding: 24px 26px; box-shadow: 0 24px 70px rgba(0,0,0,.25); }
  .dialog h3 { margin: 0 0 8px; font-size: 18px; }
  .dialog label { display: flex; justify-content: space-between; align-items: center; gap: 18px; padding: 11px 0; border-bottom: 1px solid var(--line); }
  .dialog input[type=checkbox] { accent-color: var(--accent); width: 17px; height: 17px; }
  .dialog .num { width: 80px; }
  .pill { position: fixed; right: 18px; bottom: 18px; z-index: 999000; border: 0; border-radius: 999px; background: #ec0632; color: #fff;
    padding: 11px 18px; font: 600 13px system-ui, -apple-system, "Segoe UI", sans-serif; box-shadow: 0 6px 20px rgba(0,0,0,.22); cursor: pointer; }
  .pill:hover { filter: brightness(1.1); }
  .toast { position: fixed; left: 50%; bottom: 26px; transform: translateX(-50%); z-index: 999002; background: #16181d; color: #fff; padding: 10px 16px;
    border-radius: 10px; font: 13px system-ui, -apple-system, "Segoe UI", sans-serif; box-shadow: 0 8px 24px rgba(0,0,0,.25); max-width: 80vw; }

  @media (max-width: 1000px) {
    .layout, .item-grid, .list-grid { grid-template-columns: minmax(0, 1fr); }
    .filters, .buybox, .sumcard { position: static; max-height: none; }
    .srow { grid-template-columns: 56px minmax(0, 1fr) auto; }
    .srow .score, .srow .delta { display: none; }
    .srow .acts { grid-column: 1 / -1; justify-content: flex-start; }
    .nav .sub:not([data-act="settings"]) { display: none; }
  }
  .fbtn { display: none; }

  /* phones (iPhone: Safari + the Userscripts app) */
  @media (max-width: 640px) {
    .top { flex-wrap: wrap; height: auto; gap: 8px 6px; padding: 8px 12px 10px; padding-top: calc(8px + env(safe-area-inset-top)); }
    .brand { font-size: 15px; }
    .brand span { font-size: 12px; margin-left: 2px; }
    .search { order: 3; flex: 1 1 100%; max-width: none; height: 42px; }
    .search input { font-size: 16px; padding: 0 14px; }
    .search button { padding: 0 16px; }
    .nav { gap: 0; }
    .navbtn { padding: 7px 6px; gap: 4px; }
    .account .btn { padding: 6px 10px; }
    .nav [data-act="settings"] { font-size: 19px; min-width: 40px; min-height: 40px; justify-content: center; padding: 4px; }
    .wrap { padding: 14px 12px 50px; }
    .home { margin-top: 6vh; padding: 0 16px 40px; }
    .home h1 { font-size: 26px; }
    .home .search { height: 48px; }
    .field, .qty input, .dialog input, .dialog select { font-size: 16px; }
    .btn.sm { padding: 7px 11px; font-size: 13px; }
    .qty button, .qty.sm button { width: 36px; height: 36px; } .qty input, .qty.sm input { height: 36px; }
    /* search: filters behind a button, two columns of cards */
    .fbtn { display: inline-flex; }
    .layout .filters { display: none; }
    .layout.fopen .filters { display: flex; background: var(--card); border-radius: 14px; padding: 14px; gap: 16px; }
    .toolbar { gap: 8px; margin-bottom: 12px; }
    .toolbar .sum { font-size: 12px; flex: 1 1 100%; order: 3; }
    .toolbar .seg { margin-left: 0; max-width: 100%; overflow-x: auto; flex: 1 1 auto; }
    .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
    .info { padding: 10px; gap: 5px; }
    .total { font-size: 17px; }
    .card .acts { flex-wrap: wrap; }
    /* product */
    .item-grid { gap: 16px; }
    .gallery .main { border-radius: 12px; }
    .buybox { padding: 18px 16px; border-radius: 14px; }
    .specs { grid-template-columns: 1fr; padding: 4px 14px; }
    .srow { padding: 10px 12px; gap: 8px 12px; }
    /* list and cart rows: picture, title, then quantity and price, buttons below */
    .group { padding: 14px 14px 6px; border-radius: 14px; }
    .line:not(.cline):not(.oline) { grid-template-columns: 56px minmax(0, 1fr) auto; gap: 8px 12px; }
    .line:not(.cline):not(.oline) > :nth-child(1) { grid-row: span 2; align-self: start; }
    .line:not(.cline):not(.oline) > :nth-child(2) { grid-column: 2 / -1; }
    .line:not(.cline):not(.oline) > :nth-child(3) { grid-column: 2; justify-self: start; }
    .line:not(.cline):not(.oline) > :nth-child(4) { grid-column: 3; }
    .line:not(.cline):not(.oline) > :nth-child(5) { grid-column: 1 / -1; justify-content: flex-start; max-width: none; }
    .cline { grid-template-columns: 24px 56px minmax(0, 1fr) auto; gap: 8px 10px; }
    .cline > :nth-child(1), .cline > :nth-child(2) { grid-row: span 2; align-self: start; }
    .cline > :nth-child(3) { grid-column: 3 / -1; }
    .cline > :nth-child(4) { grid-column: 3; justify-self: start; }
    .cline > :nth-child(5) { grid-column: 4; }
    .cline > :nth-child(6) { grid-column: 1 / -1; justify-content: flex-start; max-width: none; }
    .line img { width: 56px; height: 56px; }
    .line .ti { -webkit-line-clamp: 2; }
    .oline { grid-template-columns: 56px minmax(0, 1fr) auto; gap: 10px; }
    .page-head h2 { font-size: 21px; }
    .page-head > .muted { display: none; }
    .page-head .glabel { margin-left: 0; }
    .ghead { flex-wrap: wrap; }
    .psub { flex-wrap: wrap; }
    .sumcard { padding: 16px; border-radius: 14px; }
    .dialog { padding: 18px 16px; max-height: 88vh; overflow: auto; }
    .dialog label { flex-wrap: wrap; gap: 8px 14px; }
    .pill { bottom: calc(14px + env(safe-area-inset-bottom)); right: 14px; }
    .toast { bottom: calc(20px + env(safe-area-inset-bottom)); }
  }
  `;

  // ---------------------------------------------------------------- addresses: AliExpress's own URL scheme
  // The app answers to AliExpress's real addresses (/, /w/wholesale-….html, /item/….html, /p/order/index.html) and moves
  // between them with pushState, so every address can be bookmarked, shared or reloaded. #aeh-off shows the original page.
  const OFF = '#aeh-off';
  const DOC = location.pathname + location.search; // the page the browser really loaded (pushState changes only the address bar)
  const url = {
    home: () => '/',
    list: () => '/#list',
    orders: () => '/p/order/index.html',
    search: (q) => '/w/wholesale-' + encodeURIComponent(String(q).trim().replace(/\s+/g, '-')) + '.html',
    // the product page hands pdp_ext_f from its URL to the product query; {"sku_id": …} preselects that variant (checked)
    item: (id, sku) => `/item/${id}.html` + (sku ? `?pdp_ext_f=${encodeURIComponent(JSON.stringify({ sku_id: String(sku) }))}` : ''),
    cart: () => `https://${location.host}/p/shoppingcart/index.html`,
    login: () => 'https://www.aliexpress.com/p/ug-login-page/login.html?return_url=' + encodeURIComponent(location.href.split('#')[0]),
  };
  const itemUrl = (id, skuId) => `https://${location.host}${url.item(id, skuId)}`;

  function skuFromUrl(u) {
    let ext = {};
    try { ext = JSON.parse(u.searchParams.get('pdp_ext_f') || '{}') || {}; } catch (e) { /* ignore */ }
    // AliExpress's own links carry the variant inside pdp_npi: "6@dis!EUR!3.63!…!@<trace>!<skuId>!sea!AT…"
    const npi = String(u.searchParams.get('pdp_npi') || '').split('!').find((s) => /^\d{14,}$/.test(s)) || '';
    return String(ext.sku_id || u.searchParams.get('sku_id') || u.searchParams.get('skuId') || npi || '');
  }
  /** Which view an AliExpress address belongs to; null = a page the app leaves alone (checkout, store, account …). */
  function routeFromUrl(href) {
    const u = new URL(href, location.href);
    if (u.host !== location.host || u.hash === OFF) return null;
    const p = u.pathname;
    const m = p.match(/^\/item\/(\d+)\.html/);
    if (m) return { name: 'item', id: m[1], sku: skuFromUrl(u) };
    if (/^\/w\/wholesale-|^\/wholesale/i.test(p) || u.searchParams.get('SearchText')) return { name: 'search', q: queryFromUrl(u.href), filters: filtersFromUrl(u.href) };
    if (/^\/p\/order\/index\.html/.test(p)) return { name: 'orders' };
    if (/^\/p\/shoppingcart\/index\.html/.test(p)) return { name: 'cart' };
    if (p === '/') return u.hash === '#list' ? { name: 'list' } : { name: 'home' };
    return null;
  }
  /** v0.3.0 addresses (#aeh/s/…, #aeh/i/…, #aeh/list) → the real ones. */
  function legacyUrl(hash) {
    const parts = String(hash).replace(/^#aeh\/?/, '').split('/').map((x) => { try { return decodeURIComponent(x); } catch (e) { return x; } });
    if (parts[0] === 's' && parts[1]) return url.search(parts.slice(1).join('/'));
    if (parts[0] === 'i' && /^\d+$/.test(parts[1] || '')) return url.item(parts[1], parts[2]);
    if (parts[0] === 'list') return url.list();
    return url.home();
  }
  const routeKey = (r) => r.name + ':' + (r.q || r.id || '');
  /** Signed in to AliExpress: its session cookie is there (the "remember me" cookies stay after a session ends). */
  const signedIn = () => /(?:^|;\s*)xman_us_t=/.test(document.cookie);

  /** sized(): AliExpress CDN pictures come in fixed sizes: name.jpg_350x350.jpg */
  function sized(u, n) {
    u = absImg(u);
    if (!u || !/alicdn|aliexpress-media/.test(u)) return u;
    u = u.replace(/(\.(?:jpe?g|png|webp))_\d+x\d+.*$/i, '$1');
    return /\.(jpe?g|png|webp)$/i.test(u) ? `${u}_${n}x${n}.jpg` : u;
  }

  let host, root, appEl, viewEl, bannerEl, modalEl, pillEl, toastEl;
  const app = { open: false, route: null, navs: 0, scroll: {}, qty: 1, orders: { list: null, loading: false, error: '', gen: 0 }, cart: { data: null, loading: false, error: '', gen: 0, sel: new Set() } };
  let savedOverflow = null;

  function mount() {
    host = document.createElement('div');
    host.id = 'aeh-host';
    document.documentElement.appendChild(host);
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${CSS}</style>
      <div class="app" hidden>
        <header class="top">
          <a class="brand" href="/" title="AliExpress Unshittified: the AliExpress website, fixed">AliExpress<span>unshittified</span></a>
          <form class="search" data-form="search"><input name="q" placeholder="Search products" autocomplete="off" spellcheck="false"><button type="submit">Search</button></form>
          <nav class="nav">
            <a class="navbtn" href="/#list" title="Your compare list: totals with shipping and duty">List <span class="count" hidden></span></a>
            <a class="navbtn" href="${url.cart()}" title="Your AliExpress cart, with the exact total for what you tick">Cart</a>
            <a class="navbtn" href="/p/order/index.html">Orders</a>
            <span class="account"></span>
            <button class="navbtn sub" data-act="settings" title="Settings">⚙</button>
            <button class="navbtn sub" data-act="original" title="Show this page on the normal AliExpress site">Original site</button>
          </nav>
        </header>
        <div class="banner" hidden></div>
        <main class="view"></main>
        <div class="modal"></div>
      </div>
      <button class="pill" data-act="open" hidden title="Show this page in AliExpress Unshittified">Unshittify</button>
      <div class="toast" hidden></div>`;
    appEl = root.querySelector('.app');
    applyTheme();
    if (W.matchMedia) W.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (settings.theme === 'system') applyTheme(); });
    viewEl = root.querySelector('.view');
    bannerEl = root.querySelector('.banner');
    modalEl = root.querySelector('.modal');
    pillEl = root.querySelector('.pill');
    toastEl = root.querySelector('.toast');
    root.addEventListener('click', onClick);
    root.addEventListener('submit', onSubmit);
    root.addEventListener('input', onInput);
    root.addEventListener('change', onChange);
    // keep AliExpress's own keyboard shortcuts out of our inputs
    ['keydown', 'keyup', 'keypress'].forEach((t) => host.addEventListener(t, (e) => e.stopPropagation()));
  }

  /** Dark is the default; Light, or follow the phone's / computer's setting, in Settings. */
  function applyTheme() {
    if (!appEl) return;
    const dark = settings.theme === 'system' ? !!(W.matchMedia && W.matchMedia('(prefers-color-scheme: dark)').matches) : settings.theme !== 'light';
    appEl.classList.toggle('dark', dark);
  }

  function renderAccount() {
    const el = root && root.querySelector('.top .account');
    if (!el) return;
    const html = signedIn()
      ? '<span class="navbtn sub" title="Signed in to AliExpress">● Signed in</span>'
      : `<a class="btn sm primary" href="${esc(url.login())}" title="Sign in on AliExpress's own sign-in page">Sign in</a>`;
    if (el._html !== html) { el.innerHTML = html; el._html = html; }
  }

  let lockEl = null;
  function lockScroll(on) {
    const s = document.documentElement.style;
    if (on && savedOverflow === null) { savedOverflow = s.overflow; s.overflow = 'hidden'; }
    if (!on && savedOverflow !== null) { s.overflow = savedOverflow; savedOverflow = null; }
    // Phones widen the layout viewport to the page's width (AliExpress's page is 1280 px wide even on its mobile site), and
    // the app is position: fixed, so it would be 1280 px wide too. Clip the page underneath to the screen while the app is open.
    // (Clipping, not hiding: AliExpress's slider check lives in the page and must stay visible.)
    if (on && !lockEl) {
      lockEl = document.createElement('style');
      lockEl.id = 'aeh-lock';
      lockEl.textContent = 'html, body { min-width: 0 !important; max-width: 100vw !important; overflow: hidden !important; }';
      (document.head || document.documentElement).appendChild(lockEl);
    }
    if (!on && lockEl) { lockEl.remove(); lockEl = null; }
  }
  /** Phones: render the app at the device's width even when AliExpress served its desktop page ("Request Desktop Website"). */
  function phoneViewport() {
    if (!(navigator.maxTouchPoints > 0) || !document.head) return;
    let m = document.querySelector('meta[name=viewport]');
    if (!m) { m = document.createElement('meta'); m.name = 'viewport'; document.head.appendChild(m); }
    if (!/device-width/.test(m.content || '')) m.content = 'width=device-width, initial-scale=1';
  }
  function openApp(r) {
    phoneViewport();
    app.open = true;
    appEl.hidden = false;
    pillEl.hidden = true;
    lockScroll(true);
    route(r);
  }
  function closeApp() {
    app.open = false;
    appEl.hidden = true;
    pillEl.hidden = false;
    lockScroll(false);
  }
  /** Leave for the same page on the normal site (#aeh-off keeps the clean view from taking over there). */
  function goOriginal() {
    const r = app.route || {};
    let target = location.pathname + location.search;
    if (r.name === 'item') target = url.item(r.id, st.same.P && st.same.P.id === r.id ? st.same.skuId : r.sku);
    else if (r.name === 'search' && st.search.query) target = url.search(st.search.query);
    else if (r.name === 'home' || r.name === 'list') target = '/';
    if (target === DOC) { location.hash = OFF; return; } // the page underneath already is that page
    history.replaceState(null, '', target + OFF);
    location.reload();
  }

  /** In-app navigation: change the address with pushState, then show the view. */
  function nav(href, replace, r0) {
    const u = new URL(href, location.href);
    const r = r0 || routeFromUrl(u.href);
    if (!r) { location.href = u.href; return; }
    if (app.route) app.scroll[routeKey(app.route)] = appEl.scrollTop;
    const path = u.pathname + u.search + u.hash;
    if (replace) history.replaceState({ aeh: r }, '', path);
    else { history.pushState({ aeh: r }, '', path); app.navs++; }
    if (!app.open) openApp(r);
    else route(r);
  }
  /** Back / forward, and hash changes typed into the address bar. */
  function onPop() {
    if (location.hash === OFF) { closeApp(); return; }
    const s = history.state && history.state.aeh;
    const r = s || routeFromUrl(location.href);
    if (!r) { closeApp(); return; } // back on the non-AliExpress-clean page the app was opened from
    if (!app.open) openApp(r);
    else route(r);
  }
  /** Same-site links inside the app that lead to a view are handled without a page load. */
  function onLink(e, a) {
    if (a.target === '_blank' || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false;
    const u = new URL(a.getAttribute('href'), location.href);
    if (!routeFromUrl(u.href)) return false;
    e.preventDefault();
    nav(u.href);
    return true;
  }

  function route(r) {
    if (app.route) app.scroll[routeKey(app.route)] = appEl.scrollTop;
    app.route = r;
    closeModal();
    const S = st.search;
    const T = st.same;
    const q = root.querySelector('.top input[name=q]');
    if (q) q.value = r.name === 'search' ? r.q || '' : q.value;
    if (r.name === 'search') {
      if (r.q && (r.q !== S.query || (!S.items.length && !S.loading))) {
        if (r.q !== S.query) { S.filters = r.filters || {}; S.cat = ''; S.offtopic = false; }
        S.query = r.q;
        rememberQuery(r.q);
        runSearch();
      }
    } else if (r.name === 'item') {
      if (!T.P || T.P.id !== r.id || T.error) { app.qty = 1; startSame(r.id, r.sku, null); }
      else if (r.sku && r.sku !== T.skuId && T.P.skus.some((s) => s.id === r.sku)) selectSku(r.sku, true);
    } else if (r.name === 'cart') {
      loadCart(); // always fresh: the cart can change on AliExpress's own pages and apps
    } else if (r.name === 'orders') {
      if (!app.orders.list && !app.orders.loading) loadOrders();
    }
    renderView();
    const y = app.scroll[routeKey(r)] || 0;
    requestAnimationFrame(() => { appEl.scrollTop = y; });
  }

  function rememberQuery(q) {
    const recent = store.get('recent', []).filter((x) => x.toLowerCase() !== q.toLowerCase());
    recent.unshift(q);
    store.set('recent', recent.slice(0, 8));
  }

  // ---------------------------------------------------------------- rendering
  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; update(); });
  }
  function renderBody() { scheduleRender(); }
  function renderStatus() { renderBanner(); }

  function update() {
    renderBanner();
    renderLauncher();
    if (!app.open || !app.route) return;
    const n = app.route.name;
    if (n === 'search') updateSearch();
    else if (n === 'item') {
      const T = st.same;
      if (!T.P || viewEl.dataset.item !== T.P.id) renderItem();
      else { renderSame(); refreshSameInfo(); renderBuyCosts(); }
    } else if (n === 'list') renderList();
    else if (n === 'orders') renderOrders();
    else if (n === 'cart') renderCart();
  }

  function renderView() {
    const n = app.route.name;
    viewEl.dataset.view = n;
    viewEl.dataset.item = '';
    if (n === 'search') renderSearch();
    else if (n === 'item') renderItem();
    else if (n === 'list') renderList();
    else if (n === 'orders') renderOrders();
    else if (n === 'cart') renderCart();
    else renderHome();
    renderBanner();
    renderLauncher();
  }

  function renderBanner() {
    if (!bannerEl) return;
    let html = '';
    if (st.captcha) html = '⚠ AliExpress wants its quick slider check – it is shown on top of this page. Solve it and loading continues by itself.';
    else if (st.pause) html = `⚠ AliExpress paused the requests (${esc(st.pause.slice(0, 80))}). <button class="btn sm" data-act="resume">Resume</button>`;
    else if (location.host !== LOCAL_HOST && !(W.lib && W.lib.mtop)) {
      html = `Prices and shipping load only on ${esc(LOCAL_HOST)}. <a href="https://${esc(LOCAL_HOST)}${esc(location.pathname + location.search)}">Open there</a>`;
    }
    bannerEl.innerHTML = html;
    bannerEl.hidden = !html;
  }

  function renderLauncher() {
    if (!root) return;
    const n = basket.reduce((a, l) => a + l.qty, 0);
    const c = root.querySelector('.top .count');
    if (c) { c.textContent = n; c.hidden = !n; }
    if (pillEl) pillEl.textContent = 'Unshittify' + (n ? ` · list ${n}` : '');
    renderAccount();
  }

  let toastTimer;
  function toast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2600);
  }

  /** Keyed list update: keeps each item's element (and its loaded picture), rewrites only parts that changed, reorders in place. */
  function reconcile(container, rows, keyOf, shell, parts) {
    const map = container._map || (container._map = new Map());
    const keep = new Set();
    let i = 0;
    for (const r of rows) {
      const k = keyOf(r);
      keep.add(k);
      let el = map.get(k);
      if (!el) { el = shell(r); el._base = el.className; map.set(k, el); }
      const p = parts(r);
      for (const [sel, html] of Object.entries(p.html)) {
        if (el['_' + sel] !== html) { const t = el.querySelector(sel); if (t) t.innerHTML = html; el['_' + sel] = html; }
      }
      if (p.href) el.querySelectorAll('a.lnk').forEach((a) => { if (a.getAttribute('href') !== p.href) a.setAttribute('href', p.href); });
      const cls = el._base + (p.dim ? ' dim' : '') + (p.cls ? ' ' + p.cls : '');
      if (el.className !== cls) el.className = cls;
      if (container.children[i] !== el) container.insertBefore(el, container.children[i] || null);
      i++;
    }
    for (const [k, el] of map) if (!keep.has(k)) { el.remove(); map.delete(k); }
  }

  const segHtml = (k, cur, opts) => `<div class="seg">${opts.map(([v, label]) => `<button data-act="set" data-k="${k}" data-v="${v}" class="${String(cur) === v ? 'on' : ''}">${label}</button>`).join('')}</div>`;
  const checkHtml = (name, on, label) => `<label class="check"><input type="checkbox" name="${name}"${on ? ' checked' : ''}> ${label}</label>`;

  function totalHtml(r) {
    if (r.unavailable) return '<span class="muted" style="font-size:14px">Not available</span>';
    if (r.noVariant) return '<span class="muted" style="font-size:14px">No matching variant</span>';
    if (r.total != null) return money(r.total);
    if (r.prelim && r.lb != null) return `<span class="pre" title="${r.ship == null ? 'At least: shipping not known yet' : 'Estimate from the search result'}">${r.ship == null ? '≥' : '≈'}</span>${money(r.lb)}`;
    return '–';
  }
  function breakdownHtml(r) {
    if (r.unavailable) return esc(String(r.unavailable).slice(0, 60));
    if (r.noVariant) return r.pr ? `variants ${money(r.pr.min)}–${money(r.pr.max)}` : '';
    const ship = r.ship == null ? 'shipping ?' : r.ship === 0 ? 'free shipping' : `ship ${money(r.ship)}`;
    const duty = r.duty ? `import ≈ ${money(r.duty)}` : 'no import charges';
    return `${r.prelim ? 'from ' : ''}${money(r.price)} · ${ship} · ${duty}`;
  }
  function flagsHtml(r, cls = 'flag') {
    const it = r.it;
    const P = r.P;
    const f = [];
    if ((P && P.ship && P.ship.choice) || it.choice) f.push(`<span class="${cls} choice">Choice</span>`);
    if (r.eu) f.push(`<span class="${cls} eu" title="Ships from a warehouse inside the EU: no import charges">EU warehouse</span>`);
    if (it.ad) f.push(`<span class="${cls} ad">Ad</span>`);
    return f.join('');
  }
  function tagsHtml(r) {
    const it = r.it;
    const P = r.P;
    const b = [];
    if (r.from && !r.eu && r.from !== 'CN') b.push(`<span class="tag">from ${esc(r.from)}</span>`);
    if (it.low30 != null && it.price != null) {
      b.push(it.price <= it.low30 + 0.005
        ? '<span class="tag good" title="Lowest price in the last 30 days">30-day low</span>'
        : `<span class="tag" title="Lowest price in the last 30 days">30-day low ${money(it.low30)}</span>`);
    }
    // AliExpress's label "3+ kaufen, Einfuhrabgaben sparen". Checked at checkout 12-04: import charges are once per category
    // and parcel, so Choice items of the same category share one charge (AliExpress's "import charge reduction").
    if (it.threePlus) b.push(`<span class="tag good" title="AliExpress’s label “buy 3+, save import charges”. Import charges are about ${esc(money(settings.duty))} once per category in each parcel: Choice items of the same category in one order share one charge, other categories pay their own. The list shows how yours add up.">3+ saves import charges</span>`);
    if (it.pack && it.pack.n > 1) b.push(`<span class="tag" title="${esc(it.pack.text)}">${it.pack.n}-pack · ${money(it.pack.each)} each</span>`);
    if (it.bulk) b.push(`<span class="tag">${esc(it.bulk)}</span>`);
    if (r.pr && r.pr.bait) b.push('<span class="tag bad" title="The cheapest variant is far below the typical one – often an accessory or a single piece">bait price?</span>');
    if (P && P.shipFromVariant) b.push('<span class="tag" title="Ship-from is a variant; shipping shown is for the default">ship-from varies</span>');
    return b.join('');
  }
  function actsHtml(r, sku, ctx) {
    if (r.unavailable) return '';
    const a = [`<button class="btn sm" data-act="add" data-ctx="${ctx}" data-id="${esc(r.it.id)}" data-sku="${esc(sku)}">+ List</button>`];
    if (r.prelim && !r.loading) a.push(`<button class="btn sm ghost" data-act="details" data-id="${esc(r.it.id)}" title="Load real shipping and variant prices">${r.failed ? 'Retry' : 'Check price'}</button>`);
    return a.join('');
  }

  // ---------------------------------------------------------------- home
  function renderHome() {
    const recent = store.get('recent', []);
    const n = basket.reduce((a, l) => a + l.qty, 0);
    viewEl.innerHTML = `<div class="home">
      <h1>What are you looking for?</h1>
      <p>Every price includes shipping to ${esc(REGION)} and the import charges. Product page, list and cart show AliExpress’s exact checkout price, and the same product from other sellers is one click away.</p>
      <form class="search" data-form="search"><input name="q" placeholder="e.g. usb c cable 2m" autocomplete="off" spellcheck="false"><button type="submit">Search</button></form>
      ${recent.length ? `<div class="recent">${recent.map((q) => `<a href="${esc(url.search(q))}">${esc(q)}</a>`).join('')}</div>` : ''}
      ${n ? `<a class="homelist" href="/#list">Your list: <b>${n}</b> item${n > 1 ? 's' : ''} · about ${money(basketSummary().total)}</a>` : ''}
    </div>`;
    const inp = viewEl.querySelector('input[name=q]');
    if (inp) setTimeout(() => inp.focus(), 0);
  }

  // ---------------------------------------------------------------- search
  /**
   * AliExpress pads a search with few real matches with other listings, unmarked and after its matches ("pinecil 2",
   * 12-04: 4 Pinecils, then connectors and switches – sorted by total those came first). A search word that only some
   * titles contain, as a block at the top of AliExpress's own order, marks the matches: they come first, the rest in a
   * section below ("wago 221": the rest are partly no-name lever connectors, so they stay visible). Words found all over
   * the list ("usb", "lötkolben"), or not at all (an English word among German titles), don't count.
   */
  const normText = (s) => String(s || '').toLowerCase().replace(/ß/g, 'ss').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ');
  function searchTopic(S) {
    const key = S.query + '|' + S.items.length;
    if (S.topic && S.topic.key === key) return S.topic;
    const titles = S.items.map((it) => ' ' + normText(it.title) + ' ');
    const N = titles.length;
    const words = [];
    for (const w of new Set(normText(S.query).trim().split(' '))) {
      if (w.length < 3 || /^\d+$/.test(w)) continue;
      const hits = [];
      titles.forEach((t, i) => { if (t.includes(w)) hits.push(i); });
      const n = hits.length;
      // AliExpress's first results, with room for ads in between; the matches must be a block there with a long tail after
      const head = n + Math.ceil(n / 2) + 2;
      if (n < 2 || head > N * 0.6) continue;
      if (hits.filter((i) => i < head).length >= n * 0.75) words.push(w);
    }
    const on = new Set(S.items.filter((it, i) => words.every((w) => titles[i].includes(w))).map((it) => it.id));
    S.topic = { key, words, on };
    return S.topic;
  }
  function searchRows() {
    const S = st.search;
    const hidden = { ads: 0, filtered: 0 };
    const T = searchTopic(S);
    const split = !S.offtopic && T.words.length > 0; // matches first, the rest in their own section
    const rows = S.items.map((it) => rowFor(it, S.variant, S.basis)).filter((r) => {
      const it = r.it;
      const cat = (r.P && r.P.cat) || it.cat;
      r.off = split && !T.on.has(it.id);
      if (settings.hideAds && it.ad) { hidden.ads++; return false; }
      if (S.cat && cat !== S.cat) { hidden.filtered++; return false; }
      if (S.choice && !((r.P && r.P.ship && r.P.ship.choice) || it.choice)) { hidden.filtered++; return false; }
      if (S.eu && !r.eu) { hidden.filtered++; return false; }
      if (S.free && r.ship !== 0) { hidden.filtered++; return false; }
      const k = rowKey(r);
      if (S.maxTotal && k != null && k > S.maxTotal) { hidden.filtered++; return false; }
      const rating = (r.P && r.P.rating) || it.rating || 0;
      if (S.minRating && rating < S.minRating) { hidden.filtered++; return false; }
      return true;
    });
    return { rows, hidden };
  }

  /** The search's categories, most listings first; their order gives the colours (searchCatIx). */
  let searchCatIx = new Map();
  function searchCatCounts() {
    const counts = {};
    st.search.items.forEach((it) => {
      if (settings.hideAds && it.ad) return;
      const P = cached(it.id);
      const c = (P && P.cat) || it.cat;
      if (c) counts[c] = (counts[c] || 0) + 1;
    });
    const list = Object.entries(counts).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    // categories of one customs group (learned at checkout) share a colour and sort together
    const per = {};
    list.forEach(([id, n]) => { per[tg(id)] = (per[tg(id)] || 0) + n; });
    const groups = Object.keys(per).sort((a, b) => per[b] - per[a] || (a < b ? -1 : 1));
    searchCatIx = new Map(list.map(([id]) => [id, groups.indexOf(tg(id))]));
    return list;
  }
  const catDot = (id) => (searchCatIx.has(id) ? `<i class="cdot c${searchCatIx.get(id) % 8}"></i>` : '');

  function sortRows(rows, mode) {
    const big = 1e9;
    const total = (r) => { const k = rowKey(r); return k != null ? k : big; };
    if (mode === 'cat') { // categories together (largest first), cheapest total first inside each
      const rank = (r) => { const c = (r.P && r.P.cat) || r.it.cat; return searchCatIx.has(c) ? searchCatIx.get(c) : big; };
      return rows.sort((a, b) => rank(a) - rank(b) || total(a) - total(b) || a.it.idx - b.it.idx);
    }
    const by = {
      total,
      price: (r) => (r.price != null && !r.noVariant && !r.unavailable ? r.price : big),
      orig: (r) => r.it.idx,
      sold: (r) => -(r.it.soldN || 0),
      rating: (r) => -((r.P && r.P.rating) || r.it.rating || 0),
    }[mode] || ((r) => r.it.idx);
    return rows.sort((a, b) => by(a) - by(b) || a.it.idx - b.it.idx);
  }

  function renderSearch() {
    const S = st.search;
    viewEl.innerHTML = `<div class="wrap"><div class="layout">
      <aside class="filters">
        <div class="fgroup"><h4>I need</h4><input class="field" name="variant" value="${esc(S.variant)}" placeholder="e.g. 1m, 2pcs, 60W" autocomplete="off">
          <div class="hint">Prices every listing for that variant. Sizes must match exactly.</div></div>
        <div class="fgroup"><h4>Price of</h4>${segHtml('basis', S.basis, [['min', 'Cheapest variant'], ['median', 'Typical variant']])}</div>
        <div class="fgroup"><h4>Show</h4>
          ${checkHtml('hideAds', settings.hideAds, 'Hide ads')}
          ${checkHtml('choice', S.choice, 'Choice only')}
          ${checkHtml('free', S.free, 'Free shipping')}
          ${checkHtml('eu', S.eu, 'No import charges (EU warehouse)')}
        </div>
        <div class="fgroup"><h4>Max total</h4><input class="field" type="number" min="0" step="1" name="maxTotal" value="${S.maxTotal || ''}" placeholder="any amount"></div>
        <div class="fgroup"><h4>Rating</h4>${segHtml('minRating', String(S.minRating), [['0', 'Any'], ['4', '4+'], ['4.5', '4.5+'], ['4.8', '4.8+']])}</div>
        <div class="fgroup"><h4>Category</h4><div class="cats"></div>
          <div class="hint">Import charges (about ${money(settings.duty)}) are once per category in each parcel: Choice items of the same category share one, other stores ship their own parcel. Sort by Category to see them together.</div></div>
      </aside>
      <section>
        <div class="toolbar"><button class="btn sm fbtn" data-act="filters">Filters</button><div class="sum"></div>${segHtml('sort', S.sort, [['total', 'Total'], ['price', 'Price'], ['cat', 'Category'], ['sold', 'Orders'], ['rating', 'Rating'], ['orig', 'Relevance']])}</div>
        <div class="grid"></div>
        <div class="offhead" hidden></div>
        <div class="grid more"></div>
        <div class="foot"></div>
      </section>
    </div></div>`;
    updateSearch();
  }

  function updateSearch() {
    if (viewEl.dataset.view !== 'search') return;
    const S = st.search;
    const sum = viewEl.querySelector('.toolbar .sum');
    const grid = viewEl.querySelector('.grid');
    const grid2 = viewEl.querySelector('.grid.more');
    const offhead = viewEl.querySelector('.offhead');
    const foot = viewEl.querySelector('.foot');
    if (!sum || !grid) return;
    if (S.error || !S.items.length) {
      grid.innerHTML = '';
      grid._map = null;
      if (grid2) { grid2.innerHTML = ''; grid2._map = null; }
      if (offhead) offhead.hidden = true;
      sum.innerHTML = '';
      foot.innerHTML = `<div class="empty">${S.error ? esc(S.error) : S.loading ? '<span class="spin"></span>&nbsp; Searching…' : S.query ? 'Nothing found.' : 'Type what you need above.'}</div>`;
      renderCats();
      return;
    }
    const { rows, hidden } = searchRows();
    searchCatCounts();
    // the matches, sorted; then the listings AliExpress added that don't mention the search word (searchTopic)
    const main = sortRows(rows.filter((r) => !r.off), S.sort);
    const rest = sortRows(rows.filter((r) => r.off), S.sort);
    reconcile(grid, main, (r) => r.it.id, cardShell, cardParts);
    if (grid2) reconcile(grid2, rest, (r) => r.it.id, cardShell, cardParts);
    const checked = rows.filter((r) => !r.prelim).length;
    const T = searchTopic(S);
    const words = T.words.map((w) => `“${esc(w)}”`).join(' + ');
    if (offhead) {
      const html = rest.length ? `<h3>${rest.length} more that don’t mention ${words}</h3>
        <span class="muted">AliExpress adds these when it has few listings that match. Many are unrelated, some are the same kind of product under another name.</span>
        <button class="btn ghost sm" data-act="offtopic" title="One list for everything, in the order you chose">Mix them in</button>` : '';
      if (offhead._html !== html) { offhead.innerHTML = html; offhead._html = html; }
      offhead.hidden = !rest.length;
    }
    const off = rest.length ? `<span>· ${main.length} with ${words} first</span>`
      : S.offtopic && T.words.length ? `<button class="btn ghost sm" data-act="offtopic" title="Listings that mention ${words} first, the others below">${words} first</button>` : '';
    sum.innerHTML = `<span><b>${rows.length}</b> shown · ${S.total.toLocaleString()} found for “${esc(S.query)}”</span>
      ${off}${hidden.ads ? `<span>· ${hidden.ads} ads hidden</span>` : ''}${hidden.filtered ? `<span>· ${hidden.filtered} filtered out</span>` : ''}
      <span>· ${S.driving ? '<span class="spin"></span> checking prices' : `${checked} prices checked`}</span>
      <button class="btn ghost sm" data-act="more-details" title="Load real shipping and variant prices for the next listings">Check 10 more</button>`;
    foot.innerHTML = `<div class="loadmore">${S.loading ? '<span class="spin"></span>' : S.items.length < S.total ? '<button class="btn" data-act="more-results">More results</button>' : ''}</div>
      <div class="note center">≈ estimate from the search result · ≥ shipping not known yet · plain = checked price. Totals include ≈ ${money(settings.duty)} import charges outside EU warehouses (what one item costs ordered alone; same-category Choice items in one order share it). The product page shows AliExpress’s exact checkout price.</div>`;
    renderCats();
  }

  function renderCats() {
    const box = viewEl.querySelector('.cats');
    if (!box) return;
    const S = st.search;
    const html = `<button data-act="cat" data-v="" class="${S.cat ? '' : 'on'}"><span>All</span></button>` +
      searchCatCounts().slice(0, 14)
        .map(([id, n]) => `<button data-act="cat" data-v="${esc(id)}" class="${S.cat === id ? 'on' : ''}" title="AliExpress category #${esc(id)}"><span>${catDot(id)}${esc(catName(id))}</span><small>${n}</small></button>`).join('');
    if (box._html !== html) { box.innerHTML = html; box._html = html; }
  }

  function cardShell(r) {
    const el = document.createElement('article');
    el.className = 'card';
    const it = r.it;
    el.innerHTML = `<a class="ph lnk" href="${url.item(it.id, '')}"><img loading="lazy" alt="" src="${esc(sized(it.img || (r.P && r.P.img), 350))}"><div class="flags"></div></a><div class="info"></div>`;
    return el;
  }
  function cardParts(r) {
    const it = r.it;
    const P = r.P;
    const S = st.search;
    const sku = r.pr && r.pr.sku ? r.pr.sku.id : '';
    const link = url.item(it.id, sku);
    const title = it.title || (P && P.title) || '';
    const vtext = r.pr && r.pr.sku && r.pr.sku.text && (S.variant || S.basis === 'median') ? r.pr.sku.text : '';
    const meta = [];
    const rating = (P && P.rating) || it.rating;
    if (rating) meta.push(`★ ${rating}`);
    if (it.sold) meta.push(esc(it.sold));
    const cat = (P && P.cat) || it.cat;
    if (cat) meta.push(catDot(cat) + esc(catName(cat)));
    if (r.loading) meta.push('<span class="spin"></span> checking');
    else if (r.failed) meta.push(`<span class="bad" title="${esc(r.failed)}">check failed</span>`);
    const info = `<a class="t lnk" href="${link}" title="${esc(title)}">${esc(title)}</a>
      <div class="total">${totalHtml(r)}</div>
      <div class="break">${breakdownHtml(r)}</div>
      ${vtext ? `<div class="vt">${esc(vtext)}${r.pr.unsure ? ' <span class="tag bad" title="Variant match not certain – check the listing">?</span>' : ''}</div>` : ''}
      <div class="tags">${tagsHtml(r)}</div>
      <div class="meta">${meta.map((x) => `<span>${x}</span>`).join('')}</div>
      <div class="acts">${actsHtml(r, sku, 'search')}</div>`;
    return { html: { '.flags': flagsHtml(r), '.info': info }, href: link, dim: !!(r.unavailable || r.noVariant) };
  }

  /** "+ List" from a card: loads the listing first if needed and picks the variant that matches. */
  async function addFromCard(id, sku, ctx) {
    let P = cached(id);
    if (!P) {
      toast('Checking the listing…');
      try { P = await getProduct(id, 'manual'); } catch (e) { toast('Could not load the listing: ' + String((e && e.message) || e).slice(0, 60)); return; }
    }
    if (P.unavailable) { toast('Not available for ' + REGION); return; }
    if (!sku) {
      const pr = ctx === 'same' ? pricing(P, st.same.filter, 'min') : pricing(P, st.search.variant, st.search.basis);
      sku = pr && pr.sku ? pr.sku.id : '';
    }
    if (!sku) { toast('No matching variant in this listing'); return; }
    addToBasket(id, sku);
    scheduleRender();
  }

  // ---------------------------------------------------------------- product
  function renderItem() {
    const T = st.same;
    const r = app.route;
    const back = '<button class="back" data-act="back">← Back</button>';
    if (!T.P || T.P.id !== r.id) {
      viewEl.dataset.item = '';
      viewEl.innerHTML = `<div class="wrap">${back}<div class="empty">${T.error ? esc(T.error) : '<span class="spin"></span>&nbsp; Loading product…'}</div></div>`;
      return;
    }
    const P = T.P;
    viewEl.dataset.item = P.id;
    const sku = P.skus.find((s) => s.id === T.skuId);
    const vImg = sku && variantImg(P, sku);
    const imgs = (P.images && P.images.length ? P.images : [P.img]).filter(Boolean);
    viewEl.innerHTML = `<div class="wrap">${back}
      <div class="item-grid">
        <div class="gallery">
          <div class="main"><img alt="" src="${esc(sized(vImg || imgs[0], 640))}"></div>
          <div class="thumbs">${imgs.map((u, i) => `<button data-act="img" data-src="${esc(sized(u, 640))}" class="${i || vImg ? '' : 'on'}"><img alt="" loading="lazy" src="${esc(sized(u, 120))}"></button>`).join('')}</div>
        </div>
        <div class="buybox"></div>
      </div>
      <section class="block">
        <div class="sec-head"><h2>Same product, other sellers</h2><span class="muted sameinfo"></span>
          <div class="ctl">
            <label class="muted" title="Words and sizes a matching variant must have, e.g. 1m, 2pcs, 60W. Sizes must match exactly; words only break ties.">Match on <input class="field inline" name="filter" value="${esc(T.filter)}" autocomplete="off"></label>
            <select class="field inline" name="minScore" title="Minimum image similarity">${[0.7, 0.75, 0.8, 0.85, 0.9].map((v) => `<option value="${v}"${settings.minScore === v ? ' selected' : ''}>≥ ${Math.round(v * 100)}% similar</option>`).join('')}</select>
            <button class="btn sm" data-act="same-more" title="Check real prices for more of the listings below">Check ${settings.matchCount} more</button>
            <button class="btn sm ghost" data-act="same-cands" title="Fetch more image-search results">More similar</button>
          </div></div>
        <div class="rows same-rows"></div>
        <div class="note">Found by photo. Same photo or high similarity does not prove the same product – compare title, specs and reviews before you buy.</div>
      </section>
      ${P.specs && P.specs.length ? `<section class="block"><div class="sec-head"><h2>Specifications</h2></div>
        <dl class="specs">${P.specs.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl></section>` : ''}
    </div>`;
    renderBuybox();
    renderSame();
    refreshSameInfo();
  }

  function variantImg(P, sku) {
    for (const p of P.props || []) for (const v of p.values) if (v.img && (sku.path || []).includes(p.id + ':' + v.id)) return v.img;
    return '';
  }
  /** The salable variant that has value `key` and keeps as much of the current selection as possible (cheapest on ties). */
  function bestSkuWith(P, sel, key) {
    let best = null;
    let bestScore = -1;
    for (const s of P.skus) {
      if (s.ok === false || !(s.path || []).includes(key)) continue;
      const score = s.path.filter((k) => sel.has(k)).length;
      if (score > bestScore || (score === bestScore && s.price < best.price)) { best = s; bestScore = score; }
    }
    return best;
  }
  function selectSku(id, fromRoute) {
    const T = st.same;
    const P = T.P;
    const s = P && P.skus.find((x) => x.id === id);
    if (!s) return;
    T.skuId = id;
    T.filter = s.text || '';
    if (app.route && app.route.name === 'item') app.route.sku = id;
    const f = viewEl.querySelector('input[name=filter]');
    if (f) f.value = T.filter;
    if (!fromRoute) history.replaceState({ aeh: Object.assign({}, app.route) }, '', url.item(P.id, id));
    const img = variantImg(P, s);
    const m = viewEl.querySelector('.gallery .main img');
    if (img && m) { m.src = sized(img, 640); viewEl.querySelectorAll('.thumbs button').forEach((b) => b.classList.remove('on')); }
    renderBuybox();
    renderSame();
    redriveSameSoon();
  }

  function renderBuybox() {
    const T = st.same;
    const P = T.P;
    const box = viewEl.querySelector('.buybox');
    if (!box || !P) return;
    const sku = P.skus.find((s) => s.id === T.skuId) || P.skus[0];
    const sel = new Set((sku && sku.path) || []);
    const qty = app.qty || 1;
    let variants = '';
    if (P.props && P.props.length) {
      variants = P.props.map((p) => {
        const cur = p.values.find((v) => sel.has(p.id + ':' + v.id));
        return `<div class="vgroup"><div class="vlabel">${esc(p.name)}: <b>${esc(cur ? cur.name : '–')}</b></div><div class="chips">${p.values.map((v) => {
          const key = p.id + ':' + v.id;
          const alt = bestSkuWith(P, sel, key);
          const cls = sel.has(key) ? 'on' : alt ? '' : 'na';
          return `<button class="chip ${cls}" data-act="chip" data-k="${esc(key)}" title="${esc(v.name)}${alt ? ' – ' + money(alt.price) : ' – sold out'}">${v.img ? `<img alt="" src="${esc(sized(v.img, 120))}">` : ''}${esc(v.name)}</button>`;
        }).join('')}</div></div>`;
      }).join('');
    } else if (P.skus.length > 1) {
      variants = `<div class="vgroup"><div class="vlabel">Variant</div><select class="field" name="skuSel">${P.skus.map((s) => `<option value="${esc(s.id)}"${sku && s.id === sku.id ? ' selected' : ''}>${esc(s.text || s.id)} – ${money(s.price)}</option>`).join('')}</select></div>`;
    }
    const sh = P.ship;
    const eu = !!(sh && isEU(sh.from));
    const goods = sku ? sku.price * qty : null;
    let ship = shipFee(P);
    const overThr = !!(sh && sh.choice && sh.threshold && goods != null && goods >= sh.threshold);
    if (overThr) ship = 0;
    const duty = eu ? 0 : settings.duty;
    const total = goods != null && ship != null ? goods + ship + duty : null;
    const meta = [];
    if (P.storeName) meta.push(esc(P.storeName));
    if (P.rating) meta.push(`★ ${P.rating}${P.reviews ? ` · ${Math.round(P.reviews).toLocaleString()} reviews` : ''}`);
    if (P.cat) meta.push(esc(catName(P.cat)));
    const tags = [];
    if (sh && sh.choice) tags.push('<span class="tag choice">Choice</span>');
    if (eu) tags.push(`<span class="tag eu">ships from ${esc(sh.from)} · no import charges</span>`);
    else if (sh && sh.from) tags.push(`<span class="tag">ships from ${esc(sh.fromName || sh.from)}</span>`);
    const pr = pricing(P, '', 'min');
    if (pr && pr.bait) tags.push('<span class="tag bad" title="The cheapest variant is far below the typical one">bait price?</span>');
    const shipLabel = sh ? [sh.provider, sh.dmax ? `${sh.dmin || '?'}–${sh.dmax} days` : ''].filter(Boolean).join(' · ') : '';
    T.est = {
      buy: sku && sh ? { orderFrom: 'BUY_NOW', items: [buyItem(P, sku, qty)] } : null,
      rows: [
        [`Item${qty > 1 && sku ? ` · ${qty} × ${money(sku.price)}` : ''}`, money(goods)],
        [`Shipping${shipLabel ? ` · ${esc(shipLabel)}` : ''}`, !sh ? `not to ${esc(REGION)}` : ship === 0 ? 'free' : money(ship)],
        [`Import charges${eu ? '' : ' · estimate'}`, eu ? 'none' : money(duty), eu ? '' : `About ${money(settings.duty)} for this item ordered alone outside EU warehouses (Settings); with other items of the same category in the same parcel it is charged only once. The exact figure comes from AliExpress’s checkout.`],
      ],
      total,
      shipNote: shipLabel,
    };
    box.innerHTML = `
      <h1>${esc(P.title)}</h1>
      <div class="bmeta">${meta.map((x) => `<span>${x}</span>`).join('')}</div>
      <div class="tags">${tags.join('')}</div>
      ${variants}
      <div class="vgroup"><div class="vlabel">Quantity</div><div class="qty"><button data-act="qty" data-d="-1">−</button><input name="qty" value="${qty}" inputmode="numeric"><button data-act="qty" data-d="1">+</button></div></div>
      <div class="costs">${costsHtml(T.est, T.est.buy ? getQuote('item', T.est.buy) : null)}</div>
      ${sh && sh.choice && sh.threshold ? `<div class="hint">${overThr ? 'Over the Choice threshold: shipping is free.' : `Choice: shipping is free once your Choice items reach ${money(sh.threshold)} together${goods != null ? ` – ${money(sh.threshold - goods)} to go` : ''}.`}</div>` : ''}
      <div class="cta">
        ${sku && sh && !(P.order && P.order.noBuy) ? `<a class="btn primary" href="${esc(confirmUrl(P, sku, qty))}" title="Opens AliExpress's order page with this variant, quantity and shipping. You place the order there.">Buy now</a>` : '<button class="btn primary" disabled>Buy now</button>'}
        <button class="btn dark" data-act="cart-cur"${sku && sh && !(P.order && P.order.noCart) ? '' : ' disabled'}>Add to cart</button>
      </div>
      <div class="cta2"><button class="btn ghost sm" data-act="add-cur">+ Add to compare list</button><a class="btn ghost sm" target="_blank" rel="noopener" href="${esc(itemUrl(P.id, sku && sku.id) + OFF)}">Open on AliExpress ↗</a></div>
      <div class="note">Prices for ${esc(REGION)} in ${esc(CURRENCY)}. Buy now opens AliExpress's own order page with this variant, quantity and the shipping shown above. Nothing is ordered until you press “Place order” there. “Exact” is the total that page shows.</div>`;
  }
  /** Only the cost rows, when AliExpress's exact price arrives. */
  function renderBuyCosts() {
    const el = viewEl.querySelector('.buybox .costs');
    const E = st.same.est;
    if (!el || !E) return;
    const html = costsHtml(E, E.buy ? getQuote('item', E.buy) : null);
    if (el._html !== html) { el.innerHTML = html; el._html = html; }
  }

  // ---------------------------------------------------------------- checkout: hand over to AliExpress
  /** The address AliExpress's own "Buy now" button opens: its order page for one variant, quantity and shipping method. */
  function confirmUrl(P, sku, qty) {
    const o = P.order || {};
    const extra = Object.assign({}, o.buy, o.buySku && o.buySku[sku.id]);
    const L = {
      objectId: P.id, from: 'aliexpress', countryCode: REGION, shippingCompany: (P.ship && P.ship.code) || '',
      provinceCode: '', cityCode: '', aeOrderFrom: 'main_detail', skuAttr: encodeURIComponent(sku.attr || ''), skuId: sku.id,
      skucustomAttr: '', quantity: Math.max(1, qty | 0), spm: 'a2g0o.detail.0.0', curPageLogUid: Date.now() + '_' + Math.random().toString(36).slice(2, 8),
    };
    if (Object.keys(extra).length) L.pdpBuyParams = encodeURIComponent(JSON.stringify(extra));
    let base = o.url || 'https://www.aliexpress.com/p/trade/confirm.html';
    if (base.startsWith('//')) base = 'https:' + base;
    return base + '?' + Object.entries(L).map(([k, v]) => k + '=' + v).join('&');
  }

  /** Put variants into the AliExpress cart, the way its own "Add to cart" button does (several in one request). */
  async function addToAeCart(lines) {
    const items = lines.map(({ P, sku, qty }) => {
      const o = P.order || {};
      return {
        itemId: P.id, skuId: sku.id, fulfillmentservice: (P.ship && P.ship.code) || '', quantity: Math.max(1, qty | 0),
        attributes: Object.assign({ carAdditionalInfo: '{}' }, o.cart, o.cartSku && o.cartSku[sku.id]),
      };
    });
    let res;
    try {
      res = await mtop({
        api: 'mtop.aliexpress.trade.cart.add', v: '1.0', type: 'POST',
        data: {
          _saasRegion: 'AEG', _currency: CURRENCY, state: '', city: '', shipToCountry: REGION, currency: CURRENCY, locale: LOCALE,
          language: LOCALE.split('_')[0], system: 'pc', bizParams: JSON.stringify({ platformType: 'DESKTOP' }), addItems: JSON.stringify(items),
        },
      });
    } catch (e) {
      if (/SESSION|LOGIN|TOKEN_EMPTY|NOT_LOGIN/i.test(String(e.message))) throw new Error('Sign in to AliExpress first (top right).');
      throw e;
    }
    const d = (res && res.data) || {};
    if (d.addFailed === true || d.addFailed === 'true') throw new Error(d.addFailedToast || 'AliExpress did not add it');
    return d;
  }

  async function cartCurrent() {
    const T = st.same;
    const P = T.P;
    const sku = P && P.skus.find((s) => s.id === T.skuId);
    if (!sku) return;
    toast('Adding to your AliExpress cart…');
    try {
      const d = await addToAeCart([{ P, sku, qty: app.qty || 1 }]);
      toast(`In your AliExpress cart${d.cartNum ? ` (${d.cartNum} items)` : ''}. “Cart” at the top shows the exact total.`);
    } catch (e) { toast('Add to cart failed: ' + String(e.message || e).slice(0, 90)); }
  }

  /** The list's lines with fresh product data (prices, variants and shipping can change). */
  async function listLines(idx) {
    const out = [];
    for (const i of idx) {
      const l = basket[i];
      if (!l) continue;
      const P = await getProduct(l.pid, 'manual');
      const sku = P && !P.unavailable && P.skus.find((s) => s.id === l.skuId);
      if (!sku) throw new Error(`“${l.title.slice(0, 40)}”: this variant is not available any more`);
      out.push({ P, sku, qty: l.qty });
    }
    return out;
  }
  async function buyLine(i) {
    try {
      const [x] = await listLines([i]);
      if (!x.P.ship) throw new Error('does not ship to ' + REGION);
      location.href = confirmUrl(x.P, x.sku, x.qty);
    } catch (e) { toast('Buy now failed: ' + String(e.message || e).slice(0, 90)); }
  }
  async function cartAll() {
    if (!basket.length) return;
    toast(`Putting ${basket.length} item${basket.length > 1 ? 's' : ''} into your AliExpress cart…`);
    try {
      const lines = await listLines(basket.map((_, i) => i));
      await addToAeCart(lines);
      toast('Done. Your cart: pick the items, see the exact total, check out.');
      nav(url.cart());
    } catch (e) { toast('Add to cart failed: ' + String(e.message || e).slice(0, 90)); }
  }

  // ---------------------------------------------------------------- exact prices: AliExpress's own checkout calculation
  // mtop.aliexpress.checkout.renderOrder is the request AliExpress's order page makes when it opens: it prices an order
  // (items, shipping, import charges, total) without placing it. Checked 12-04: the same figures as the order page.
  const quotes = new Map(); // key → { state: 'loading' | 'ok' | 'error', q, err, at }
  const quoteSlot = {}; // the newest order each place (item / list / cart) asked for: older ones are skipped
  let quoteChain = Promise.resolve();
  const plain = (h) => { decoder.innerHTML = String(h || '').replace(/<[^>]*>/g, ' '); return decoder.value.replace(/\s+/g, ' ').trim(); };
  /** One order line the way AliExpress's "Buy now" sends it. */
  const buyItem = (P, sku, qty) => ({
    itemId: String(P.id), quantity: String(Math.max(1, qty | 0)), skuId: String(sku.id),
    deliveryOption: (P.ship && P.ship.code) || '', attrs: { skuAttr: sku.attr || '' }, isVirtualProduct: false,
  });
  /**
   * AliExpress's exact price for an order, from the cache or asked for: one request at a time, after a short pause,
   * so quick quantity clicks cost one request. buy = { orderFrom: 'BUY_NOW', items: [buyItem…] }
   * or { orderFrom: 'SELECTIVE_CARTS', items: [{ cartId }] }. tag: what else the price depends on (cart quantities).
   */
  function getQuote(slot, buy, tag = '') {
    if (!signedIn()) return { state: 'signed-out' };
    const key = tag + JSON.stringify(buy);
    quoteSlot[slot] = key;
    const hit = quotes.get(key);
    if (hit && (hit.state === 'loading' || Date.now() - hit.at < 5 * 60 * 1000)) return hit;
    const entry = { state: 'loading', at: Date.now() };
    quotes.set(key, entry);
    if (quotes.size > 60) quotes.delete(quotes.keys().next().value);
    quoteChain = quoteChain.then(async () => {
      await sleep(350);
      if (quoteSlot[slot] !== key) { quotes.delete(key); return; } // something else was asked for meanwhile
      try { entry.q = await fetchQuote(buy); entry.state = 'ok'; }
      catch (e) { entry.state = 'error'; entry.err = String((e && e.message) || e); }
      entry.at = Date.now();
      scheduleRender();
    });
    return entry;
  }
  async function fetchQuote(buy) {
    let res;
    try {
      res = await mtop({
        api: 'mtop.aliexpress.checkout.renderOrder', v: '1.0', type: 'POST', dataType: 'originaljson', ecode: 1, needLogin: true, timeout: 30000,
        data: {
          umidTokenType: 'SECURITY_TOKEN', ultronVersion: '3.0', _saasRegion: 'aeg', pageType: 'Shipping', _currency: CURRENCY, locale: LOCALE,
          extraParam: JSON.stringify({ locale: LOCALE, intentional_currency: CURRENCY, buyerCountry: REGION, platformType: 'PC', siteType: '', af: '', sk: '' }),
          shippingAddressId: 0, buyParams: JSON.stringify(buy),
          contextID: 'PlaceOrder_' + (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(36).slice(2)),
        },
      });
    } catch (e) {
      if (/SESSION|LOGIN|TOKEN_EMPTY/i.test(String(e && e.message))) throw new Error('sign in to AliExpress again');
      throw e;
    }
    const comps = res && res.data && res.data.data;
    const q = parseQuote(comps);
    if (!q) {
      // items AliExpress won't sell in this order come back in checkout_error_products_area with its reason
      const why = Object.values(comps || {}).flatMap((c) => (c && c.fields && c.fields.itemList) || []).map((y) => y && y.invalidText).find(Boolean);
      throw new Error(why ? 'AliExpress: ' + plain(why) : 'AliExpress could not price this order (sold out, or it does not ship to you?)');
    }
    return q;
  }
  /** "US $6.36", "6,36 €", "-US $1.00" → 6.36, 6.36, -1 */
  function parseMoney(t) {
    const s = String(t == null ? '' : t);
    const m = s.match(/\d[\d.,\s  ']*/);
    if (!m) return null;
    let n = m[0].replace(/[\s  ']/g, '').replace(/[.,]+$/, '');
    const sep = Math.max(n.lastIndexOf('.'), n.lastIndexOf(','));
    n = sep >= 0 && n.length - sep - 1 !== 3 ? n.slice(0, sep).replace(/[.,]/g, '') + '.' + n.slice(sep + 1) : n.replace(/[.,]/g, '');
    const v = parseFloat(n);
    return isNaN(v) ? null : /^\s*[-−]/.test(s) ? -v : v;
  }
  const QUOTE_SKIP = new Set(['TITLE', 'COUPON_CODE', 'DUTY_REMINDER']);
  /** The order page's summary: its lines (subtotal, shipping, import charges, discounts) and the total. */
  function parseQuote(comps) {
    if (!comps || typeof comps !== 'object') return null;
    const all = Object.values(comps).filter((c) => c && c.fields);
    const sum = all.find((c) => Array.isArray(c.fields.summaryLines));
    if (!sum) return null;
    const lines = [];
    for (const l of sum.fields.summaryLines) {
      if (!l || QUOTE_SKIP.has(l.type)) continue;
      const text = l.content && typeof l.content === 'object' ? l.content.content : l.content;
      const value = parseMoney(text);
      if (value == null) continue;
      const label = plain((l.title && (l.title.title || l.title.content)) || '') || l.type;
      lines.push({ type: l.type, label, value });
    }
    const of = (t) => lines.filter((l) => l.type === t).reduce((a, l) => a + l.value, 0);
    const tot = all.find((c) => c.fields.priceCenterRenderTotal || c.fields.preOrderTotal);
    let total = tot ? parseMoney(tot.fields.priceCenterRenderTotal) : null;
    if (total == null && tot && tot.fields.preOrderTotal && tot.fields.preOrderTotal.cent != null) total = tot.fields.preOrderTotal.cent / 100;
    if (total == null) total = lines.reduce((a, l) => a + l.value, 0);
    // dutyNet: import charges after AliExpress's "import charge reduction" (its line for same-category items in one parcel)
    return { lines, goods: of('PRICE'), ship: of('SHIPPING_FEE'), duty: of('DUTY_TAX_FEE'), dutyNet: of('DUTY_TAX_FEE') + of('TAX_DISCOUNT_FEE'), total };
  }
  /**
   * The cost rows: AliExpress's exact checkout figures once they are there, the estimate until then.
   * est = { rows: [[label html, value html, title]], total, shipNote }; qe = a getQuote() entry or null.
   */
  function costsHtml(est, qe) {
    const row = (a, b, cls, title) => `<div class="row${cls ? ' ' + cls : ''}"${title ? ` title="${esc(title)}"` : ''}><span>${a}</span><span>${b}</span></div>`;
    if (qe && qe.state === 'ok') {
      const q = qe.q;
      const rows = q.lines.map((l) => row(esc(l.label) + (l.type === 'SHIPPING_FEE' && est.shipNote ? ` · ${esc(est.shipNote)}` : ''), l.type === 'SHIPPING_FEE' && !l.value ? 'free' : money(l.value)));
      if (!q.lines.some((l) => l.type === 'SHIPPING_FEE')) rows.splice(1, 0, row('Shipping' + (est.shipNote ? ` · ${esc(est.shipNote)}` : ''), 'free'));
      if (!q.lines.some((l) => l.type === 'DUTY_TAX_FEE')) rows.push(row('Import charges', 'none'));
      return rows.join('') + row('Total <span class="tag good" title="AliExpress’s own checkout calculation for exactly this order: the total its order page shows">exact</span>', money(q.total), 'total');
    }
    let foot = '';
    if (qe && qe.state === 'loading') foot = '<div class="qnote"><span class="spin"></span> getting AliExpress’s exact checkout price…</div>';
    else if (qe && qe.state === 'signed-out') foot = `<div class="qnote"><a href="${esc(url.login())}">Sign in</a>&nbsp;to see AliExpress’s exact checkout price.</div>`;
    else if (qe && qe.state === 'error') foot = `<div class="qnote">No exact price: ${esc(String(qe.err || '').slice(0, 120))}</div>`;
    return est.rows.map(([a, b, t]) => row(a, b, '', t)).join('')
      + row('Total <span class="muted">estimate</span>', est.total == null ? '–' : '≈ ' + money(est.total), 'total') + foot;
  }

  // ---------------------------------------------------------------- cart: AliExpress's own cart, with exact totals
  // mtop.aliexpress.trade.cart.render is the request AliExpress's cart page makes. Ticking items here is local; the total
  // for the ticked items comes from the checkout calculation above, and "Check out" opens AliExpress's order page for
  // exactly those cart lines (availableProductShopcartIds, as its own cart does). AliExpress's cart page itself shows
  // an "approximate total" without the import charges.
  async function loadCart() {
    const C = app.cart;
    const gen = ++C.gen;
    C.loading = true;
    C.error = '';
    scheduleRender();
    try {
      if (!signedIn()) throw new Error('signed-out');
      const res = await mtop({
        api: 'mtop.aliexpress.trade.cart.render', v: '1.0', type: 'GET', dataType: 'originaljsonp', needLogin: true, timeout: 20000,
        data: { _currency: CURRENCY, shipToCountry: REGION, _state: '', _city: '', locale: LOCALE, _saasRegion: 'aeg', bizParams: JSON.stringify({ platformType: 'DESKTOP', pcChoiceNewCart: 1 }) },
      });
      if (gen !== C.gen) return;
      const d = (res && res.data) || {};
      const data = parseCart(d.data);
      if (!data) throw new Error('AliExpress answered in an unknown format');
      C.raw = { config: d.config, asyncHandler: d.asyncHandler, page: d.page, comps: d.data };
      // keep what was ticked here across reloads; lines new to this view start the way AliExpress has them
      const before = new Set(C.data ? C.data.items.map((x) => x.cartId) : []);
      C.sel = new Set(data.items.filter((x) => x.valid && (before.has(x.cartId) ? C.sel.has(x.cartId) : x.selected)).map((x) => x.cartId));
      C.data = data;
    } catch (e) {
      if (gen === C.gen) C.error = String((e && e.message) || e);
    } finally {
      if (gen === C.gen) { C.loading = false; scheduleRender(); }
    }
  }
  function parseCart(comps) {
    if (!comps || typeof comps !== 'object') return null;
    const all = Object.values(comps).filter((c) => c && c.fields);
    const items = Object.entries(comps).filter(([, c]) => c && c.fields && /cart_product_component/.test(c.compName || '') && c.fields.itemView).map(([key, { fields: f }]) => {
      const iv = f.itemView || {};
      const pvs = f.priceViews || [];
      const pv = pvs.find((p) => p && p.priceType === 'showPrice') || pvs[0] || {};
      const lv = f.logisticsView || {};
      const qv = f.quantityView || {};
      const sv = f.shopView || {};
      return {
        key, cartId: String(iv.cartId || ''), id: String(iv.itemId || ''), skuId: String(iv.skuId || ''), title: iv.title || '',
        img: absImg(iv.imageUrl || ''), skuText: (iv.sku && iv.sku.skuInfo) || '',
        price: pv.value != null && !isNaN(+pv.value) ? +pv.value : parseMoney(pv.formattedAmount),
        qty: +qv.current || 1, min: +qv.min || 1, max: +qv.max || 0, editable: qv.editable !== false, store: sv.name || '', storeUrl: absUrl(sv.homeUrl),
        ship: plain(lv.freightDisplayText || lv.freightCost || ''), free: !!lv.freeShipping, delivery: plain(lv.deliveryText || ''),
        valid: iv.valid !== false && (!iv.status || iv.status === 'VALID'), tip: iv.waistSealText || '',
        selected: !!(f.checkbox && f.checkbox.selected),
      };
    }).filter((x) => x.cartId);
    const groups = all.filter((c) => /group_title_component/.test(c.compName || '')).map(({ fields: f }) => ({
      // ceilingTag (12-04): "group_choice" = shipped by AliExpress (Choice, one parcel), "global" = other sellers (one parcel each)
      title: plain(f.title || ''), lines: (f.cartLineIds || []).map(String), tag: String(f.ceilingTag || ''),
    }));
    const pg = (all.find((c) => /pagination/.test(c.compName || '')) || {}).fields || {};
    return { items, groups, page: +pg.currentPage || 1, pages: +pg.totalCount || 1 };
  }
  /** gzip, then base64: how AliExpress's cart packs the "params" of its change requests. */
  async function gzipB64(text) {
    const buf = await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  /**
   * Change the real AliExpress cart the way its own cart page does (checked 12-04): mtop.aliexpress.trade.cart.async
   * gets the product component with the change merged into its fields (operationType update_quantity + quantityView
   * {current}, or delete), the components the cart asks to have sent along (asyncHandler.payloads), and the cart's
   * config, asyncHandler and page from the last load – as gzipped, base64-encoded JSON in "params".
   */
  async function cartOp(cartId, change) {
    const C = app.cart;
    const R = C.raw;
    const x = C.data && C.data.items.find((y) => y.cartId === cartId);
    if (!R || !x || !R.comps || !R.comps[x.key]) throw new Error('reload the cart first');
    const comp = R.comps[x.key];
    const data = { [x.key]: Object.assign({}, comp, { fields: Object.assign({}, comp.fields, change) }) };
    for (const k of (R.asyncHandler && R.asyncHandler.payloads) || []) if (R.comps[k]) data[k] = R.comps[k];
    const upstream = { config: R.config, operator: x.key, asyncHandler: R.asyncHandler, data, page: R.page };
    const ck = (W.lib && W.lib.cookie) || {};
    const fromCookie = (fn) => { try { return (typeof ck[fn] === 'function' && ck[fn]()) || ''; } catch (e) { return ''; } };
    let res;
    try {
      res = await mtop({
        api: 'mtop.aliexpress.trade.cart.async', v: '1.0', type: 'POST', dataType: 'originaljsonp', needLogin: true, timeout: 15000,
        data: {
          compress: true, params: await gzipB64(JSON.stringify(upstream)), bizParams: JSON.stringify({ platformType: 'DESKTOP', pcChoiceNewCart: 1 }),
          _saasRegion: 'aeg', _currency: CURRENCY, shipToCountry: REGION, _state: fromCookie('getProvince'), _city: fromCookie('getCity'), locale: LOCALE, nextPage: false,
        },
      });
    } catch (e) {
      if (/SESSION|LOGIN|TOKEN_EMPTY/i.test(String(e && e.message))) throw new Error('sign in to AliExpress again');
      throw e;
    }
    const r = res && res.data && res.data.global && res.data.global.response;
    if (r && r.success === false) throw new Error(plain(r.tip) || 'AliExpress refused the change');
    return r || {};
  }
  /** One change at a time; afterwards the cart is loaded again, so what is shown is what AliExpress has. */
  async function cartChange(cartId, change, done) {
    const C = app.cart;
    if (C.busy) return;
    C.busy = cartId;
    scheduleRender();
    try {
      await cartOp(cartId, change);
      if (change.operationType === 'delete') C.sel.delete(cartId);
      if (done) toast(done);
    } catch (e) {
      toast('AliExpress didn’t take the change: ' + String((e && e.message) || e).slice(0, 90));
    }
    C.busy = '';
    await loadCart();
  }
  function cartQty(cartId, n) {
    const x = app.cart.data && app.cart.data.items.find((y) => y.cartId === cartId);
    if (!x) return;
    const q = Math.max(x.min || 1, Math.min(x.max || 999, Math.round(n) || 1));
    if (q === x.qty) { scheduleRender(); return; }
    cartChange(cartId, { operationType: 'update_quantity', quantityView: { current: q } });
  }
  function cartRemove(cartId) {
    const x = app.cart.data && app.cart.data.items.find((y) => y.cartId === cartId);
    if (!x || !confirm(`Remove “${x.title.slice(0, 60)}” from your AliExpress cart?`)) return;
    cartChange(cartId, { operationType: 'delete' }, 'Removed from your AliExpress cart.');
  }

  /** AliExpress's order page for these cart lines, the address its own cart's checkout button opens. */
  const cartCheckoutUrl = (ids) => 'https://www.aliexpress.com/p/trade/confirm.html?' + [
    'availableProductShopcartIds=' + ids.join(','), 'aeOrderFrom=main_shopcart', 'intentionalPayMethod=',
    'curPageLogUid=' + Date.now() + '_' + Math.random().toString(36).slice(2, 8), 'spm=a2g0o.cart.0.0',
  ].join('&');

  // ---------------------------------------------------------------- list and cart: parcels, customs groups, import charges
  const charges = (n) => `${n} import charge${n === 1 ? '' : 's'}`;
  const shortName = (name) => (name.length > 26 ? name.slice(0, 24).trim() + '…' : name);
  /** The chips of one charged group: its categories, or a grey chip for a product whose category isn't known. */
  const groupChips = (K, g, extra = '') => (g.cats.size ? K.group(g.cats, extra) : K.chip('', extra ? ' ' + extra : ''));
  /** "2 import charges · 12,72 $: once per customs group in this parcel" with the groups' chips. */
  const parcelDutyHint = (K, gs) => (gs.length
    ? `<div class="hint duty">${charges(gs.length)} · ${money(gs.length * settings.duty)}: once per customs group in this parcel ${gs.map((g) => groupChips(K, g, g.xs.length > 1 ? `×${g.xs.length}` : '')).join('<span class="sep">·</span>')}</div>`
    : '<div class="hint duty">No import charges (EU warehouse).</div>');

  /**
   * Group by category: one box per customs group, split into the parcels its items travel in (customs charges each parcel
   * on its own). xs: [{ cat, parcel, parcelName, on }], on = counted (always in the list; ticked in the cart). dgroups =
   * dutyGroups() of the counted ones. lineOf(x, chip) draws a line; o.head(xs) adds to a box's head; o.unknown explains
   * products without a known category.
   */
  function categoryBoxes(xs, dgroups, K, lineOf, o = {}) {
    const cats = new Map();
    xs.forEach((x) => {
      const c = x.cat ? tg(x.cat) : '';
      if (!cats.has(c)) cats.set(c, []);
      cats.get(c).push(x);
    });
    const first = (k) => Math.min(...cats.get(k).map((x) => K.order.indexOf(x.cat)));
    const keys = [...cats.keys()].sort((a, b) => (a === '') - (b === '') || cats.get(b).length - cats.get(a).length || first(a) - first(b));
    return keys.map((key) => {
      const ls = cats.get(key);
      const members = [...new Set(ls.map((x) => x.cat))];
      const mine = dgroups.filter((g) => (key ? g.cat && tg(g.cat) === key : !g.cat));
      const n = mine.length;
      const on = ls.some((x) => x.on);
      const parts = new Map();
      ls.forEach((x) => {
        if (!parts.has(x.parcel)) parts.set(x.parcel, { name: x.parcel === 'choice' ? 'Choice parcel' : shortName(x.parcelName) + ' parcel', full: x.parcelName, xs: [] });
        parts.get(x.parcel).xs.push(x);
      });
      const sub = [...parts.entries()].map(([pk, p]) => {
        const gs = mine.filter((g) => g.parcel === pk);
        const c = gs.length;
        const k = gs.reduce((a, g) => a + g.xs.length, 0);
        const what = !p.xs.some((x) => x.on) ? 'not ticked'
          : !c ? 'no import charges (EU warehouse)'
            : !key || c > 1 ? `${charges(c)} · ${money(c * settings.duty)}`
              : k > 1 ? `${k} items share 1 import charge · ${money(settings.duty)}` : `1 import charge · ${money(settings.duty)}`;
        return `<div class="psub"><span class="pname" title="${esc(p.full)}">${esc(p.name)}</span><span class="pwhat">${what}</span></div>${p.xs.map((x) => lineOf(x, members.length > 1 ? K.chip(x.cat) : '')).join('')}`;
      }).join('');
      const many = new Set(mine.map((g) => g.parcel)).size;
      const counted = mine.reduce((a, g) => a + g.xs.length, 0);
      const why = !on ? ''
        : !n ? 'No import charges: EU warehouse.'
          : !key ? o.unknown || 'Category not known yet, so each product counts on its own.'
            : many > 1 ? `Same category, but ${many} parcels: customs charges each parcel once, so ${charges(n)}. In one parcel (all from one store, or all Choice) it would be 1 charge, ${money((n - 1) * settings.duty)} less.`
              : counted > 1 ? 'All in one parcel, so they share 1 import charge.' : '';
      const joint = members.length > 1 ? '<div class="hint duty">These categories share one customs group (HS code): AliExpress charges them together (learned at checkout).</div>' : '';
      return `<div class="group"><div class="ghead">${o.head ? o.head(ls) : ''}${key ? K.group(members) : '<h3>Category not known</h3>'}<span class="muted">${ls.length} item${ls.length === 1 ? '' : 's'}</span><span class="gship">${n ? `${charges(n)} · ${money(n * settings.duty)}` : on ? 'no import charges' : ''}</span></div>
        ${joint}${why ? `<div class="why">${why}</div>` : ''}${sub}</div>`;
    });
  }

  /**
   * How the import charges add up, parcel by parcel, and whether AliExpress's checkout agrees (qe = the exact quote).
   * Charged less than counted: learnTariff finds out which categories AliExpress charges together.
   */
  function dutyBoxHtml(K, dgroups, qe) {
    if (!dgroups.length) return '';
    const byParcel = new Map();
    dgroups.forEach((g) => { if (!byParcel.has(g.parcel)) byParcel.set(g.parcel, { name: g.parcelName, gs: [] }); byParcel.get(g.parcel).gs.push(g); });
    const exact = qe && qe.state === 'ok' && qe.q.dutyNet != null ? qe.q.dutyNet : null;
    const exactN = exact != null && settings.duty ? Math.round(exact / settings.duty) : null;
    if (exactN != null) learnTariff(dgroups, exactN);
    const check = exact == null ? ''
      : exactN === dgroups.length ? `<div class="qnote good">✓ AliExpress’s checkout agrees: ${money(exact)}.</div>`
        : tlearn.running ? '<div class="qnote"><span class="spin"></span> AliExpress charges less: checking which categories it charges together…</div>'
          : `<div class="qnote">AliExpress’s checkout charges ${exact ? `${money(exact)} (about ${charges(exactN)})` : 'no import charges'}: it groups some of these differently. The exact total above is what you pay.</div>`;
    const learned = tlearn.note && exactN === dgroups.length ? `<div class="qnote">${esc(tlearn.note)}</div>` : '';
    return `<div class="dutybox"><div class="dh">Import charges: ${dgroups.length} × ${money(settings.duty)}</div>
      ${[...byParcel.values()].map((p) => `<div class="drow"><span class="pn" title="${esc(p.name)}">${esc(p.name)}</span><span class="dc">${p.gs.map((g) => groupChips(K, g)).join('<span class="sep">·</span>')}</span><b>${p.gs.length}×</b></div>`).join('')}
      <div class="dn">Once per customs group (HS code) in each parcel: all Choice items are one parcel, every other store sends its own. Same colour = same customs group.</div>${check}${learned}</div>`;
  }

  /** The cart's products whose category isn't known yet: load their details (queued, cached for hours) to group them. */
  const cartCatLoading = new Set();
  function loadCartCats(items, catOf) {
    for (const x of items) {
      if (!x.id || !x.valid || catOf(x) || perr.has(x.id) || cartCatLoading.has(x.id)) continue;
      cartCatLoading.add(x.id);
      getProduct(x.id, 'cart').catch(() => {}).finally(() => { cartCatLoading.delete(x.id); scheduleRender(); });
    }
  }

  function renderCart() {
    const C = app.cart;
    const D = C.data;
    const mode = settings.listGroup === 'category' ? 'category' : 'parcel'; // one "Group by" for list and cart
    const head = `<div class="page-head"><h2>Cart</h2><span class="muted">${D ? `${D.items.length} item${D.items.length === 1 ? '' : 's'}` : ''}${C.loading && D ? ' · <span class="spin"></span>' : ''}</span>
      ${signedIn() && D && D.items.length ? `<span class="glabel">Group by</span>${segHtml('listGroup', mode, [['parcel', 'Parcel'], ['category', 'Category']])}` : ''}
      ${signedIn() ? '<button class="btn sm ghost" data-act="cart-reload">Reload</button>' : ''}
      <button class="btn sm ghost" data-act="original" title="AliExpress's own cart page, e.g. to change a variant">Original cart</button></div>`;
    let body;
    if (!signedIn()) {
      body = `<div class="empty"><h2>Sign in to see your cart</h2><p>You sign in on AliExpress's own page; it brings you back here.</p>
        <a class="btn primary" href="${esc(url.login())}">Sign in on AliExpress</a></div>`;
    } else if (!D && C.loading) {
      body = '<div class="empty"><span class="spin"></span>&nbsp; Loading your cart…</div>';
    } else if (!D) {
      body = `<div class="empty"><h2>Couldn’t load your cart here</h2><p class="muted">${esc((C.error || '').slice(0, 140))}</p>
        <button class="btn primary" data-act="original">Show it on AliExpress</button></div>`;
    } else if (!D.items.length) {
      body = '<div class="empty"><h2>Your cart is empty</h2><p>“Add to cart” on a product page, or “Add all to cart” in your list.</p></div>';
    } else {
      const sel = D.items.filter((x) => x.valid && C.sel.has(x.cartId));
      const valid = D.items.filter((x) => x.valid);
      // parcels: AliExpress's "shipped by AliExpress" group (ceilingTag group_choice) is one parcel, every other store
      // sends its own. Categories come from the product details (loaded here for the ones not known yet) or the list.
      const tagOf = new Map();
      D.groups.forEach((g) => g.lines.forEach((id) => tagOf.set(id, g.tag)));
      const catOfItem = (x) => (cached(x.id) && cached(x.id).cat) || (basket.find((l) => l.pid === x.id) || {}).cat || '';
      loadCartCats(D.items, catOfItem);
      const xs = D.items.map((x) => {
        const tag = tagOf.get(x.cartId) || '';
        const choice = /choice/i.test(tag);
        return {
          parcel: choice ? 'choice' : 'store:' + x.store, parcelName: choice ? 'Choice' : x.store || 'Store', cat: catOfItem(x),
          eu: /local/i.test(tag), ref: x.id, cartId: x.cartId, on: x.valid && C.sel.has(x.cartId), x,
        };
      });
      const dg = dutyGroups(xs.filter((y) => y.on));
      const K = catChips(xs.map((y) => y.cat));
      const tick = (ys) => {
        const ids = ys.filter((y) => y.x.valid).map((y) => y.cartId);
        return ids.length ? `<label class="ck"><input type="checkbox" name="cgsel" data-ids="${esc(ids.join(','))}"${ids.every((id) => C.sel.has(id)) ? ' checked' : ''}></label>` : '';
      };
      const line = (y, chip) => {
        const x = y.x;
        const link = x.id ? url.item(x.id, x.skuId) : '';
        const pic = `<img alt="" src="${esc(sized(x.img, 120))}">`;
        const busy = !!C.busy;
        const cchip = chip !== undefined ? chip : y.cat ? K.chip(y.cat) : cartCatLoading.has(x.id) ? '<span class="tag" title="Loading its category">category <span class="spin"></span></span>' : '';
        const qty = x.valid && x.editable ? `<div class="qty sm"><button data-act="cqty" data-id="${esc(x.cartId)}" data-d="-1"${busy || x.qty <= (x.min || 1) ? ' disabled' : ''}>−</button><input name="cqty" data-id="${esc(x.cartId)}" value="${x.qty}" inputmode="numeric"${busy ? ' disabled' : ''}><button data-act="cqty" data-id="${esc(x.cartId)}" data-d="1"${busy || (x.max && x.qty >= x.max) ? ' disabled' : ''}>+</button></div>` : '<div></div>';
        return `<div class="line cline${x.valid ? '' : ' dim'}${C.busy === x.cartId ? ' busy' : ''}">
          <label class="ck"><input type="checkbox" name="csel" data-id="${esc(x.cartId)}"${C.sel.has(x.cartId) && x.valid ? ' checked' : ''}${x.valid ? '' : ' disabled'}></label>
          ${link ? `<a href="${esc(link)}">${pic}</a>` : pic}
          <div>${link ? `<a class="ti" href="${esc(link)}" title="${esc(x.title)}">${esc(x.title)}</a>` : `<span class="ti">${esc(x.title)}</span>`}
            <div class="sub">${x.skuText ? `<span class="tag">${esc(x.skuText)}</span>` : ''}${cchip}${y.eu ? '<span class="tag eu">no import charges</span>' : ''}${x.valid ? '' : '<span class="tag bad">not available</span>'}${x.tip ? `<span class="tag bad">${esc(x.tip)}</span>` : ''}<span>${esc(x.store)}</span></div>
            <div class="sub">${[x.free ? 'Free shipping' : x.ship, x.delivery].filter(Boolean).map(esc).join(' · ')}</div></div>
          ${qty}
          <div class="lprice">${C.busy === x.cartId ? '<span class="spin"></span>' : `<b>${money(x.price == null ? null : x.price * x.qty)}</b>${x.qty > 1 ? `<div class="muted">${money(x.price)} each</div>` : ''}`}</div>
          <div class="lacts">${link ? `<a class="btn sm ghost" href="${esc(link)}" title="Open it here: price now and the same product from other sellers">Compare</a>` : ''}<button class="btn sm ghost" data-act="cdel" data-id="${esc(x.cartId)}"${busy ? ' disabled' : ''} title="Remove it from your AliExpress cart">Remove</button></div>
        </div>`;
      };
      let boxes;
      if (mode === 'parcel') {
        // the way it ships: the Choice parcel first, then one parcel per store; import charges for the ticked items
        const parcels = new Map();
        xs.forEach((y) => { if (!parcels.has(y.parcel)) parcels.set(y.parcel, []); parcels.get(y.parcel).push(y); });
        const keys = [...parcels.keys()].sort((a, b) => (b === 'choice') - (a === 'choice'));
        boxes = keys.map((k) => {
          const ys = parcels.get(k);
          const on = ys.some((y) => y.on);
          const gs = dg.filter((g) => g.parcel === k);
          return `<div class="group"><div class="ghead">${tick(ys)}<h3>${k === 'choice' ? 'Choice' : esc(ys[0].parcelName)}</h3><span class="muted">${k === 'choice' ? 'one parcel' : 'own parcel'}</span><span class="gship">${on ? (gs.length ? `${charges(gs.length)} · ${money(gs.length * settings.duty)}` : 'no import charges') : 'nothing ticked'}</span></div>
            ${on ? parcelDutyHint(K, gs) : ''}${ys.map((y) => line(y)).join('')}</div>`;
        });
      } else {
        boxes = categoryBoxes(xs, dg, K, line, { head: tick, unknown: 'Category not known yet, so each product counts on its own until its details have loaded.' });
      }
      const goods = sel.reduce((a, x) => a + (x.price || 0) * x.qty, 0);
      const ship = sel.reduce((a, x) => a + (x.free ? 0 : parseMoney(x.ship) || 0), 0);
      const duty = dg.length * settings.duty;
      const est = { rows: [['Items', money(goods)], ['Shipping', ship ? money(ship) : 'free'], [`Import charges · ${dg.length} × ${money(settings.duty)}`, money(duty), 'Once per customs group in each parcel; items whose category isn’t known yet count on their own']], total: goods + ship + duty };
      const ids = sel.map((x) => x.cartId).sort();
      const qe = ids.length ? getQuote('cart', { orderFrom: 'SELECTIVE_CARTS', items: ids.map((cartId) => ({ cartId })) }, sel.map((x) => x.cartId + '×' + x.qty).sort().join(',')) : null;
      const more = D.pages > D.page ? `<div class="note">AliExpress keeps more of your cart on a second page (usually items that are no longer available). <button class="btn sm ghost" data-act="original">See them on AliExpress</button></div>` : '';
      body = `<div class="list-grid"><div>${boxes.join('')}${more}</div>
        <aside class="sumcard"><h3>${sel.length ? `${sel.length} item${sel.length === 1 ? '' : 's'} selected` : 'Nothing selected'}</h3>
          ${valid.length ? `<label class="ck all"><input type="checkbox" name="csel-all"${sel.length === valid.length ? ' checked' : ''}> Select all</label>` : ''}
          <div class="costs">${sel.length ? costsHtml(est, qe) : '<div class="muted">Tick items to see what they cost together.</div>'}</div>
          ${sel.length ? dutyBoxHtml(K, dg, qe) : ''}
          <div class="cta">${sel.length ? `<a class="btn primary" href="${esc(cartCheckoutUrl(ids))}" title="AliExpress's order page for the ticked items. Nothing is ordered until you press “Place order” there.">Check out (${sel.length})</a>` : '<button class="btn primary" disabled>Check out</button>'}</div>
          <div class="note">“Exact” is what AliExpress’s order page will show for the ticked items, import charges included. AliExpress’s own cart shows a total without them. Quantity and Remove change your real AliExpress cart.</div>
        </aside></div>`;
    }
    viewEl.innerHTML = `<div class="wrap cart">${head}${body}</div>`;
  }

  function sameShell(r) {
    const el = document.createElement('div');
    el.className = 'srow';
    el.innerHTML = `<div class="score"></div><a class="pic lnk" href="${url.item(r.it.id, '')}"><img loading="lazy" alt="" src="${esc(sized(r.it.img || (r.P && r.P.img), 120))}"></a><div class="mid"></div><div class="pr"></div><div class="delta"></div><div class="acts"></div>`;
    return el;
  }
  function sameParts(r, o) {
    const it = r.it;
    const P = r.P;
    const sku = r.pr && r.pr.sku ? r.pr.sku.id : '';
    const link = url.item(it.id, sku);
    const delta = r.total != null && o && o.total != null && !it.isOrig ? r.total - o.total : null;
    const sub = [];
    if (P && P.storeName) sub.push(esc(P.storeName));
    const rating = (P && P.rating) || it.rating;
    if (rating) sub.push('★ ' + rating);
    if (it.sold) sub.push(esc(it.sold));
    if (r.loading) sub.push('<span class="spin"></span> checking');
    else if (r.failed) sub.push('<span class="bad">check failed</span>');
    const variant = r.noVariant ? '<span class="tag bad">no matching variant</span>'
      : r.pr && r.pr.sku && r.pr.sku.text ? `<span class="tag">${esc(r.pr.sku.text)}</span>${r.pr.unsure ? '<span class="tag bad" title="Variant match not certain – check the listing">?</span>' : ''}` : '';
    return {
      html: {
        '.score': it.isOrig ? '<span class="tag same">this one</span>'
          : `<span>${Math.round((it.score || 0) * 100)}%</span>${it.sameImg ? '<span class="tag same" title="Uses the identical photo file">same photo</span>' : ''}`,
        '.mid': `<a class="ti lnk" href="${link}" title="${esc(it.title || (P && P.title))}">${esc(it.title || (P && P.title))}</a>
          <div class="sub">${sub.map((x) => `<span>${x}</span>`).join('<span>·</span>')}</div>
          <div class="sub">${flagsHtml(r, 'tag')}${variant}${tagsHtml(r)}</div>`,
        '.pr': `<div class="total">${totalHtml(r)}</div><div class="break">${breakdownHtml(r)}</div>`,
        '.delta': delta != null ? `<span class="${delta < -0.004 ? 'neg' : delta > 0.004 ? 'pos' : 'muted'}">${delta > 0.004 ? '+' : delta < -0.004 ? '−' : '±'}${money(Math.abs(delta))}</span>` : '',
        '.acts': it.isOrig ? '' : actsHtml(r, sku, 'same'),
      },
      href: link,
      dim: !!(r.unavailable || r.noVariant),
      cls: it.isOrig ? 'mine' : '',
    };
  }
  function renderSame() {
    const T = st.same;
    const list = viewEl.querySelector('.same-rows');
    if (!list || !T.P) return;
    const rows = sameRows();
    const o = rows[0];
    const key = (r) => { const k = rowKey(r); return k != null ? k : 1e9; };
    rows.sort((a, b) => key(a) - key(b) || (b.it.score || 0) - (a.it.score || 0));
    reconcile(list, rows, (r) => r.it.id, sameShell, (r) => sameParts(r, o));
  }
  function refreshSameInfo() {
    const el = viewEl.querySelector('.sameinfo');
    const T = st.same;
    if (!el || !T.P) return;
    const good = T.cands.filter(isMatchCand);
    const checked = good.filter((c) => cached(c.id)).length;
    el.innerHTML = T.loading && !T.cands.length ? '<span class="spin"></span> searching by photo…'
      : `${good.length} similar · ${checked} checked${T.loading || T.driving ? ' · <span class="spin"></span>' : ''}`;
  }

  // ---------------------------------------------------------------- list
  function renderList() {
    viewEl.dataset.view = 'list';
    if (!basket.length) {
      viewEl.innerHTML = `<div class="wrap"><div class="empty"><h2>Your list is empty</h2>
        <p>Add products with “+ List” to see what they cost together: shipping, the Choice free-shipping threshold and import charges – and AliExpress’s exact checkout price for all of it.</p></div></div>`;
      return;
    }
    const s = basketSummary();
    const mode = settings.listGroup === 'category' ? 'category' : 'parcel';
    const C = catChips(basket.map(lineCat));
    const qe = listQuote();
    const line = (l, extra) => {
      const i = basket.indexOf(l);
      const link = url.item(l.pid, l.skuId);
      return `<div class="line${l.stale ? ' dim' : ''}">
        <a href="${link}"><img alt="" src="${esc(sized(l.img, 120))}"></a>
        <div><a class="ti" href="${link}" title="${esc(l.title)}">${esc(l.title)}</a>
          <div class="sub">${l.skuText ? `<span class="tag">${esc(l.skuText)}</span>` : ''}${extra || ''}${isEU(l.from) ? '<span class="tag eu">no import charges</span>' : ''}${l.stale ? '<span class="tag bad">variant gone</span>' : ''}</div>
</div>
        <div class="qty sm"><button data-act="lqty" data-i="${i}" data-d="-1">−</button><input name="lqty" data-i="${i}" value="${l.qty}" inputmode="numeric"><button data-act="lqty" data-i="${i}" data-d="1">+</button></div>
        <div class="lprice"><b>${money((l.price || 0) * l.qty)}</b>${l.qty > 1 ? `<div class="muted">${money(l.price)} each</div>` : ''}</div>
        <div class="lacts"><button class="btn sm primary" data-act="buy-line" data-i="${i}" title="AliExpress's order page for this variant and quantity">Buy now</button><a class="btn sm ghost" href="${link}">Compare</a><button class="btn sm ghost" data-act="del" data-i="${i}">Remove</button></div>
      </div>`;
    };
    const groups = [];
    if (mode === 'parcel') {
      // the way AliExpress ships it: all Choice items in one parcel, every other store its own
      const parcels = new Map();
      basket.forEach((l) => {
        const k = basketParcel(l).parcel;
        if (!parcels.has(k)) parcels.set(k, []);
        parcels.get(k).push(l);
      });
      const keys = [...parcels.keys()].sort((a, b) => (b === 'choice') - (a === 'choice'));
      const thr = s.choice.thr || 10;
      const pct = Math.min(100, (s.choice.goods / thr) * 100);
      for (const k of keys) {
        const ls = parcels.get(k);
        const gs = s.dgroups.filter((g) => g.parcel === k);
        const duty = parcelDutyHint(C, gs);
        if (k === 'choice') {
          groups.push(`<div class="group"><div class="ghead"><h3>Choice</h3><span class="muted">one parcel</span><span class="gship">${s.choiceShip === 0 ? 'free shipping' : 'shipping ' + money(s.choiceShip)}</span></div>
            <div class="bar"><i style="width:${pct.toFixed(0)}%"></i></div>
            <div class="hint">${s.choice.goods >= thr ? `Free shipping reached: ${money(s.choice.goods)} of ${money(thr)}.` : `${money(s.choice.goods)} of ${money(thr)} – add ${money(thr - s.choice.goods)} of Choice items and shipping is free.`}</div>
            ${duty}${ls.map((l) => line(l, C.chip(lineCat(l)))).join('')}</div>`);
        } else {
          groups.push(`<div class="group"><div class="ghead"><h3>${esc(ls[0].storeName || 'Store')}</h3><span class="muted">own parcel</span><span class="gship">shipping ${money(ls.reduce((a, l) => a + (l.shipFee || 0), 0))}</span></div>
            ${duty}${ls.map((l) => line(l, C.chip(lineCat(l)))).join('')}</div>`);
        }
      }
    } else {
      // by customs group: what is charged together (same group, same parcel) and what twice (same group, two parcels)
      const xs = basket.map((l) => Object.assign(basketParcel(l), { cat: lineCat(l), on: true, l }));
      groups.push(...categoryBoxes(xs, s.dgroups, C, (x, chip) => line(x.l, chip), { unknown: 'Category not known yet, so each product counts on its own. Refresh prices loads it.' }));
    }
    const dutyBox = dutyBoxHtml(C, s.dgroups, qe);
    viewEl.innerHTML = `<div class="wrap">
      <div class="page-head"><h2>Your list</h2><span class="muted">Kept in this browser for comparing. “Add all to cart” puts it into your AliExpress cart.</span>
        <span class="glabel">Group by</span>${segHtml('listGroup', mode, [['parcel', 'Parcel'], ['category', 'Category']])}</div>
      <div class="list-grid"><div>${groups.join('')}</div>
        <aside class="sumcard"><h3>What it costs together</h3>
          <div class="costs">${costsHtml({
            rows: [['Goods', money(s.goods)], ['Shipping', s.ship === 0 ? 'free' : money(s.ship)],
              [`Import charges · ${s.dutyN} × ${money(settings.duty)}`, money(s.duty), 'Once per customs group in each parcel (the amount is in Settings)']],
            total: s.total,
          }, qe)}</div>
          ${dutyBox}
          <div class="note">“Exact” is AliExpress’s checkout price for ordering the whole list at once: shipping combined the way it really ships, import charges as charged.</div>
          <div class="cta"><button class="btn primary" data-act="cart-all" title="Puts every line into your AliExpress cart, then opens the cart. You check out there.">Add all to cart &amp; check out</button></div>
          <div class="cta"><button class="btn" data-act="refresh-basket">Refresh prices</button><button class="btn ghost" data-act="clear-basket">Clear list</button></div>
        </aside>
      </div></div>`;
  }

  /** AliExpress's exact price for ordering the whole list at once; loads missing product details first. */
  const listLoading = new Set();
  function listQuote() {
    if (!signedIn()) return { state: 'signed-out' };
    const items = [];
    let missing = false;
    for (const l of basket) {
      const P = cached(l.pid);
      if (!P) {
        if (perr.has(l.pid)) return { state: 'error', err: `“${l.title.slice(0, 40)}” could not be loaded – Refresh prices` };
        missing = true;
        if (!listLoading.has(l.pid)) {
          listLoading.add(l.pid);
          getProduct(l.pid, 'basket').catch(() => {}).finally(() => { listLoading.delete(l.pid); scheduleRender(); });
        }
        continue;
      }
      const sku = !P.unavailable && P.skus.find((x) => x.id === l.skuId);
      if (!sku) return { state: 'error', err: `“${l.title.slice(0, 40)}”: this variant is gone` };
      if (!P.ship) return { state: 'error', err: `“${l.title.slice(0, 40)}” does not ship to ${REGION}` };
      items.push(buyItem(P, sku, l.qty));
    }
    if (missing) return { state: 'loading' };
    return items.length ? getQuote('list', { orderFrom: 'BUY_NOW', items }) : null;
  }

  // ---------------------------------------------------------------- orders (read only)
  // The same request AliExpress's order page makes first: its 10 latest orders, as "pc_om_list_order" components.
  async function loadOrders() {
    const O = app.orders;
    const gen = ++O.gen;
    O.loading = true;
    O.error = '';
    scheduleRender();
    try {
      if (!signedIn()) throw new Error('signed-out');
      const tz = (new Date().toString().match(/([A-Z]+[+-][0-9]+)/) || [])[1];
      const res = await mtop({
        api: 'mtop.aliexpress.trade.buyer.order.list', method: 'GET', v: '1.0', needLogin: true, timeout: 15000, dataType: 'originaljsonp',
        data: { statusTab: null, renderType: 'init', clientPlatform: 'pc', shipToCountry: REGION, _lang: LOCALE, timeZone: tz },
      });
      if (gen !== O.gen) return;
      O.list = parseOrders(res && res.data);
      if (!O.list) throw new Error('AliExpress answered in an unknown format');
    } catch (e) {
      if (gen === O.gen) O.error = String((e && e.message) || e);
    } finally {
      if (gen === O.gen) { O.loading = false; scheduleRender(); }
    }
  }
  const absUrl = (u) => (!u ? '' : String(u).startsWith('//') ? 'https:' + u : String(u));
  function parseOrders(data) {
    const comps = data && data.data;
    if (!comps || typeof comps !== 'object') return null;
    return Object.values(comps).filter((c) => c && c.type === 'pc_om_list_order' && c.fields).map(({ fields: f }) => ({
      id: String(f.orderId || ''),
      date: f.orderDateText || '',
      status: f.statusText || '',
      store: f.storeName || '',
      storeUrl: absUrl(f.storePageUrl),
      total: f.totalPriceText || '',
      detail: absUrl(f.orderDetailUrl),
      items: (f.orderLines || []).map((y) => ({
        title: y.itemTitle || '',
        img: absImg(y.itemImgUrl || ''),
        price: y.itemPriceText || '',
        qty: y.quantity || 1,
        id: String(y.productId || ''),
        sku: String(y.skuId || ''),
        attrs: (y.skuAttrs || []).map((a) => a && a.text).filter(Boolean).join(' / '),
      })),
    }));
  }
  function renderOrders() {
    const O = app.orders;
    const head = `<div class="page-head"><h2>Your orders</h2><span class="muted">${O.list && O.list.length ? `latest ${O.list.length}` : ''}</span>
      ${signedIn() ? '<button class="btn sm ghost" data-act="orders-reload">Reload</button>' : ''}
      <button class="btn sm ghost" data-act="original">All orders on AliExpress</button></div>`;
    let body;
    if (!signedIn()) {
      body = `<div class="empty"><h2>Sign in to see your orders</h2><p>You sign in on AliExpress's own page; it brings you back here.</p>
        <a class="btn primary" href="${esc(url.login())}">Sign in on AliExpress</a></div>`;
    } else if (O.loading && !O.list) {
      body = '<div class="empty"><span class="spin"></span>&nbsp; Loading your orders…</div>';
    } else if (O.error || !O.list) {
      body = `<div class="empty"><h2>Couldn’t load your orders here</h2><p class="muted">${esc((O.error || '').slice(0, 140))}</p>
        <button class="btn primary" data-act="original">Show them on AliExpress</button></div>`;
    } else if (!O.list.length) {
      body = '<div class="empty"><h2>No orders yet</h2></div>';
    } else {
      body = O.list.map((o) => `<div class="group order">
        <div class="ghead"><h3>${o.storeUrl ? `<a href="${esc(o.storeUrl)}">${esc(o.store || 'Store')}</a>` : esc(o.store || 'Order')}</h3>
          <span class="muted">${esc(o.date)}</span><span class="gship"><span class="tag ${/complet|abgeschlossen|delivered|zugestellt/i.test(o.status) ? 'good' : /cancel|storn|closed/i.test(o.status) ? '' : 'choice'}">${esc(o.status)}</span></span></div>
        ${o.items.map((y) => {
          const link = y.id ? url.item(y.id, y.sku) : '';
          return `<div class="line oline">
            ${link ? `<a href="${esc(link)}"><img alt="" src="${esc(sized(y.img, 120))}"></a>` : `<img alt="" src="${esc(sized(y.img, 120))}">`}
            <div>${link ? `<a class="ti" href="${esc(link)}" title="${esc(y.title)}">${esc(y.title)}</a>` : `<span class="ti">${esc(y.title)}</span>`}
              <div class="sub">${y.attrs ? `<span class="tag">${esc(y.attrs)}</span>` : ''}<span>× ${esc(y.qty)}</span></div></div>
            <div class="lprice">${esc(y.price)}${link ? `<div><a class="btn sm ghost" href="${esc(link)}" title="Open it here: price now, other sellers">Buy again</a></div>` : ''}</div></div>`;
        }).join('')}
        <div class="ofoot"><span class="muted">${o.id ? 'Order ' + esc(o.id) : ''}</span><b>${esc(o.total)}</b>${o.detail ? `<a class="btn sm" href="${esc(o.detail)}">Details &amp; tracking</a>` : ''}</div>
      </div>`).join('');
    }
    viewEl.innerHTML = `<div class="wrap orders">${head}${body}</div>`;
  }

  // ---------------------------------------------------------------- settings
  function openSettings() {
    const opt = (vals, cur) => vals.map((n) => `<option${cur === n ? ' selected' : ''}>${n}</option>`).join('');
    modalEl.innerHTML = `<div class="dialog"><h3>Settings</h3>
      <label>Appearance ${segHtml('theme', settings.theme, [['dark', 'Dark'], ['light', 'Light'], ['system', 'Like the device']])}</label>
      <label>Import charges per customs group and parcel outside EU warehouses: the estimate until AliExpress's exact checkout price has loaded (to AT about 6.36 $, whatever the quantity) <span><input class="field inline num" type="number" step="0.01" min="0" name="duty" value="${settings.duty}"> ${esc(CURRENCY)}</span></label>
      <label>Assume Choice shipping is free (my Choice items reach the threshold) <input type="checkbox" name="choiceFree"${settings.choiceFree ? ' checked' : ''}></label>
      <label>Result pages loaded per search <select class="field inline" name="pages">${opt([1, 2, 3, 4, 5], settings.pages)}</select></label>
      <label>Prices checked automatically per search <select class="field inline" name="autoDetails">${opt([0, 5, 10, 20], settings.autoDetails)}</select></label>
      <label>Listings checked per “same product” round <select class="field inline" name="matchCount">${opt([5, 10, 20], settings.matchCount)}</select></label>
      <label>Saved product details (6 hours) <button class="btn sm" data-act="clear-cache">Clear ${Object.keys(pcache).length}</button></label>
      <div class="note">Ship-to ${esc(REGION)}, currency ${esc(CURRENCY)} and language ${esc(LOCALE)} come from your AliExpress settings. To change them, use “Original site” and the flag menu at the top, then come back.</div>
      <div class="cta"><button class="btn" data-act="original" title="Show this page on the normal AliExpress site">Original site</button><button class="btn primary" data-act="close-modal">Done</button></div></div>`;
    modalEl.classList.add('on');
  }
  function closeModal() { if (modalEl) modalEl.classList.remove('on'); }

  // ---------------------------------------------------------------- events
  function onSubmit(e) {
    const f = e.target.closest('form[data-form=search]');
    if (!f) return;
    e.preventDefault();
    const q = f.querySelector('input[name=q]').value.trim();
    if (!q) return;
    if (app.route && app.route.name === 'search' && q === st.search.query) { runSearch(); return; }
    nav(url.search(q), false, { name: 'search', q });
  }

  function onClick(e) {
    if (e.target === modalEl) { closeModal(); return; }
    const el = e.target.closest('[data-act]');
    if (!el) { const a = e.target.closest('a[href]'); if (a) onLink(e, a); return; }
    const d = el.dataset;
    const S = st.search;
    const T = st.same;
    switch (d.act) {
      case 'open': {
        if (location.hash === OFF) history.replaceState(null, '', location.pathname + location.search);
        openApp(routeFromUrl(location.href) || { name: 'home' });
        break;
      }
      case 'original': goOriginal(); break;
      case 'settings': openSettings(); break;
      case 'close-modal': closeModal(); scheduleRender(); break;
      case 'resume': st.pause = ''; renderBanner(); queue.resume(); break;
      case 'set': {
        if (d.k === 'sort') S.sort = d.v;
        else if (d.k === 'basis') { S.basis = d.v; redriveSearchSoon(); }
        else if (d.k === 'minRating') { S.minRating = +d.v; redriveSearchSoon(); }
        else if (d.k === 'listGroup') { settings.listGroup = d.v; saveSettings(); }
        else if (d.k === 'theme') { settings.theme = d.v; saveSettings(); applyTheme(); }
        el.parentElement.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === el));
        scheduleRender();
        break;
      }
      case 'cat': S.cat = d.v; scheduleRender(); redriveSearchSoon(); break;
      case 'cat-name': nameCat(d.cat); break;
      case 'filters': { const lay = viewEl.querySelector('.layout'); if (lay) lay.classList.toggle('fopen'); break; }
      case 'more-details': driveSearch(10, false); break;
      case 'offtopic': st.search.offtopic = !st.search.offtopic; scheduleRender(); redriveSearchSoon(); break;
      case 'more-results': loadMoreResults(); break;
      case 'details': perr.delete(d.id); getProduct(d.id, 'manual').catch(() => {}).finally(scheduleRender); scheduleRender(); break;
      case 'add': addFromCard(d.id, d.sku, d.ctx); break;
      case 'back': {
        if (app.navs > 0) history.back();
        else if (S.query) nav(url.search(S.query), false, { name: 'search', q: S.query });
        else nav(url.home());
        break;
      }
      case 'img': {
        const m = viewEl.querySelector('.gallery .main img');
        if (m) m.src = d.src;
        viewEl.querySelectorAll('.thumbs button').forEach((b) => b.classList.toggle('on', b === el));
        break;
      }
      case 'chip': {
        const P = T.P;
        if (!P) break;
        const cur = P.skus.find((s) => s.id === T.skuId);
        const s = bestSkuWith(P, new Set((cur && cur.path) || []), d.k);
        if (s) selectSku(s.id);
        break;
      }
      case 'qty': app.qty = Math.max(1, (app.qty || 1) + +d.d); renderBuybox(); break;
      case 'add-cur': if (T.P && T.skuId) { addToBasket(T.P.id, T.skuId, app.qty || 1); } break;
      case 'cart-cur': cartCurrent(); break;
      case 'buy-line': buyLine(+d.i); break;
      case 'cart-all': cartAll(); break;
      case 'orders-reload': app.orders.list = null; loadOrders(); break;
      case 'cart-reload': loadCart(); break;
      case 'cqty': { const x = app.cart.data && app.cart.data.items.find((y) => y.cartId === d.id); if (x) cartQty(d.id, x.qty + +d.d); break; }
      case 'cdel': cartRemove(d.id); break;
      case 'same-more': driveSame(settings.matchCount, false); break;
      case 'same-cands': {
        loadCandidates(T.gen).then(() => driveSame(settings.matchCount, true))
          .catch((err) => { toast('More similar failed: ' + String(err.message || err).slice(0, 60)); T.loading = false; scheduleRender(); });
        break;
      }
      case 'lqty': { const l = basket[+d.i]; if (l) { l.qty = Math.max(1, l.qty + +d.d); saveBasket(); renderList(); } break; }
      case 'del': basket.splice(+d.i, 1); saveBasket(); renderList(); break;
      case 'refresh-basket': toast('Refreshing prices…'); refreshBasket(); break;
      case 'clear-basket': if (confirm('Remove everything from your list?')) { basket = []; saveBasket(); renderList(); } break;
      case 'clear-cache': Object.keys(pcache).forEach((k) => delete pcache[k]); choiceFeeMemo = undefined; store.set('pcache', {}); openSettings(); break;
      default: break;
    }
  }

  let inputTimer;
  function onInput(e) {
    const t = e.target;
    const S = st.search;
    clearTimeout(inputTimer);
    if (t.name === 'variant') inputTimer = setTimeout(() => { S.variant = t.value.trim(); scheduleRender(); redriveSearchSoon(); }, 300);
    else if (t.name === 'maxTotal') inputTimer = setTimeout(() => { S.maxTotal = Math.max(0, +t.value || 0); scheduleRender(); }, 300);
    else if (t.name === 'filter') inputTimer = setTimeout(() => { st.same.filter = t.value; scheduleRender(); redriveSameSoon(); }, 400);
  }

  function onChange(e) {
    const t = e.target;
    const S = st.search;
    switch (t.name) {
      case 'hideAds': settings.hideAds = t.checked; saveSettings(); scheduleRender(); redriveSearchSoon(); break;
      case 'choice': S.choice = t.checked; scheduleRender(); redriveSearchSoon(); break;
      case 'free': S.free = t.checked; scheduleRender(); redriveSearchSoon(); break;
      case 'eu': S.eu = t.checked; scheduleRender(); redriveSearchSoon(); break;
      case 'minScore': settings.minScore = +t.value; saveSettings(); scheduleRender(); redriveSameSoon(); break;
      case 'skuSel': selectSku(t.value); break;
      case 'qty': app.qty = Math.max(1, Math.round(+t.value) || 1); renderBuybox(); break;
      case 'lqty': { const l = basket[+t.dataset.i]; if (l) { l.qty = Math.max(1, Math.round(+t.value) || 1); saveBasket(); renderList(); } break; }
      case 'duty': settings.duty = Math.max(0, +t.value || 0); saveSettings(); scheduleRender(); break;
      case 'cqty': cartQty(t.dataset.id, +t.value); break;
      case 'csel': { const id = t.dataset.id; if (t.checked) app.cart.sel.add(id); else app.cart.sel.delete(id); scheduleRender(); break; }
      case 'cgsel': { String(t.dataset.ids || '').split(',').filter(Boolean).forEach((id) => (t.checked ? app.cart.sel.add(id) : app.cart.sel.delete(id))); scheduleRender(); break; }
      case 'csel-all': { const D = app.cart.data; if (D) D.items.filter((x) => x.valid).forEach((x) => (t.checked ? app.cart.sel.add(x.cartId) : app.cart.sel.delete(x.cartId))); scheduleRender(); break; }
      case 'choiceFree': settings.choiceFree = t.checked; saveSettings(); break;
      case 'pages': settings.pages = +t.value; saveSettings(); break;
      case 'autoDetails': settings.autoDetails = +t.value; saveSettings(); break;
      case 'matchCount': settings.matchCount = +t.value; saveSettings(); break;
      default: break;
    }
  }

  // ---------------------------------------------------------------- boot
  function boot() {
    mount();
    // started before the page exists: if the page rebuilds <html> children, put the app back
    new MutationObserver(() => { if (!host.isConnected) document.documentElement.appendChild(host); })
      .observe(document.documentElement, { childList: true });
    renderLauncher();
    window.addEventListener('popstate', onPop);
    if (location.hash === '#aeh' || location.hash.startsWith('#aeh/')) history.replaceState(null, '', legacyUrl(location.hash)); // old v0.3.0 links
    const r = routeFromUrl(location.href);
    if (r) openApp(r);
    else pillEl.hidden = false;
    // the sign-in state can change in another tab
    document.addEventListener('visibilitychange', () => { if (!document.hidden) renderAccount(); });
    // "/" jumps to the search box, as on most shops
    document.addEventListener('keydown', (e) => {
      if (!app.open || e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = ((e.composedPath()[0] || {}).tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      e.preventDefault();
      const q = root.querySelector('.top input[name=q]');
      if (q) q.focus();
    });
  }
  boot();
  W.__AEH__ = { st, app, settings, cached, getProduct, matchSku, pricing, features, basketSummary, basketDutyGroups, dutyGroups, catLabels, tariff, tg, tlearn, buyItem, fetchQuote, getQuote, quotes, parseMoney, loadCart, version: VERSION }; // for debugging in the console
})();
