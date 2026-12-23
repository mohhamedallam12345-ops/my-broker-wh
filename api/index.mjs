import express from 'express';
import { createClient } from '@supabase/supabase-js';

const GEMINI_KEY = (process.env.GEMINI_API_KEY || '').trim();
const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim();
const SUPABASE_KEY = (process.env.SUPABASE_SECRET_KEY || '').trim();
const APP_PASSWORD = (process.env.APP_PASSWORD || '').trim();

const CUSTOM_MODELS = (process.env.GEMINI_MODELS || '').split(',').map(s => s.trim()).filter(Boolean);
const MODEL_POOLS = {
  text: [...new Set([...CUSTOM_MODELS, 'gemini-helium', 'gemini-flash-latest', 'gemini-flash-lite-latest'])],
  heavy: [...new Set([...CUSTOM_MODELS, 'gemini-helium', 'gemini-flash-latest', 'gemini-pro-latest'])]
};

const VALID_AREAS = [
  'التجمع الخامس', 'القاهرة الجديدة', 'العاصمة الإدارية', 'الشيخ زايد',
  '6 أكتوبر', 'زايد الجديدة', 'أكتوبر الجديدة', 'مستقبل سيتي',
  'الساحل الشمالي', 'العين السخنة', 'الشروق', 'العبور',
  'المعادي', 'مدينة نصر', 'هليوبوليس الجديدة', 'مدينتي', 'أخرى'
];

const AREA_GROUPS = [
  ['التجمع الخامس', 'القاهرة الجديدة', 'مستقبل سيتي', 'مدينتي'],
  ['الشيخ زايد', '6 أكتوبر', 'زايد الجديدة', 'أكتوبر الجديدة'],
  ['الشروق', 'هليوبوليس الجديدة', 'العبور']
];

const ACTIVITY_RE = {
  'تجاري': /(تجاري|محل|محلات|مول|دور\s*أرضي|دور\s*ارضي|صيدلية|كافيه|مطعم|retail|commercial|shop|store|f&b)/i,
  'إداري': /(إداري|اداري|مكتب|مكاتب|مقر|admin|office)/i,
  'طبي': /(طبي|عيادة|عيادات|مركز\s*طبي|medical|clinic)/i,
  'سكني': /(سكني|شقة|شقق|فيلا|فيلات|تاون|توين|دوبلكس|بنتهاوس|استوديو|ستوديو|غرف|كمبوند|كومباوند|residential|apartment|villa|townhouse|twin|duplex|studio)/i,
  'فندقي': /(فندقي|فندق|شاليه|وحدة\s*فندقية|hotel|serviced|chalet|resort)/i
};

const IMMEDIATE_RE = /(استلام\s*فوري|تسليم\s*فوري|استلام\s*فورى|تسليم\s*فورى|فوري|فورى|جاهز\s*للاستلام|جاهزة\s*للاستلام|عاين\s*وحدتك|مبني\s*بالفعل|قائم\s*بالفعل|متأجر|مؤجر|عقد\s*إيجار|عقد\s*ايجار|ready\s*to\s*move|immediate|rtm)/i;
const NEAR_DELIVERY_RE = /(استلام\s*(خلال\s*)?(سنة|عام|6\s*شهور|ست\s*شهور|شهور|2026|2027)|تسليم\s*(سنة|2026|2027))/i;
const CASH_RE = /(كاش|cash|خصم\s*كاش|كاش\s*ديسكاونت)/i;

const modelCooldownUntil = new Map();
const deadModels = new Set();
const noSearchModels = new Set();
let lastUsedModel = MODEL_POOLS.text[0];
let modelsDiscovered = false;

const supabase = SUPABASE_URL && SUPABASE_KEY ? createClient(SUPABASE_URL, SUPABASE_KEY) : null;

function cleanBrokerName(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/^(خاص|private)\s*:\s*/i, '');
  s = s.replace(/\s*[&+x\/|–-]\s*(b\.?\s*[ae]?l?m[ae]?t[ae]?r|balmetr|belmetr|بالمتر|green|جرين|brokers?|sales|team|group|جروب).*$/i, '');
  s = s.replace(/^(b\.?\s*[ae]?l?m[ae]?t[ae]?r|balmetr|belmetr|بالمتر|green|جرين)\s*[&+x\/|–-]\s*/i, '');
  s = s.replace(/\b(b\.?\s*[ae]?l?m[ae]?t[ae]?r|balmetr|belmetr)\b/ig, '');
  s = s.replace(/(بالمتر)/g, '');
  return s.replace(/\s{2,}/g, ' ').replace(/^[\s&+x\/|–-]+|[\s&+x\/|–-]+$/g, '').trim();
}

function cleanMapsQuery(parts) {
  const cleaned = parts
    .map(p => cleanBrokerName(p))
    .filter(p => p && p !== 'أخرى' && p !== 'غير محدد' && p !== 'مختلط');
  const unique = [...new Set(cleaned)];
  return unique.length ? `${unique.join(' ')} Egypt` : null;
}

function buildMapsUrl(query) {
  const q = String(query || '').trim();
  return q ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}` : null;
}

function normalizeWhatsAppPitch(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/\r/g, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^\s*---+\s*$/gm, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^\s*•\s*اللوكيشن\s*:?\s*$/gm, '')
    .replace(/\s*[&+]\s*(b\.?\s*[ae]?l?m[ae]?t[ae]?r|balmetr|belmetr|بالمتر|green)\b/ig, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractJsonObject(raw) {
  if (!raw) return {};
  const cleaned = raw.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
  try { return JSON.parse(cleaned); } catch {
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (m) { try { return JSON.parse(m[0]); } catch {} }
    return {};
  }
}

async function discoverModels() {
  if (modelsDiscovered || !GEMINI_KEY) return;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${GEMINI_KEY}`);
    if (!res.ok) return;
    const data = await res.json();
    const excludeRe = /embedding|imagen|image|veo|tts|audio|live|aqa|robotics|computer-use|deep-research|customtools|transcribe|translate|med|shield|learnlm|gemma|2\.0-flash|2\.5-flash/i;
    const valid = (data.models || [])
      .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map(m => String(m.name || '').replace(/^models\//, ''))
      .filter(name => name.startsWith('gemini-') && !excludeRe.test(name) && !deadModels.has(name));

    const scoreText = n => n === 'gemini-helium' ? 1 : /flash-lite/i.test(n) ? 2 : /gemini-3.*flash/i.test(n) ? 3 : /flash-latest/i.test(n) ? 4 : 5;
    const scoreHeavy = n => /gemini-3.*flash/i.test(n) ? 1 : n === 'gemini-helium' ? 2 : /flash-latest/i.test(n) ? 3 : /pro/i.test(n) ? 4 : 5;

    MODEL_POOLS.text = [...new Set([...CUSTOM_MODELS, 'gemini-helium', ...[...valid].sort((a, b) => scoreText(a) - scoreText(b)), 'gemini-flash-latest'])].filter(m => !deadModels.has(m));
    MODEL_POOLS.heavy = [...new Set([...CUSTOM_MODELS, ...[...valid].sort((a, b) => scoreHeavy(a) - scoreHeavy(b)), 'gemini-helium', 'gemini-flash-latest'])].filter(m => !deadModels.has(m));
    modelsDiscovered = true;
  } catch {}
}

function getLiveModels(tier = 'text', useSearch = false) {
  const pool = (MODEL_POOLS[tier] || MODEL_POOLS.text).filter(m => !deadModels.has(m) && (!useSearch || !noSearchModels.has(m)));
  const fallback = pool.length ? pool : (useSearch ? [] : ['gemini-helium']);
  const now = Date.now();
  return [
    ...fallback.filter(m => (modelCooldownUntil.get(m) || 0) <= now),
    ...fallback.filter(m => (modelCooldownUntil.get(m) || 0) > now).sort((a, b) => (modelCooldownUntil.get(a) || 0) - (modelCooldownUntil.get(b) || 0))
  ];
}

async function callGemini({ systemPrompt, parts, jsonMode = false, useSearch = false, tier = 'text', temperature = 0.1 }) {
  if (!GEMINI_KEY) throw new Error('GEMINI_API_KEY is missing in Vercel.');
  if (!modelsDiscovered) await discoverModels();
  let lastErr = null;

  for (const model of getLiveModels(tier, useSearch)) {
    if (deadModels.has(model)) continue;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_KEY}`;
    const generationConfig = { temperature };
    if (jsonMode && !useSearch) generationConfig.responseMimeType = 'application/json';
    const body = { contents: [{ role: 'user', parts }], generationConfig };
    if (systemPrompt) body.system_instruction = { parts: [{ text: systemPrompt }] };
    if (useSearch) body.tools = [{ google_search: {} }];

    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (res.ok) {
        const data = await res.json();
        const raw = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
        lastUsedModel = model;
        return jsonMode ? extractJsonObject(raw) : (raw || null);
      }
      const errText = await res.text();
      lastErr = new Error(`Gemini (${model}) HTTP ${res.status}: ${errText.slice(0, 140)}`);
      if (res.status === 404 || /no longer available|not found|not supported/i.test(errText)) { deadModels.add(model); continue; }
      if (res.status === 429 || res.status === 503 || res.status === 500) { modelCooldownUntil.set(model, Date.now() + 45000); continue; }
      if (res.status === 400 && useSearch) { noSearchModels.add(model); continue; }
      throw lastErr;
    } catch (err) {
      lastErr = err;
      if (/HTTP 400/.test(err.message) && !useSearch) throw err;
    }
  }
  throw lastErr || new Error('Gemini models are temporarily busy.');
}

async function lookupEgyptRealEstate({ groupName = '', developerName = '', projectName = '', sampleText = '' }) {
  const cleanGrp = cleanBrokerName(groupName);
  const cleanDev = cleanBrokerName(developerName);
  const cleanPrj = cleanBrokerName(projectName);

  const prompt = `أنت خبير في السوق العقاري المصري. حدد البيانات الدقيقة للكيان/المشروع ده:
اسم الجروب: ${cleanGrp || 'غير متوفر'}
المطور: ${cleanDev || 'غير متوفر'}
المشروع: ${cleanPrj || 'غير متوفر'}
مقتطف: ${(sampleText || '').slice(0, 300)}

رد بـ JSON صافي فقط:
{
  "developer_name": "اسم المطور الرسمي بدون أي اسم شركة بروكريدج زي Green أو b.elmetr أو بالمتر",
  "project_name": "اسم المشروع الرسمي لو واضح أو null",
  "area": "واحدة فقط من: ${VALID_AREAS.join(' | ')}",
  "sub_area": "الحي أو المنطقة الدقيقة (R8 / R7 / الداون تاون / المستثمرين / بيت الوطن / محور بن زايد...) أو null",
  "activity_type": "سكني | تجاري | إداري | طبي | فندقي | مختلط",
  "maps_query": "جملة بحث قصيرة بالإنجليزي لفتح موقع المشروع على Google Maps (مثلاً: Degla Square Maadi Egypt)"
}`;

  let info = null;
  try {
    info = await callGemini({ parts: [{ text: prompt }], jsonMode: true, useSearch: true, tier: 'heavy' });
  } catch {}
  if (!info || !Object.keys(info).length) {
    info = await callGemini({ parts: [{ text: prompt }], jsonMode: true, useSearch: false, tier: 'text' });
  }

  return {
    developer_name: cleanBrokerName(info?.developer_name || cleanDev || cleanGrp) || null,
    project_name: cleanBrokerName(info?.project_name) || null,
    area: VALID_AREAS.includes(info?.area) ? info.area : null,
    sub_area: (info?.sub_area || '').trim() || null,
    activity_type: (info?.activity_type || '').trim() || null,
    maps_url: info?.maps_query ? buildMapsUrl(info.maps_query) : null
  };
}

const CLIENT_PITCH_PROMPT = `أنت مستشار عقاري مصري شاطر. اكتب رسالة واتساب قصيرة وشيك بالعربي (عامية مهنية راقية) جاهزة تتبعت للعميل مباشرة من غير أي تعديل، اعتماداً على العروض المتاحة فقط (ممنوع تأليف أي رقم).

الشكل المطلوب بالظبط:
سطر ترحيب قصير جداً (مثلاً: أهلاً بحضرتك يا فندم، بناءً على طلبك دي أنسب الفرص المتاحة حالياً:)

بعدين لكل مشروع بلوك نظيف مفصول بسطر فاضي (ابدأ بكلمة "مشروع" بالعربي عشان الاتجاه يثبت يمين):
• مشروع *اسم المشروع* — اسم المطور
- الموقع: المنطقة (اكتبها بس لو معروفة، ممنوع تكتب "أخرى")
- النوع والمساحة: ... (لو موجودين)
- السعر: ... ج.م (لو موجود، ولو فيه خصم كاش اذكره)
- السداد والاستلام: ...

سطر ختامي بسيط يسأله أي مشروع أنسب له عشان نبعتله البروشور واللوكيشن ونرتب معاينة.

قواعد صارمة جداً:
- اعرض كل المشاريع المرسلة لك في العروض المتاحة (لا تختصرها لمشروع واحد).
- ممنوع نهائياً تحط أي روابط (لا روابط Google Maps ولا غيرها) جوه الرسالة.
- ممنوع تستخدم نجمتين (**) — استخدم نجمة واحدة بس (*الاسم*) عشان تطلع Bold مظبوط على الواتساب.
- ممنوع تذكر أسماء شركات بروكريدج أو أرقام سيلز أو أسماء جروبات أو كلمة "أخرى" أو "غير محدد" أو خطوط فاصلة (---).`;

function sanitizeOfferForDisplay(o, g) {
  const cleanDev = cleanBrokerName(o.developer_name) || cleanBrokerName(g?.default_developer) || o.developer_name || '';
  const cleanProj = cleanBrokerName(o.project_name) || cleanBrokerName(g?.default_project) || o.project_name || 'غير محدد';
  const area = (o.area && o.area !== 'أخرى') ? o.area : (g?.default_area || 'أخرى');
  const locDetails = o.location_details || (area !== 'أخرى' && g?.default_sub_area ? `${area} — ${g.default_sub_area}` : null);
  const mapsQ = cleanMapsQuery([cleanProj, cleanDev, area]);
  const existingMaps = o.maps_url || g?.maps_url || '';
  const hasDirtyMaps = /b\.?e?lmetr|balmetr|%D8%A3%D8%AE%D8%B1%D9%89/i.test(existingMaps);

  return {
    ...o,
    developer_name: cleanDev,
    project_name: cleanProj,
    area,
    location_details: locDetails,
    activity_type: (o.activity_type && o.activity_type !== 'مختلط') ? o.activity_type : (g?.default_activity || o.activity_type || 'مختلط'),
    group_name: o.group_name || g?.group_name || null,
    group_invite_url: g?.group_invite_url || null,
    maps_url: (!existingMaps || hasDirtyMaps) ? buildMapsUrl(mapsQ) : existingMaps
  };
}

// ---------- Smart Hybrid Matcher (Fixes SQL null-column & mixed-use drops) ----------
function getSisterAreas(requestedAreas) {
  const set = new Set();
  for (const a of requestedAreas || []) {
    for (const grp of AREA_GROUPS) {
      if (grp.includes(a)) grp.forEach(x => set.add(x));
    }
  }
  return set;
}

function smartMatchOffers(offers, filters, rawQuery) {
  const reqAreas = Array.isArray(filters.areas) ? filters.areas.filter(a => a && a !== 'أخرى') : [];
  const sisterAreas = getSisterAreas(reqAreas);
  const reqActivity = (filters.activity || '').trim() || null;
  const reqUnit = (filters.unit_type || '').trim() || null;
  const maxPrice = Number(filters.max_total_price) || null;
  const maxDP = Number(filters.max_down_payment) || null;
  const minYears = Number(filters.min_installment_years) || null;
  const maxDelivery = filters.max_delivery_years !== null && filters.max_delivery_years !== undefined && filters.max_delivery_years !== ''
    ? Number(filters.max_delivery_years)
    : null;
  const isCash = Boolean(filters.is_cash) || CASH_RE.test(rawQuery);
  const keywords = Array.isArray(filters.keywords) ? filters.keywords.filter(Boolean) : [];

  const scored = [];

  for (const o of offers) {
    const hay = [
      o.project_name, o.developer_name, o.area, o.location_details,
      o.activity_type, o.unit_type, o.payment_notes, o.summary_for_search, o.raw_excerpt
    ].filter(Boolean).join(' ');

    let score = 0;
    let isClose = false;

    // 1) فلتر المنطقة (مع دعم المناطق المتقاربة مثل زايد/أكتوبر والتجمع/القاهرة الجديدة)
    if (reqAreas.length > 0) {
      const exactArea = reqAreas.includes(o.area) || reqAreas.some(a => hay.includes(a));
      const nearArea = !exactArea && (sisterAreas.has(o.area) || [...sisterAreas].some(a => hay.includes(a)));
      if (exactArea) score += 30;
      else if (nearArea) { score += 14; isClose = true; }
      else continue;
    }

    // 2) فلتر النشاط ونوع الوحدة (مع دعم المولات المسجلة "مختلط" وفيها محلات/مكاتب/عيادات)
    if (reqActivity) {
      const actRe = ACTIVITY_RE[reqActivity];
      const exactAct = o.activity_type === reqActivity || (reqUnit && o.unit_type === reqUnit);
      const mixedMatch = !exactAct && (o.activity_type === 'مختلط' || !o.activity_type) && actRe && actRe.test(hay);
      const unitTextMatch = !exactAct && !mixedMatch && actRe && actRe.test(`${o.unit_type || ''} ${o.payment_notes || ''}`);
      if (exactAct) score += 30;
      else if (mixedMatch) score += 22;
      else if (unitTextMatch) { score += 15; isClose = true; }
      else continue;
    } else if (reqUnit) {
      if (o.unit_type === reqUnit || hay.includes(reqUnit)) score += 25;
      else continue;
    }

    if (reqUnit && (o.unit_type === reqUnit || hay.includes(reqUnit))) {
      score += 12;
    }

    // 3) فلتر الاستلام (بيفحص عمود delivery_years + النص الأصلي وملاحظات السداد)
    const hasImmediateText = IMMEDIATE_RE.test(hay);
    const hasNearText = NEAR_DELIVERY_RE.test(hay);
    const delivNum = o.delivery_years !== null && o.delivery_years !== undefined && o.delivery_years !== ''
      ? Number(o.delivery_years)
      : null;

    if (maxDelivery === 0) {
      if (delivNum === 0 || hasImmediateText) {
        score += 32;
      } else if ((delivNum !== null && delivNum <= 1) || hasNearText) {
        score += 10;
        isClose = true;
      } else if (delivNum !== null && delivNum > 1) {
        continue;
      } else {
        // الاستلام مش مذكور خالص في العرض
        score -= 8;
        isClose = true;
      }
    } else if (maxDelivery !== null && maxDelivery > 0) {
      if (delivNum === 0 || hasImmediateText) score += 20;
      else if (delivNum !== null && delivNum <= maxDelivery) score += 20;
      else if (delivNum !== null && delivNum <= maxDelivery + 1) { score += 8; isClose = true; }
      else if (delivNum !== null) continue;
    }

    // 4) فلتر الميزانية والسعر (مع حساب سعر الكاش لو فيه خصم كاش)
    const totalPrice = Number(o.total_price_min) || 0;
    const cashDisc = Number(o.cash_discount_pct) || 0;
    const effectiveCashPrice = (totalPrice && cashDisc > 0 && cashDisc < 70)
      ? Math.round(totalPrice * (1 - cashDisc / 100))
      : totalPrice;
    const dpMin = Number(o.down_payment_min) || ((totalPrice && Number(o.down_payment_pct)) ? Math.round(totalPrice * Number(o.down_payment_pct) / 100) : 0);

    if (maxPrice) {
      const refPrice = isCash ? effectiveCashPrice : totalPrice;
      if (refPrice > 0) {
        if (refPrice <= maxPrice) {
          score += 28;
        } else if (refPrice <= maxPrice * 1.2) {
          score += 12;
          isClose = true;
        } else if (isCash && !cashDisc && refPrice <= maxPrice * 1.38) {
          // سعر التقسيط أعلى شوية بس مع خصم الكاش المعتاد (25-35%) يدخل في الميزانية
          score += 6;
          isClose = true;
        } else {
          continue;
        }
      } else if (dpMin > 0 && dpMin <= maxPrice) {
        score += 4;
        isClose = true;
      } else {
        continue;
      }
    }

    if (maxDP && !isCash) {
      if (dpMin > 0) {
        if (dpMin <= maxDP) score += 26;
        else if (dpMin <= maxDP * 1.25) { score += 10; isClose = true; }
        else continue;
      } else if (totalPrice > 0 && totalPrice <= maxDP) {
        score += 20;
      } else {
        score -= 4;
        isClose = true;
      }
    }

    // 5) فلتر سنين التقسيط أو أفضلية الكاش
    if (isCash) {
      if (CASH_RE.test(hay) || cashDisc > 0 || (totalPrice > 0 && dpMin === totalPrice)) {
        score += 16;
      }
    } else if (minYears) {
      const yrs = Number(o.installment_years_max) || 0;
      if (yrs >= minYears) score += 18;
      else if (yrs >= minYears - 1 && yrs > 0) { score += 7; isClose = true; }
      else if (yrs > 0 && yrs < minYears - 2) continue;
    }

    // 6) كلمات إضافية (زي متأجر، عائد، تشطيب، ريسيل...)
    for (const kw of keywords) {
      if (kw.length >= 2 && hay.toLowerCase().includes(kw.toLowerCase())) score += 7;
    }

    // استبعاد العروض اللي الاستلام فيها مجهول لو لقينا عروض استلام فوري حقيقية كافية
    const missingImmediate = maxDelivery === 0 && !(delivNum === 0 || hasImmediateText || (delivNum !== null && delivNum <= 1) || hasNearText);

    scored.push({
      ...o,
      _score: score,
      _missingImmediate: missingImmediate,
      match_tier: isClose ? 'Close Match' : 'Exact Match'
    });
  }

  // لو في عروض استلام فوري/قريب فعلاً، نستبعد اللي الاستلام فيها مجهول تماماً
  const withKnownDeliv = scored.filter(x => !x._missingImmediate);
  const pool = withKnownDeliv.length >= 2 ? withKnownDeliv : scored;

  pool.sort((a, b) => {
    if (a.match_tier !== b.match_tier) return a.match_tier === 'Exact Match' ? -1 : 1;
    if (b._score !== a._score) return b._score - a._score;
    return new Date(b.source_updated_at || 0).getTime() - new Date(a.source_updated_at || 0).getTime();
  });

  // منع تكرار نفس المشروع عشان العميل يشوف مشاريع متنوعة (لحد 8 مشاريع)
  const seenProjects = new Set();
  const diverse = [];
  for (const item of pool) {
    const pKey = item.project_name && item.project_name !== 'غير محدد'
      ? `${item.project_name.toLowerCase()}|${(item.developer_name || '').toLowerCase()}`
      : `id:${item.id}`;
    if (seenProjects.has(pKey)) continue;
    seenProjects.add(pKey);
    const { _score, _missingImmediate, ...cleanItem } = item;
    diverse.push(cleanItem);
    if (diverse.length >= 8) break;
  }

  return diverse;
}

const app = express();
app.use(express.json({ limit: '4mb' }));
app.get(['/health', '/api/health'], (_req, res) => res.status(200).send('OK'));

function requireAuth(req, res, next) {
  if (!APP_PASSWORD) return next();
  if ((req.headers['x-app-password'] || '').trim() !== APP_PASSWORD) {
    return res.status(401).json({ error: 'Invalid access password.', needsAuth: true });
  }
  next();
}

app.get('/api/status', requireAuth, async (_req, res) => {
  try {
    const [{ count: offersCount }, { data: groups }, { data: recent }] = await Promise.all([
      supabase.from('market_offers').select('*', { count: 'exact', head: true }).eq('status', 'active'),
      supabase.from('whatsapp_groups').select('id, group_jid, group_name, default_developer, default_project, default_area, default_sub_area, default_activity, maps_url, group_invite_url, profile_learned').order('group_name'),
      supabase.from('market_offers')
        .select('id, group_id, group_name, developer_name, project_name, area, location_details, maps_url, activity_type, unit_type, area_sqm_min, area_sqm_max, total_price_min, down_payment_min, down_payment_pct, installment_years_max, delivery_years, cash_discount_pct, payment_notes, summary_for_search, raw_excerpt, contact_name, contact_phone, source_updated_at')
        .eq('status', 'active')
        .order('source_updated_at', { ascending: false })
        .limit(80)
    ]);

    const groupMap = new Map((groups || []).map(g => [g.id, g]));
    const enrichedRecent = (recent || []).map(o => sanitizeOfferForDisplay(o, groupMap.get(o.group_id)));

    res.json({
      offersCount: offersCount || 0,
      groupsCount: (groups || []).length,
      activeModel: lastUsedModel,
      groups: groups || [],
      recent: enrichedRecent
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/groups/update', requireAuth, async (req, res) => {
  try {
    const { id, default_developer, default_project, default_area, default_sub_area, default_activity, maps_url, group_invite_url, applyToOffers } = req.body || {};
    if (!id) return res.status(400).json({ error: 'Missing group id' });

    const cleanDev = cleanBrokerName(default_developer);
    const cleanPrj = cleanBrokerName(default_project);
    const finalMaps = (maps_url || '').trim() || buildMapsUrl(cleanMapsQuery([cleanPrj, cleanDev, default_sub_area, default_area]));

    const payload = {
      default_developer: cleanDev || null,
      default_project: cleanPrj || null,
      default_area: (default_area || '').trim() || null,
      default_sub_area: (default_sub_area || '').trim() || null,
      default_activity: (default_activity || '').trim() || null,
      maps_url: finalMaps,
      group_invite_url: (group_invite_url || '').trim() || null,
      profile_learned: true
    };

    const { error } = await supabase.from('whatsapp_groups').update(payload).eq('id', id);
    if (error) throw error;

    if (applyToOffers) {
      const offerUpdate = {};
      if (payload.default_developer) offerUpdate.developer_name = payload.default_developer;
      if (payload.default_area && payload.default_area !== 'أخرى') {
        offerUpdate.area = payload.default_area;
        offerUpdate.location_details = [payload.default_area, payload.default_sub_area].filter(Boolean).join(' — ');
      }
      if (payload.default_activity) offerUpdate.activity_type = payload.default_activity;
      if (payload.maps_url) offerUpdate.maps_url = payload.maps_url;
      if (Object.keys(offerUpdate).length) {
        await supabase.from('market_offers').update(offerUpdate).eq('group_id', id).eq('status', 'active');
      }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/enrich-batch', requireAuth, async (_req, res) => {
  try {
    let fixedGroups = 0;
    let fixedOffers = 0;

    const { data: unlearned } = await supabase
      .from('whatsapp_groups')
      .select('id, group_jid, group_name')
      .or('profile_learned.is.null,profile_learned.eq.false')
      .like('group_jid', '%@g.us')
      .limit(3);

    for (const g of unlearned || []) {
      const learned = await lookupEgyptRealEstate({ groupName: g.group_name });
      const upd = {
        default_developer: learned.developer_name,
        default_project: learned.project_name,
        default_area: learned.area && learned.area !== 'أخرى' ? learned.area : null,
        default_sub_area: learned.sub_area,
        default_activity: learned.activity_type,
        maps_url: learned.maps_url,
        profile_learned: true
      };
      await supabase.from('whatsapp_groups').update(upd).eq('id', g.id);
      fixedGroups++;

      const offerUpd = { group_name: g.group_name };
      if (upd.default_developer) offerUpd.developer_name = upd.default_developer;
      if (upd.default_area) {
        offerUpd.area = upd.default_area;
        offerUpd.location_details = [upd.default_area, upd.default_sub_area].filter(Boolean).join(' — ');
      }
      if (upd.maps_url) offerUpd.maps_url = upd.maps_url;

      await supabase.from('market_offers').update(offerUpd).eq('group_id', g.id).eq('area', 'أخرى');
      if (upd.default_developer || upd.maps_url) {
        const cleanUpd = { group_name: g.group_name };
        if (upd.default_developer) cleanUpd.developer_name = upd.default_developer;
        if (upd.maps_url) cleanUpd.maps_url = upd.maps_url;
        await supabase.from('market_offers').update(cleanUpd).eq('group_id', g.id).is('maps_url', null);
      }
    }

    if (!unlearned || !unlearned.length) {
      const { data: needsFix } = await supabase
        .from('market_offers')
        .select('id, group_id, group_name, developer_name, project_name, area, activity_type, raw_excerpt, maps_url')
        .eq('status', 'active')
        .or('area.eq.أخرى,maps_url.is.null')
        .limit(3);

      for (const o of needsFix || []) {
        const cleanDev = cleanBrokerName(o.developer_name);
        const cleanProj = cleanBrokerName(o.project_name);
        const loc = await lookupEgyptRealEstate({
          developerName: cleanDev,
          projectName: cleanProj !== 'غير محدد' ? cleanProj : '',
          groupName: o.group_name || '',
          sampleText: o.raw_excerpt || ''
        });
        const newArea = (o.area && o.area !== 'أخرى') ? o.area : (loc.area || 'أخرى');
        const newDev = loc.developer_name || cleanDev || o.developer_name;
        const newProj = (cleanProj && cleanProj !== 'غير محدد') ? cleanProj : (loc.project_name || o.project_name);
        const newMaps = loc.maps_url || buildMapsUrl(cleanMapsQuery([newProj, newDev, newArea]));
        const locDet = [newArea !== 'أخرى' ? newArea : null, loc.sub_area].filter(Boolean).join(' — ') || null;

        await supabase.from('market_offers').update({
          developer_name: newDev,
          project_name: newProj,
          area: newArea,
          location_details: locDet,
          maps_url: newMaps,
          activity_type: (o.activity_type === 'مختلط' && loc.activity_type) ? loc.activity_type : o.activity_type
        }).eq('id', o.id);
        fixedOffers++;
      }
    }

    const [{ count: remGroups }, { count: remOffers }] = await Promise.all([
      supabase.from('whatsapp_groups').select('*', { count: 'exact', head: true }).or('profile_learned.is.null,profile_learned.eq.false').like('group_jid', '%@g.us'),
      supabase.from('market_offers').select('*', { count: 'exact', head: true }).eq('status', 'active').or('area.eq.أخرى,maps_url.is.null')
    ]);

    res.json({ fixedGroups, fixedOffers, remainingGroups: remGroups || 0, remainingOffers: remOffers || 0, model: lastUsedModel });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/match', requireAuth, async (req, res) => {
  try {
    const query = (req.body?.query || '').trim();
    if (!query) return res.status(400).json({ error: 'Please enter a client request first.' });

    const parsePrompt = `حوّل ريكويست العميل العقاري المصري لـ JSON للبحث بدقة:
{
  "areas": ["من القائمة فقط: ${VALID_AREAS.join('، ')} — أو [] لو مش محددة"],
  "activity": "سكني | تجاري | إداري | طبي | فندقي | null",
  "unit_type": "شقة | فيلا | محل | مكتب | عيادة | شاليه | وحدة فندقية | null",
  "max_total_price": null,
  "max_down_payment": null,
  "min_installment_years": null,
  "max_delivery_years": null,
  "is_cash": false,
  "keywords": ["كلمات إضافية مهمة زي متأجر أو عائد أو تشطيب"]
}
قواعد:
- الأرقام بالجنيه المصري (10 مليون = 10000000، 700 ألف = 700000).
- لو العميل قال "كاش بحدود 10 مليون"، خلي is_cash = true و max_total_price = 10000000 و max_down_payment = null.
- لو قال "استلام فوري"، خلي max_delivery_years = 0.
- لو قال "محل"، خلي activity = "تجاري" و unit_type = "محل".`;

    const [filters, offersRes, groupsRes] = await Promise.all([
      callGemini({ systemPrompt: parsePrompt, parts: [{ text: query }], jsonMode: true, tier: 'text' }),
      supabase
        .from('market_offers')
        .select('id, group_id, group_name, developer_name, project_name, area, location_details, maps_url, activity_type, unit_type, area_sqm_min, area_sqm_max, total_price_min, down_payment_min, down_payment_pct, installment_years_max, delivery_years, cash_discount_pct, payment_notes, summary_for_search, raw_excerpt, contact_name, contact_phone, source_updated_at')
        .eq('status', 'active')
        .order('source_updated_at', { ascending: false })
        .limit(1200),
      supabase
        .from('whatsapp_groups')
        .select('id, group_name, default_developer, default_project, default_area, default_sub_area, default_activity, group_invite_url, maps_url')
    ]);

    if (offersRes.error) throw offersRes.error;
    const gMap = new Map((groupsRes.data || []).map(g => [g.id, g]));
    const sanitizedPool = (offersRes.data || []).map(o => sanitizeOfferForDisplay(o, gMap.get(o.group_id)));

    const matches = smartMatchOffers(sanitizedPool, filters || {}, query);

    const summaryParts = [];
    if (filters?.activity) summaryParts.push(filters.activity);
    if (filters?.unit_type) summaryParts.push(filters.unit_type);
    if (Array.isArray(filters?.areas) && filters.areas.length) summaryParts.push(filters.areas.join(' / '));
    if (filters?.is_cash) summaryParts.push('Cash');
    if (filters?.max_total_price) summaryParts.push(`≤ ${(Number(filters.max_total_price) / 1000000).toFixed(1).replace(/\.0$/, '')}M`);
    if (filters?.max_down_payment && !filters?.is_cash) summaryParts.push(`DP ≤ ${Math.round(Number(filters.max_down_payment) / 1000)}K`);
    if (filters?.max_delivery_years === 0) summaryParts.push('Immediate Delivery');
    else if (filters?.max_delivery_years) summaryParts.push(`Delivery ≤ ${filters.max_delivery_years}y`);

    let advice = '';
    if (matches.length > 0) {
      const cleanList = matches.slice(0, 6).map(m => ({
        project_name: m.project_name !== 'غير محدد' ? m.project_name : null,
        developer_name: m.developer_name !== 'غير محدد' ? m.developer_name : null,
        location: m.location_details || (m.area !== 'أخرى' ? m.area : null),
        activity_type: m.activity_type,
        unit_type: m.unit_type,
        area_sqm_min: m.area_sqm_min,
        area_sqm_max: m.area_sqm_max,
        total_price_min: m.total_price_min,
        cash_discount_pct: m.cash_discount_pct,
        down_payment_min: m.down_payment_min,
        down_payment_pct: m.down_payment_pct,
        installment_years_max: m.installment_years_max,
        delivery_years: m.delivery_years,
        payment_notes: m.payment_notes,
        match_tier: m.match_tier
      }));
      const rawAdvice = await callGemini({
        systemPrompt: CLIENT_PITCH_PROMPT,
        parts: [{ text: `طلب العميل: ${query}\n\nالعروض المتاحة (${cleanList.length} مشاريع — اذكرهم كلهم في الرسالة):\n${JSON.stringify(cleanList, null, 2)}` }],
        jsonMode: false, tier: 'heavy', temperature: 0.2
      });
      advice = normalizeWhatsAppPitch(rawAdvice);
    }

    res.json({
      filters,
      matches,
      advice,
      meta: {
        totalScanned: sanitizedPool.length,
        matchedCount: matches.length,
        filterSummary: summaryParts.join(' · ')
      },
      model: lastUsedModel
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/', (_req, res) => {
  res.send(`<!doctype html>
<html lang="en" dir="ltr">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
  <title>Broker Desk — Smart Inventory</title>
  <style>
    :root{--bg:#09090b;--surface:#111216;--s2:#171920;--border:#23262f;--bh:#353a48;--text:#f4f4f5;--t2:#a1a1aa;--muted:#71717a;--map:#60a5fa;--wa:#34d399}
    *{box-sizing:border-box}
    html,body{overflow-x:hidden}
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif;background:var(--bg);color:var(--text);margin:0;padding:16px 12px 54px}
    .wrap{max-width:860px;margin:0 auto;width:100%}
    .topbar{display:flex;justify-content:space-between;align-items:flex-end;gap:12px;flex-wrap:wrap;padding-bottom:14px;border-bottom:1px solid var(--border);margin-bottom:14px}
    h1{margin:0;font-size:19px;font-weight:600}
    .sub{font-size:12px;color:var(--muted);margin-top:2px}
    .metrics{display:flex;gap:7px;flex-wrap:wrap}
    .pill{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:5px 10px;font-size:12px;color:var(--t2)}
    .pill strong{color:var(--text)}
    .tabs{display:flex;gap:8px;margin-bottom:14px}
    .tab{background:var(--surface);border:1px solid var(--border);color:var(--t2);padding:8px 14px;border-radius:9px;font-size:13px;font-weight:600;cursor:pointer}
    .tab.active{background:var(--text);color:var(--bg);border-color:var(--text)}
    .card{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:15px;margin-bottom:13px;overflow:hidden}
    .head{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:11px}
    .title{margin:0;font-size:14px;font-weight:600}
    textarea,input,select{width:100%;background:#0b0c0f;color:var(--text);border:1px solid var(--border);border-radius:8px;padding:9px 11px;font-size:13.5px;font-family:inherit;outline:none}
    textarea:focus,input:focus,select:focus{border-color:#4b5263}
    textarea{min-height:80px;resize:vertical}
    .btn{display:inline-flex;align-items:center;gap:5px;border-radius:7px;padding:7px 12px;font-size:12.5px;font-weight:600;cursor:pointer;border:1px solid transparent;text-decoration:none;font-family:inherit}
    .btn-p{background:var(--text);color:var(--bg)}
    .btn-g{background:var(--s2);color:var(--text);border-color:var(--border)}
    .btn-map{background:rgba(59,130,246,.1);color:var(--map);border-color:rgba(59,130,246,.3)}
    .btn-wa{background:rgba(16,185,129,.1);color:var(--wa);border-color:rgba(16,185,129,.3)}
    .btn-sm{padding:5px 9px;font-size:11.5px}
    .btn:disabled{opacity:.45;cursor:wait}
    .pitch{
      background:#0e1513;
      border:1px solid rgba(52,211,153,.22);
      border-radius:10px;
      padding:14px 15px;
      direction:rtl;
      text-align:right;
      white-space:pre-wrap;
      overflow-wrap:anywhere;
      word-break:break-word;
      line-height:1.85;
      font-size:14.5px;
      color:#f1f5f9;
    }
    .pitch strong{color:#ffffff;font-weight:700}
    .list{display:flex;flex-direction:column;gap:10px}
    .offer{background:#0c0d10;border:1px solid var(--border);border-radius:10px;padding:13px;overflow:hidden}
    .otop{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;direction:rtl;text-align:right;margin-bottom:9px}
    .oname{font-size:15px;font-weight:600;overflow-wrap:anywhere}
    .odev{font-size:12.5px;color:var(--t2);margin-top:2px;overflow-wrap:anywhere}
    .tags{display:flex;gap:5px;flex-wrap:wrap;justify-content:flex-end;flex-shrink:0;max-width:48%}
    .tag{font-size:11px;padding:3px 7px;border-radius:6px;background:var(--s2);border:1px solid var(--border);color:var(--t2)}
    .tag-grp{color:#e4e4e7;border-color:#353a48}
    .tag-exact{color:#34d399;border-color:rgba(16,185,129,.35);background:rgba(16,185,129,.08)}
    .tag-close{color:#fbbf24;border-color:rgba(251,191,36,.32);background:rgba(251,191,36,.08)}
    .specs{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;padding:9px 0;border-top:1px solid #1b1e25;border-bottom:1px solid #1b1e25}
    .sl{font-size:10.5px;color:var(--muted);text-transform:uppercase}
    .sv{font-size:13px;font-weight:600;margin-top:2px}
    .notes{direction:rtl;text-align:right;font-size:12.5px;color:var(--t2);line-height:1.6;margin-top:8px;overflow-wrap:anywhere}
    .rawbox{display:none;margin-top:9px;background:#09090b;border:1px dashed var(--bh);border-radius:8px;padding:10px;direction:rtl;text-align:right;font-size:12.5px;color:#d4d4d8;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;line-height:1.65}
    .foot{display:flex;justify-content:space-between;align-items:center;gap:7px;flex-wrap:wrap;margin-top:10px}
    .row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
    .filters{display:grid;grid-template-columns:1fr 150px 130px;gap:8px;margin-bottom:11px}
    .ggrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:7px;margin-top:8px}
    .empty{text-align:center;color:var(--muted);font-size:13px;padding:14px 0}
    @media(max-width:600px){.specs{grid-template-columns:repeat(2,1fr)}.filters{grid-template-columns:1fr}}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card" id="authBox" style="display:none;max-width:360px;margin:70px auto">
      <div class="title" style="font-size:16px;margin-bottom:6px">Broker Desk</div>
      <div class="sub" style="margin-bottom:12px">Enter access password</div>
      <input type="password" id="pwdInput" placeholder="Password" onkeydown="if(event.key==='Enter')savePwd()" />
      <button class="btn btn-p" style="width:100%;margin-top:10px;justify-content:center" onclick="savePwd()">Sign In</button>
      <div id="authErr" style="color:#f87171;font-size:12px;margin-top:8px"></div>
    </div>

    <div id="mainApp" style="display:none">
      <div class="topbar">
        <div>
          <h1>Broker Desk</h1>
          <div class="sub">Group Memory · Google Maps Locations · Client Pitch</div>
        </div>
        <div class="metrics">
          <div class="pill">Offers <strong id="oc">0</strong></div>
          <div class="pill">Groups <strong id="gc">0</strong></div>
          <div class="pill">Model <strong id="md">-</strong></div>
        </div>
      </div>

      <div class="tabs">
        <button class="tab active" id="tabInv" onclick="switchTab('inv')">Matcher &amp; Inventory</button>
        <button class="tab" id="tabGrp" onclick="switchTab('grp')">Groups Memory &amp; Fixer</button>
      </div>

      <div id="viewInv">
        <div class="card">
          <div class="head"><h2 class="title">Client Request</h2><span class="sub" id="matchErr" style="color:#f87171"></span></div>
          <textarea id="q" placeholder="e.g. Residential apartment in New Capital, 400k down payment, 10 years installments..."></textarea>
          <div class="foot" style="justify-content:flex-end"><button class="btn btn-p" id="btn" onclick="searchOffers()">Find Matches</button></div>
        </div>

        <div class="card" id="resBox" style="display:none">
          <div class="head">
            <div><h2 class="title">Client-Ready WhatsApp Pitch</h2><div class="sub" id="matchMeta">Clean Arabic message ready to paste directly to your client</div></div>
            <button class="btn btn-p btn-sm" id="copyPitchBtn" onclick="copyText(lastAdvice,this)">Copy Pitch</button>
          </div>
          <div class="pitch" id="advice"></div>
          <div class="head" style="margin-top:14px"><h2 class="title">Matched Offers</h2><span class="sub" id="matchCountLbl"></span></div>
          <div id="cards" class="list"></div>
        </div>

        <div class="card">
          <div class="head"><h2 class="title">Recent Inventory</h2><span class="sub" id="shownCount"></span></div>
          <div class="filters">
            <input type="text" id="filterInput" placeholder="Search project, developer, group, area..." oninput="renderRecent()" />
            <select id="areaFilter" onchange="renderRecent()"><option value="">All Areas</option></select>
            <select id="actFilter" onchange="renderRecent()"><option value="">All Activities</option><option>سكني</option><option>تجاري</option><option>إداري</option><option>طبي</option><option>فندقي</option><option>مختلط</option></select>
          </div>
          <div id="recent" class="list"><div class="empty">Loading...</div></div>
        </div>
      </div>

      <div id="viewGrp" style="display:none">
        <div class="card">
          <div class="head">
            <div>
              <h2 class="title">Auto-Fix Old Offers &amp; Learn Groups</h2>
              <div class="sub">Cleans "&amp; Green / b.elmetr", fixes "أخرى", and adds Google Maps pins for all groups &amp; offers.</div>
            </div>
            <div class="row">
              <button class="btn btn-p" id="fixBtn" onclick="runEnrichLoop()">Auto-Fix All Now</button>
              <button class="btn btn-g" id="stopBtn" style="display:none" onclick="stopFix=true">Stop</button>
            </div>
          </div>
          <div id="fixLog" class="sub" style="color:#34d399"></div>
        </div>

        <div class="card">
          <div class="head"><h2 class="title">WhatsApp Groups Memory</h2><span class="sub">Teach the AI each group's default Developer, Area, Activity &amp; Invite Link</span></div>
          <input type="text" id="grpSearch" placeholder="Filter groups..." oninput="renderGroups()" style="margin-bottom:10px" />
          <div id="grpList" class="list"></div>
        </div>
      </div>
    </div>
  </div>
  <script>
    var allRecent=[], allGroups=[], lastMatches=[], lastAdvice='', stopFix=false;
    var AREAS = ${JSON.stringify(VALID_AREAS)};
    var ACTS = ['سكني','تجاري','إداري','طبي','فندقي','مختلط'];

    function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
    function renderWhatsAppHtml(txt){
      return esc(txt).replace(/\\*([^\\*\\n]+)\\*/g, '<strong>$1</strong>');
    }
    function getPwd(){return localStorage.getItem('broker_pwd')||'';}
    function authHeaders(){return {'Content-Type':'application/json','x-app-password':getPwd()};}
    function switchTab(t){
      viewInv.style.display=t==='inv'?'block':'none';
      viewGrp.style.display=t==='grp'?'block':'none';
      tabInv.className='tab'+(t==='inv'?' active':'');
      tabGrp.className='tab'+(t==='grp'?' active':'');
    }
    function fmtEgp(n){
      var v=Number(n); if(!v) return '-';
      if(v>=1000000) return (v/1000000).toFixed(v%1000000===0?0:2)+'M';
      if(v>=1000) return Math.round(v/1000)+'K';
      return v.toLocaleString('en-US');
    }
    function fmtDate(iso){
      if(!iso)return '';
      var d=new Date(iso);
      return d.toLocaleDateString('en-GB',{day:'2-digit',month:'short'})+' · '+d.toLocaleTimeString('en-US',{hour:'2-digit',minute:'2-digit'});
    }
    function copyText(txt, btn){
      if(!txt)return;
      function done(){
        if(!btn)return;
        var orig=btn.getAttribute('data-o')||btn.textContent;
        btn.setAttribute('data-o',orig); btn.textContent='Copied';
        setTimeout(function(){btn.textContent=orig;},1500);
      }
      if(navigator.clipboard) navigator.clipboard.writeText(txt).then(done);
      else{var ta=document.createElement('textarea');ta.value=txt;document.body.appendChild(ta);ta.select();document.execCommand('copy');document.body.removeChild(ta);done();}
    }
    function getSearchSnippet(o){
      var raw=(o.raw_excerpt||'').replace(/\\s+/g,' ').trim();
      if(!raw) return (o.project_name||'')+' '+(o.developer_name||'');
      return raw.split(' ').filter(function(w){return w.length>2;}).slice(0,6).join(' ');
    }
    function buildClientCopy(o){
      var lines=[];
      var proj=(o.project_name&&o.project_name!=='غير محدد')?o.project_name:'';
      var dev=(o.developer_name&&o.developer_name!=='غير محدد')?o.developer_name:'';
      var title=proj?('مشروع *'+proj+'*'+(dev&&dev!==proj?' — '+dev:'')):('*'+(dev||'عرض عقاري')+'*');
      lines.push('• '+title);
      var loc=o.location_details||(o.area&&o.area!=='أخرى'?o.area:'');
      if(loc) lines.push('- الموقع: '+loc);
      var kind=[o.activity_type,o.unit_type].filter(function(x){return x&&x!=='مختلط';}).join(' — ');
      if(kind) lines.push('- النوع: '+kind);
      if(o.area_sqm_min) lines.push('- المساحة: '+o.area_sqm_min+(o.area_sqm_max&&o.area_sqm_max!==o.area_sqm_min?' – '+o.area_sqm_max:'')+' م²');
      if(o.total_price_min) lines.push('- السعر: '+Number(o.total_price_min).toLocaleString('en-US')+' ج.م');
      if(o.cash_discount_pct) lines.push('- خصم الكاش: '+o.cash_discount_pct+'%');
      if(o.down_payment_pct||o.down_payment_min){
        var dp=[]; if(o.down_payment_pct)dp.push(o.down_payment_pct+'%'); if(o.down_payment_min)dp.push(Number(o.down_payment_min).toLocaleString('en-US')+' ج.م');
        lines.push('- المقدم: '+dp.join(' — '));
      }
      if(o.installment_years_max) lines.push('- التقسيط: حتى '+o.installment_years_max+' سنوات');
      if(o.delivery_years!=null&&o.delivery_years!=='') lines.push('- الاستلام: '+(Number(o.delivery_years)===0?'فوري':'خلال '+o.delivery_years+' سنوات'));
      if(o.payment_notes) lines.push('- التفاصيل: '+o.payment_notes);
      return lines.join('\\n');
    }
    function toggleRaw(id){var el=document.getElementById(id); if(el) el.style.display=el.style.display==='block'?'none':'block';}
    function copyFromList(isMatch, idx, mode, btn){
      var item=(isMatch?lastMatches:allRecent)[idx]; if(!item)return;
      copyText(mode==='find'?getSearchSnippet(item):buildClientCopy(item), btn);
    }
    function renderOffer(o, isMatch, idx){
      var rid=(isMatch?'m':'r')+'_raw_'+idx;
      var dp=o.down_payment_pct&&o.down_payment_min?(o.down_payment_pct+'% ('+fmtEgp(o.down_payment_min)+')'):o.down_payment_min?fmtEgp(o.down_payment_min):o.down_payment_pct?o.down_payment_pct+'%':'-';
      var sqm=o.area_sqm_min?(o.area_sqm_min+(o.area_sqm_max&&o.area_sqm_max!==o.area_sqm_min?'–'+o.area_sqm_max:'')+' sqm'):'-';
      var locLabel=o.location_details||(o.area&&o.area!=='أخرى'?o.area:'');
      var tierTag=o.match_tier?'<span class="tag '+(o.match_tier==='Exact Match'?'tag-exact':'tag-close')+'">'+esc(o.match_tier)+'</span>':'';
      var mapsBtn=o.maps_url?'<a class="btn btn-map btn-sm" target="_blank" rel="noopener" href="'+esc(o.maps_url)+'">Google Maps</a>':'';
      var grpLink=o.group_invite_url?'<a class="btn btn-wa btn-sm" target="_blank" rel="noopener" href="'+esc(o.group_invite_url)+'">Open Group</a>':'';
      return '<div class="offer">'
        +'<div class="otop"><div><div class="oname">'+esc(o.project_name||'غير محدد')+'</div><div class="odev">'+esc(o.developer_name||'')+(o.group_name?' · جروب: '+esc(o.group_name):'')+'</div></div>'
        +'<div class="tags">'+tierTag+(locLabel?'<span class="tag tag-grp">'+esc(locLabel)+'</span>':'')+(o.activity_type?'<span class="tag">'+esc(o.activity_type)+'</span>':'')+(o.unit_type?'<span class="tag">'+esc(o.unit_type)+'</span>':'')+'</div></div>'
        +'<div class="specs"><div><div class="sl">Price</div><div class="sv">'+esc(fmtEgp(o.total_price_min))+'</div></div><div><div class="sl">Down Payment</div><div class="sv">'+esc(dp)+'</div></div><div><div class="sl">Installments</div><div class="sv">'+(o.installment_years_max?o.installment_years_max+' yrs':'-')+'</div></div><div><div class="sl">Area</div><div class="sv">'+esc(sqm)+'</div></div></div>'
        +(o.payment_notes||o.summary_for_search?'<div class="notes">'+esc(o.payment_notes||o.summary_for_search)+'</div>':'')
        +'<div class="rawbox" id="'+rid+'"><b>الرسالة الأصلية في جروب ('+esc(o.group_name||'غير معروف')+')'+(o.contact_name?' — '+esc(o.contact_name):'')+':</b>\\n'+esc(o.raw_excerpt||'غير متوفرة')+'</div>'
        +'<div class="foot"><div class="row">'+mapsBtn+grpLink+'<button class="btn btn-g btn-sm" onclick="toggleRaw(\\''+rid+'\\')">Original Msg</button><button class="btn btn-g btn-sm" onclick="copyFromList('+(isMatch?1:0)+','+idx+',\\'find\\',this)">Find in WhatsApp</button><span class="sub">'+esc(fmtDate(o.source_updated_at))+'</span></div>'
        +'<button class="btn btn-p btn-sm" onclick="copyFromList('+(isMatch?1:0)+','+idx+',\\'client\\',this)">Copy for Client</button></div>'
      +'</div>';
    }
    function renderRecent(){
      var term=(filterInput.value||'').trim().toLowerCase(), av=areaFilter.value, act=actFilter.value, idxs=[];
      allRecent.forEach(function(o,i){
        if(av&&o.area!==av)return;
        if(act&&o.activity_type!==act)return;
        if(term&&((o.project_name||'')+' '+(o.developer_name||'')+' '+(o.group_name||'')+' '+(o.location_details||'')+' '+(o.area||'')).toLowerCase().indexOf(term)===-1)return;
        idxs.push(i);
      });
      shownCount.textContent=idxs.length+' offers';
      recent.innerHTML=idxs.length?idxs.map(function(i){return renderOffer(allRecent[i],false,i);}).join(''):'<div class="empty">No matching offers.</div>';
    }
    function renderGroups(){
      var t=(grpSearch.value||'').trim().toLowerCase();
      var list=allGroups.filter(function(g){return !t||(g.group_name||'').toLowerCase().indexOf(t)!==-1||(g.default_developer||'').toLowerCase().indexOf(t)!==-1;});
      grpList.innerHTML=list.map(function(g){
        var areaOpts='<option value="">Area...</option>'+AREAS.map(function(a){return '<option'+(g.default_area===a?' selected':'')+'>'+esc(a)+'</option>';}).join('');
        var actOpts='<option value="">Activity...</option>'+ACTS.map(function(a){return '<option'+(g.default_activity===a?' selected':'')+'>'+esc(a)+'</option>';}).join('');
        return '<div class="offer" id="g_'+g.id+'"><div class="head" style="margin-bottom:4px"><b>'+esc(g.group_name)+'</b><span class="sub">'+(g.profile_learned?'Learned':'Pending')+'</span></div>'
          +'<div class="ggrid">'
            +'<input id="gd_'+g.id+'" placeholder="Developer" value="'+esc(g.default_developer||'')+'"/>'
            +'<input id="gp_'+g.id+'" placeholder="Default Project" value="'+esc(g.default_project||'')+'"/>'
            +'<select id="ga_'+g.id+'">'+areaOpts+'</select>'
            +'<input id="gs_'+g.id+'" placeholder="Sub-area (R8, Downtown...)" value="'+esc(g.default_sub_area||'')+'"/>'
            +'<select id="gt_'+g.id+'">'+actOpts+'</select>'
            +'<input id="gm_'+g.id+'" placeholder="Google Maps URL" value="'+esc(g.maps_url||'')+'"/>'
            +'<input id="gi_'+g.id+'" placeholder="WhatsApp Group Invite Link" value="'+esc(g.group_invite_url||'')+'"/>'
          +'</div>'
          +'<div class="foot" style="justify-content:flex-end"><button class="btn btn-p btn-sm" onclick="saveGroup('+g.id+',this)">Save &amp; Apply to Group Offers</button></div></div>';
      }).join('')||'<div class="empty">No groups yet.</div>';
    }
    async function saveGroup(id, btn){
      btn.disabled=true; btn.textContent='Saving...';
      try{
        await fetch('/api/groups/update',{method:'POST',headers:authHeaders(),body:JSON.stringify({
          id:id,
          default_developer:document.getElementById('gd_'+id).value,
          default_project:document.getElementById('gp_'+id).value,
          default_area:document.getElementById('ga_'+id).value,
          default_sub_area:document.getElementById('gs_'+id).value,
          default_activity:document.getElementById('gt_'+id).value,
          maps_url:document.getElementById('gm_'+id).value,
          group_invite_url:document.getElementById('gi_'+id).value,
          applyToOffers:true
        })});
        btn.textContent='Saved'; setTimeout(function(){btn.textContent='Save & Apply to Group Offers';},1500);
        refreshStatus();
      }finally{btn.disabled=false;}
    }
    async function runEnrichLoop(){
      stopFix=false;
      fixBtn.disabled=true;
      stopBtn.style.display='inline-flex';
      var totalG=0, totalO=0;
      try{
        for(var step=0;step<80;step++){
          if(stopFix){fixLog.textContent+=' (Paused)';break;}
          fixBtn.textContent='Batch '+(step+1)+'...';
          var r=await fetch('/api/enrich-batch',{method:'POST',headers:authHeaders()});
          var d=await r.json();
          if(d.error){fixLog.style.color='#f87171';fixLog.textContent='Stopped: '+d.error;break;}
          fixLog.style.color='#34d399';
          totalG+=d.fixedGroups||0; totalO+=d.fixedOffers||0;
          fixLog.textContent='['+(d.model||'-')+'] Learned '+totalG+' groups, fixed '+totalO+' offers | Remaining: '+d.remainingGroups+' groups, '+d.remainingOffers+' offers.';
          if((d.fixedGroups===0&&d.fixedOffers===0)||(d.remainingGroups===0&&d.remainingOffers===0)) break;
        }
        refreshStatus();
      }finally{fixBtn.disabled=false;fixBtn.textContent='Auto-Fix All Now';stopBtn.style.display='none';}
    }
    function showAuth(msg){mainApp.style.display='none';authBox.style.display='block';authErr.textContent=msg||'';}
    async function savePwd(){localStorage.setItem('broker_pwd',pwdInput.value.trim());await refreshStatus(true);}
    async function refreshStatus(fromLogin){
      var r=await fetch('/api/status',{headers:authHeaders()});
      if(r.status===401){showAuth(fromLogin?'Invalid password':'');return;}
      var d=await r.json();
      authBox.style.display='none'; mainApp.style.display='block';
      oc.textContent=d.offersCount; gc.textContent=d.groupsCount; md.textContent=d.activeModel||'-';
      allRecent=d.recent||[]; allGroups=d.groups||[];
      var cur=areaFilter.value, set={};
      allRecent.forEach(function(o){if(o.area&&o.area!=='أخرى')set[o.area]=true;});
      areaFilter.innerHTML='<option value="">All Areas</option>'+Object.keys(set).sort().map(function(a){return '<option'+(a===cur?' selected':'')+'>'+esc(a)+'</option>';}).join('');
      renderRecent(); renderGroups();
    }
    async function searchOffers(){
      var query=q.value.trim(); if(!query)return;
      btn.disabled=true; btn.textContent='Searching...'; matchErr.textContent='';
      try{
        var r=await fetch('/api/match',{method:'POST',headers:authHeaders(),body:JSON.stringify({query:query})});
        if(r.status===401)return showAuth('Invalid password');
        var d=await r.json();
        if(d.error){matchErr.textContent=d.error;return;}
        lastMatches=d.matches||[]; lastAdvice=d.advice||'';
        resBox.style.display='block';
        matchMeta.textContent=(d.meta&&d.meta.filterSummary?d.meta.filterSummary+' — ':'')+'Scanned '+(d.meta?d.meta.totalScanned:0)+' active offers';
        matchCountLbl.textContent=lastMatches.length+' projects matched';
        advice.innerHTML=lastAdvice?renderWhatsAppHtml(lastAdvice):'لا توجد عروض مطابقة حالياً.';
        copyPitchBtn.style.display=lastAdvice?'inline-flex':'none';
        cards.innerHTML=lastMatches.length?lastMatches.map(function(m,i){return renderOffer(m,true,i);}).join(''):'<div class="empty">No matches found.</div>';
      }finally{btn.disabled=false;btn.textContent='Find Matches';}
    }
    refreshStatus();
  </script>
</body>
</html>`);
});

export default app;
