import crypto from 'crypto';
import express from 'express';
import { createClient } from '@supabase/supabase-js';

const GEMINI_KEY = (process.env.GEMINI_API_KEY || '').trim();
const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim();
const SUPABASE_KEY = (process.env.SUPABASE_SECRET_KEY || '').trim();
const APP_PASSWORD = (process.env.APP_PASSWORD || '').trim();

const CUSTOM_MODELS = (process.env.GEMINI_MODELS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

const MODEL_POOLS = {
  text: [...new Set([...CUSTOM_MODELS, 'gemini-helium', 'gemini-flash-latest', 'gemini-flash-lite-latest'])],
  heavy: [...new Set([...CUSTOM_MODELS, 'gemini-helium', 'gemini-flash-latest', 'gemini-pro-latest'])]
};

const modelCooldownUntil = new Map();
const deadModels = new Set();
let lastUsedModel = MODEL_POOLS.text[0];
let modelsDiscovered = false;

const supabase = SUPABASE_URL && SUPABASE_KEY ? createClient(SUPABASE_URL, SUPABASE_KEY) : null;

async function discoverModels() {
  if (modelsDiscovered || !GEMINI_KEY) return;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${GEMINI_KEY}`);
    if (!res.ok) return;
    const data = await res.json();
    const excludeRe = /embedding|imagen|veo|tts|audio|live|aqa|robotics|computer-use|deep-research|customtools|2\.0-flash|2\.5-flash/i;

    const valid = (data.models || [])
      .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map(m => String(m.name || '').replace(/^models\//, ''))
      .filter(name => name.startsWith('gemini-') && !excludeRe.test(name) && !deadModels.has(name));

    const scoreText = (n) => {
      if (n === 'gemini-helium') return 1;
      if (/flash-lite/i.test(n)) return 2;
      if (/gemini-3.*flash/i.test(n)) return 3;
      if (/flash-latest/i.test(n)) return 4;
      if (/flash/i.test(n)) return 5;
      if (/pro/i.test(n)) return 6;
      return 7;
    };

    const scoreHeavy = (n) => {
      if (/gemini-3.*flash/i.test(n)) return 1;
      if (n === 'gemini-helium') return 2;
      if (/flash-latest/i.test(n)) return 3;
      if (/gemini-3.*pro/i.test(n)) return 4;
      if (/pro/i.test(n)) return 5;
      if (/flash/i.test(n)) return 6;
      return 7;
    };

    const textSorted = [...valid].sort((a, b) => scoreText(a) - scoreText(b));
    const heavySorted = [...valid].sort((a, b) => scoreHeavy(a) - scoreHeavy(b));

    MODEL_POOLS.text = [...new Set([...CUSTOM_MODELS, 'gemini-helium', ...textSorted, 'gemini-flash-latest'])].filter(m => !deadModels.has(m));
    MODEL_POOLS.heavy = [...new Set([...CUSTOM_MODELS, ...heavySorted, 'gemini-helium', 'gemini-flash-latest'])].filter(m => !deadModels.has(m));
    modelsDiscovered = true;
  } catch {}
}

function getLiveModels(tier = 'text') {
  const pool = (MODEL_POOLS[tier] || MODEL_POOLS.text).filter(m => !deadModels.has(m));
  const fallback = pool.length ? pool : ['gemini-helium'];
  const now = Date.now();
  const ready = fallback.filter(m => (modelCooldownUntil.get(m) || 0) <= now);
  const cooling = fallback
    .filter(m => (modelCooldownUntil.get(m) || 0) > now)
    .sort((a, b) => (modelCooldownUntil.get(a) || 0) - (modelCooldownUntil.get(b) || 0));
  return [...ready, ...cooling];
}

async function callGeminiWithFallback({ systemPrompt, parts, jsonMode = false, tier = 'text', temperature = 0.1 }) {
  if (!GEMINI_KEY) throw new Error('GEMINI_API_KEY is missing in Vercel environment.');
  if (!modelsDiscovered) await discoverModels();

  const models = getLiveModels(tier);
  let lastErr = null;

  for (const model of models) {
    if (deadModels.has(model)) continue;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_KEY}`;
    const generationConfig = { temperature };
    if (jsonMode) generationConfig.responseMimeType = 'application/json';

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts }],
          generationConfig
        })
      });

      if (res.ok) {
        const data = await res.json();
        const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || (jsonMode ? '{}' : '');
        lastUsedModel = model;
        if (!jsonMode) return raw || null;
        const cleaned = raw.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
        return JSON.parse(cleaned || '{}');
      }

      const errText = await res.text();
      lastErr = new Error(`Gemini (${model}) HTTP ${res.status}: ${errText.slice(0, 140)}`);

      if (res.status === 404 || /no longer available|not found|not supported/i.test(errText)) {
        deadModels.add(model);
        continue;
      }
      if (res.status === 429 || res.status === 503 || res.status === 500) {
        modelCooldownUntil.set(model, Date.now() + 45000);
        continue;
      }
      throw lastErr;
    } catch (err) {
      lastErr = err;
      if (/HTTP 400/.test(err.message)) throw err;
    }
  }
  throw lastErr || new Error('All Gemini models are temporarily busy. Please try again in a few seconds.');
}

async function callGeminiJSON(systemPrompt, parts, tier = 'text') {
  return callGeminiWithFallback({ systemPrompt, parts, jsonMode: true, tier, temperature: 0.1 });
}

async function callGeminiText(systemPrompt, userText, tier = 'heavy') {
  try {
    return await callGeminiWithFallback({
      systemPrompt,
      parts: [{ text: userText }],
      jsonMode: false,
      tier,
      temperature: 0.2
    });
  } catch {
    return null;
  }
}

async function getEmbedding(text) {
  if (!GEMINI_KEY || !text || text.trim().length < 5) return null;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=${GEMINI_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'models/gemini-embedding-001',
        content: { parts: [{ text }] },
        outputDimensionality: 768
      })
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.embedding?.values || null;
  } catch {
    return null;
  }
}

const EXTRACTION_PROMPT = `أنت محلل بيانات سوق عقاري مصري متخصص في استخراج العروض من رسائل المطورين العقاريين.
حوّل الرسالة لـ JSON منظم بدقة صارمة:
{
  "action_type": "new_offer | price_update | sold_out | irrelevant",
  "developer_name": "string | null",
  "project_name": "string | null",
  "area": "التجمع الخامس | القاهرة الجديدة | العاصمة الإدارية | الشيخ زايد | 6 أكتوبر | زايد الجديدة | مستقبل سيتي | الساحل الشمالي | العين السخنة | الشروق | العبور | أخرى",
  "activity_type": "سكني | تجاري | إداري | طبي | فندقي | مختلط",
  "offers": [
    {
      "unit_type": "شقة | فيلا | محل | مكتب | عيادة | شاليه | وحدة فندقية | null",
      "area_sqm_min": null,
      "area_sqm_max": null,
      "total_price_min": null,
      "down_payment_min": null,
      "down_payment_pct": null,
      "installment_years_max": null,
      "delivery_years": null,
      "cash_discount_pct": null,
      "payment_notes": "string | null"
    }
  ],
  "contact_name": "string | null",
  "contact_phone": "string | null",
  "summary_for_search": "ملخص في سطرين للموقع والمميزات ونظام السداد"
}
قواعد:
- لو الرسالة دردشة أو تهنئة أو طلب عميل أو وظيفة، خلي action_type = "irrelevant".
- الأرقام كلها بالجنيه المصري كأرقام صحيحة بدون فواصل (مثلاً 5.5 مليون = 5500000).
- لو المقدم نسبة والسعر الإجمالي موجود، احسب down_payment_min بالجنيه.
- ممنوع التخمين؛ أي رقم مش مذكور خليه null.`;

const CLIENT_PITCH_PROMPT = `أنت مستشار عقاري مصري محترف. اكتب رسالة جاهزة باللغة العربية (عامية مهنية راقية ومختصرة) موجهة للعميل مباشرة عشان البروكر ياخدها كوبي ويبعتها على واتساب فوراً، اعتماداً على العروض المتاحة فقط (ممنوع تأليف أي رقم).

التنسيق المطلوب بدقة:
- جملة افتتاحية قصيرة في سطر واحد تعرض أنسب الخيارات لطلبه.
- لكل مشروع بلوك واضح ومفصول بسطر فاضي:
*اسم المشروع — اسم المطور*
• المنطقة والنشاط: ...
• نوع الوحدة والمساحة: ... (اذكرها فقط لو موجودة)
• السعر يبدأ من: ... ج.م (لو موجود)
• المقدم: ...
• التقسيط: ...
• الاستلام / الميزة: ... (لو موجودة)
- سطر ختامي لطيف يسأله أي اختيار مناسب عشان نبعتله البروشور وخطة السداد بالتفصيل.

قواعد صارمة:
- ممنوع نهائياً ذكر أرقام تليفونات السيلز أو مسؤولي المطورين أو أسماء الجروبات أو تواريخ التحديث أو تصنيفات المطابقة (لأن الرسالة رايحة للعميل مباشرة).
- استخدم تنسيق الواتساب النظيف فقط (*للخط العريض*) بدون إيموجيز مبالغ فيها.
- أي معلومة مش موجودة في البيانات متكتبهاش ومتخمنهاش.`;

function splitWhatsAppExport(rawText) {
  const lines = rawText.replace(/\r/g, '').split('\n');
  const msgStart = /^(\[?\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4},?\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s?[APMapm]{2})?\]?\s*-\s*[^:]+:\s*)/;
  const msgs = [];
  let current = '';
  let matchedExport = false;

  for (const line of lines) {
    if (msgStart.test(line)) {
      matchedExport = true;
      if (current.trim().length >= 25) msgs.push(current.trim());
      current = line.replace(msgStart, '');
    } else {
      current += '\n' + line;
    }
  }
  if (current.trim().length >= 25) msgs.push(current.trim());
  if (!matchedExport) return [rawText.trim()].filter(t => t.length >= 20);
  return msgs.slice(-8);
}

async function ingestSingleOffer(groupName, cleanText) {
  const hash = crypto.createHash('sha256').update(cleanText).digest('hex');
  const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000).toISOString();
  const { data: dup } = await supabase
    .from('market_offers')
    .select('id')
    .eq('raw_message_hash', hash)
    .gte('created_at', thirtyDaysAgo)
    .limit(1);

  if (dup && dup.length > 0) return { saved: 0, note: 'Offer already exists in database.' };

  const jid = 'manual:' + groupName;
  const { data: src } = await supabase
    .from('whatsapp_groups')
    .upsert({ group_jid: jid, group_name: groupName }, { onConflict: 'group_jid' })
    .select('id, group_name, source_priority')
    .single();

  const parsed = await callGeminiJSON(
    EXTRACTION_PROMPT,
    [{ text: `اسم المصدر: ${groupName}\nنص الرسالة:\n${cleanText}` }],
    cleanText.length > 2500 ? 'heavy' : 'text'
  );

  if (!parsed || parsed.action_type === 'irrelevant') {
    return { saved: 0, note: 'Skipped — message was classified as non-offer chat.' };
  }

  const projectName = (parsed.project_name || '').trim() || 'غير محدد';
  const developerName = (parsed.developer_name || '').trim() || groupName || 'غير محدد';
  const area = (parsed.area || '').trim() || 'أخرى';
  const activity = (parsed.activity_type || '').trim() || 'مختلط';

  if (parsed.action_type === 'sold_out' && projectName !== 'غير محدد') {
    await supabase.from('market_offers').update({ status: 'sold_out' }).eq('status', 'active').ilike('project_name', projectName);
    return { saved: 0, note: `Marked ${projectName} as sold out.` };
  }

  if (parsed.action_type === 'price_update' && projectName !== 'غير محدد') {
    const oneHourAgo = new Date(Date.now() - 3600000).toISOString();
    await supabase
      .from('market_offers')
      .update({ status: 'superseded' })
      .eq('status', 'active')
      .ilike('project_name', projectName)
      .eq('activity_type', activity)
      .lt('source_updated_at', oneHourAgo);
  }

  const offersList = Array.isArray(parsed.offers) && parsed.offers.length > 0 ? parsed.offers.slice(0, 10) : [{}];
  const embedding = await getEmbedding(`${developerName} ${projectName} ${area} ${activity} ${parsed.summary_for_search || ''}`);

  let saved = 0;
  for (const item of offersList) {
    const { error } = await supabase.from('market_offers').insert({
      group_id: src?.id || null,
      developer_name: developerName,
      project_name: projectName,
      area,
      activity_type: activity,
      unit_type: item.unit_type || null,
      area_sqm_min: Number(item.area_sqm_min) || null,
      area_sqm_max: Number(item.area_sqm_max) || null,
      total_price_min: Number(item.total_price_min) || null,
      down_payment_min: Number(item.down_payment_min) || null,
      down_payment_pct: Number(item.down_payment_pct) || null,
      installment_years_max: Number(item.installment_years_max) || null,
      delivery_years: item.delivery_years !== null && item.delivery_years !== undefined ? Number(item.delivery_years) : null,
      cash_discount_pct: Number(item.cash_discount_pct) || null,
      payment_notes: item.payment_notes || null,
      summary_for_search: parsed.summary_for_search || null,
      contact_name: parsed.contact_name || null,
      contact_phone: parsed.contact_phone || null,
      status: 'active',
      source_priority: src?.source_priority || 2,
      raw_message_hash: hash,
      raw_excerpt: cleanText.slice(0, 600),
      embedding,
      source_updated_at: new Date().toISOString()
    });
    if (!error) saved++;
  }
  return { saved, note: `Saved ${saved} offer(s) for ${projectName} (${area} | ${activity}).` };
}

const app = express();
app.use(express.json({ limit: '4mb' }));

app.get(['/health', '/api/health'], (_req, res) => res.status(200).send('OK'));

function requireAuth(req, res, next) {
  if (!APP_PASSWORD) return next();
  const provided = (req.headers['x-app-password'] || '').trim();
  if (provided !== APP_PASSWORD) {
    return res.status(401).json({ error: 'Invalid access password.', needsAuth: true });
  }
  next();
}

app.get('/api/status', requireAuth, async (_req, res) => {
  try {
    if (!supabase) return res.status(500).json({ error: 'Supabase environment variables are missing in Vercel.' });
    const { count: offersCount } = await supabase.from('market_offers').select('*', { count: 'exact', head: true }).eq('status', 'active');
    const { count: groupsCount } = await supabase.from('whatsapp_groups').select('*', { count: 'exact', head: true });
    const { data: recent } = await supabase
      .from('market_offers')
      .select('developer_name, project_name, area, activity_type, unit_type, area_sqm_min, area_sqm_max, total_price_min, down_payment_min, down_payment_pct, installment_years_max, delivery_years, cash_discount_pct, payment_notes, summary_for_search, contact_name, contact_phone, source_updated_at')
      .eq('status', 'active')
      .order('source_updated_at', { ascending: false })
      .limit(60);

    res.json({
      offersCount: offersCount || 0,
      groupsCount: groupsCount || 0,
      activeModel: lastUsedModel,
      recent: recent || []
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/import', requireAuth, async (req, res) => {
  try {
    if (!supabase) return res.status(500).json({ error: 'Supabase environment variables are missing in Vercel.' });
    const groupName = (req.body?.groupName || 'Manual Import').trim();
    const rawText = (req.body?.rawText || '').trim();
    if (rawText.length < 20) return res.status(400).json({ error: 'Text is too short. Paste a full offer or upload a .txt export.' });

    const msgs = splitWhatsAppExport(rawText);
    if (msgs.length === 1) {
      const clean = msgs[0].replace(/\s+/g, ' ').trim();
      const result = await ingestSingleOffer(groupName, clean);
      return res.json({ message: result.note, model: lastUsedModel });
    }

    let totalSaved = 0;
    for (const m of msgs) {
      const clean = m.replace(/\s+/g, ' ').trim();
      const r = await ingestSingleOffer(groupName, clean);
      totalSaved += r.saved || 0;
    }
    res.json({ message: `Processed ${msgs.length} message(s) and saved ${totalSaved} new offer(s).`, model: lastUsedModel });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/match', requireAuth, async (req, res) => {
  try {
    if (!supabase) return res.status(500).json({ error: 'Supabase environment variables are missing in Vercel.' });
    const query = (req.body?.query || '').trim();
    if (!query) return res.status(400).json({ error: 'Please enter a client request first.' });

    const parsePrompt = `حوّل ريكويست العميل العقاري لـ JSON عشان نبحث في قاعدة البيانات:
{
  "areas": ["من أسماء المناطق: التجمع الخامس، القاهرة الجديدة، العاصمة الإدارية، الشيخ زايد، 6 أكتوبر، زايد الجديدة، مستقبل سيتي، الساحل الشمالي، العين السخنة، الشروق، العبور — أو null لو مش محددة"],
  "activity": "سكني | تجاري | إداري | طبي | فندقي | null",
  "max_down_payment": null,
  "max_total_price": null,
  "min_installment_years": null,
  "max_delivery_years": null,
  "semantic_notes": "ملاحظات إضافية للبحث"
}
الأرقام بالجنيه المصري (مثلاً 700 ألف = 700000).`;

    const filters = await callGeminiJSON(parsePrompt, [{ text: query }], 'text');
    const qEmbedding = await getEmbedding(query);

    const { data: matches, error } = await supabase.rpc('match_client_request', {
      p_areas: Array.isArray(filters.areas) && filters.areas.length ? filters.areas : null,
      p_activity: filters.activity || null,
      p_max_down_payment: Number(filters.max_down_payment) || null,
      p_max_total_price: Number(filters.max_total_price) || null,
      p_min_installment_years: Number(filters.min_installment_years) || null,
      p_max_delivery_years: filters.max_delivery_years !== null && filters.max_delivery_years !== undefined ? Number(filters.max_delivery_years) : null,
      p_query_embedding: qEmbedding,
      p_limit: 5
    });

    if (error) throw error;

    let advice = '';
    if (matches && matches.length > 0) {
      const sanitizedForClient = matches.map(m => ({
        project_name: m.project_name,
        developer_name: m.developer_name,
        area: m.area,
        activity_type: m.activity_type,
        unit_type: m.unit_type,
        area_sqm_min: m.area_sqm_min,
        area_sqm_max: m.area_sqm_max,
        total_price_min: m.total_price_min,
        down_payment_min: m.down_payment_min,
        down_payment_pct: m.down_payment_pct,
        installment_years_max: m.installment_years_max,
        delivery_years: m.delivery_years,
        cash_discount_pct: m.cash_discount_pct,
        payment_notes: m.payment_notes,
        summary_for_search: m.summary_for_search
      }));
      const text = await callGeminiText(
        CLIENT_PITCH_PROMPT,
        `طلب العميل: ${query}\n\nالعروض المتاحة:\n${JSON.stringify(sanitizedForClient, null, 2)}`,
        'heavy'
      );
      if (text) advice = text;
    }

    res.json({ filters, matches: matches || [], advice, model: lastUsedModel });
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
  <title>Broker Desk — Market Inventory</title>
  <style>
    :root{
      --bg:#09090b;
      --surface:#111216;
      --surface-2:#16181e;
      --border:#22252d;
      --border-hover:#323744;
      --text:#f4f4f5;
      --text-2:#a1a1aa;
      --muted:#71717a;
      --accent:#f4f4f5;
      --accent-ink:#09090b;
      --wa-bg:rgba(16,185,129,0.09);
      --wa-border:rgba(16,185,129,0.28);
      --wa-text:#34d399;
      --radius:12px;
    }
    *{box-sizing:border-box}
    body{
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,sans-serif;
      background:var(--bg);
      color:var(--text);
      margin:0;
      padding:18px 14px 48px;
      -webkit-font-smoothing:antialiased;
    }
    .wrap{max-width:860px;margin:0 auto}
    .topbar{
      display:flex;
      justify-content:space-between;
      align-items:flex-end;
      gap:12px;
      flex-wrap:wrap;
      margin-bottom:18px;
      padding-bottom:14px;
      border-bottom:1px solid var(--border);
    }
    .brand h1{margin:0;font-size:19px;font-weight:600;letter-spacing:-0.02em}
    .brand p{margin:3px 0 0;font-size:12.5px;color:var(--muted)}
    .metrics{display:flex;gap:8px;flex-wrap:wrap}
    .pill{
      background:var(--surface);
      border:1px solid var(--border);
      border-radius:8px;
      padding:6px 10px;
      font-size:12px;
      color:var(--text-2);
      display:inline-flex;
      align-items:center;
      gap:6px;
    }
    .pill strong{color:var(--text);font-weight:600}
    .card{
      background:var(--surface);
      border:1px solid var(--border);
      border-radius:var(--radius);
      padding:16px;
      margin-bottom:14px;
    }
    .card-head{
      display:flex;
      justify-content:space-between;
      align-items:center;
      gap:10px;
      margin-bottom:12px;
      flex-wrap:wrap;
    }
    .card-title{margin:0;font-size:14px;font-weight:600;color:var(--text);letter-spacing:-0.01em}
    .card-sub{font-size:12px;color:var(--muted)}
    textarea,input[type=text],input[type=password],select{
      width:100%;
      background:#0b0c0f;
      color:var(--text);
      border:1px solid var(--border);
      border-radius:9px;
      padding:10px 12px;
      font-size:14px;
      font-family:inherit;
      outline:none;
      transition:border-color .15s;
    }
    textarea:focus,input:focus,select:focus{border-color:#454c5e}
    textarea{min-height:84px;resize:vertical;line-height:1.55}
    .btn{
      display:inline-flex;
      align-items:center;
      justify-content:center;
      gap:6px;
      border-radius:8px;
      padding:8px 14px;
      font-size:13px;
      font-weight:600;
      cursor:pointer;
      border:1px solid transparent;
      transition:opacity .15s,background .15s,border-color .15s;
      font-family:inherit;
    }
    .btn-primary{background:var(--accent);color:var(--accent-ink)}
    .btn-primary:hover{opacity:.9}
    .btn-ghost{background:var(--surface-2);color:var(--text);border-color:var(--border)}
    .btn-ghost:hover{border-color:var(--border-hover)}
    .btn-sm{padding:5px 10px;font-size:12px;border-radius:7px}
    .btn:disabled{opacity:.45;cursor:wait}
    .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
    .row-between{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
    .pitch-box{
      background:#0b0c0f;
      border:1px solid var(--border);
      border-radius:10px;
      padding:14px 16px;
      direction:rtl;
      text-align:right;
      white-space:pre-wrap;
      line-height:1.85;
      font-size:14.5px;
      color:#eceef2;
    }
    .offer-list{display:flex;flex-direction:column;gap:10px}
    .offer-card{
      background:#0c0d10;
      border:1px solid var(--border);
      border-radius:10px;
      padding:13px 14px;
      transition:border-color .15s;
    }
    .offer-card:hover{border-color:var(--border-hover)}
    .offer-top{
      display:flex;
      justify-content:space-between;
      align-items:flex-start;
      gap:10px;
      direction:rtl;
      text-align:right;
      margin-bottom:10px;
    }
    .offer-name{font-size:15px;font-weight:600;color:var(--text);line-height:1.4}
    .offer-dev{font-size:12.5px;color:var(--text-2);margin-top:2px}
    .tags{display:flex;gap:5px;flex-wrap:wrap;justify-content:flex-end}
    .tag{
      font-size:11.5px;
      padding:3px 8px;
      border-radius:6px;
      background:var(--surface-2);
      border:1px solid var(--border);
      color:var(--text-2);
      white-space:nowrap;
    }
    .tag-tier{color:#93c5fd;border-color:rgba(59,130,246,0.28);background:rgba(59,130,246,0.08)}
    .specs{
      display:grid;
      grid-template-columns:repeat(auto-fit,minmax(125px,1fr));
      gap:8px;
      padding:10px 0;
      border-top:1px solid #1b1e25;
      border-bottom:1px solid #1b1e25;
    }
    .spec-label{font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.03em;margin-bottom:2px}
    .spec-val{font-size:13px;font-weight:600;color:var(--text)}
    .offer-notes{
      direction:rtl;
      text-align:right;
      font-size:13px;
      color:var(--text-2);
      line-height:1.65;
      margin-top:9px;
    }
    .offer-foot{
      display:flex;
      justify-content:space-between;
      align-items:center;
      gap:8px;
      flex-wrap:wrap;
      margin-top:11px;
    }
    .wa-link{
      display:inline-flex;
      align-items:center;
      gap:6px;
      padding:5px 10px;
      border-radius:7px;
      background:var(--wa-bg);
      border:1px solid var(--wa-border);
      color:var(--wa-text);
      text-decoration:none;
      font-size:12px;
      font-weight:600;
      transition:background .15s;
    }
    .wa-link:hover{background:rgba(16,185,129,0.16)}
    .meta-time{font-size:11.5px;color:var(--muted)}
    .filters{
      display:grid;
      grid-template-columns:1fr 170px;
      gap:8px;
      margin-bottom:12px;
    }
    @media (max-width:560px){
      .filters{grid-template-columns:1fr}
      .specs{grid-template-columns:repeat(2,1fr)}
    }
    .empty{font-size:13px;color:var(--muted);padding:14px 0;text-align:center}
    details summary{
      cursor:pointer;
      font-size:13.5px;
      font-weight:600;
      color:var(--text-2);
      list-style:none;
      display:flex;
      justify-content:space-between;
      align-items:center;
    }
    details summary::-webkit-details-marker{display:none}
    details[open] summary{color:var(--text);margin-bottom:12px}
    .auth-wrap{max-width:380px;margin:70px auto}
    .err{color:#f87171;font-size:12.5px;margin-top:8px}
    .ok{color:var(--wa-text);font-size:12.5px;margin-top:8px}
    .file-label{
      font-size:12px;
      color:var(--text-2);
      border:1px dashed var(--border-hover);
      border-radius:8px;
      padding:7px 11px;
      cursor:pointer;
    }
    .file-label input{display:none}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card auth-wrap" id="authBox" style="display:none">
      <div class="card-title" style="font-size:16px;margin-bottom:4px">Broker Desk</div>
      <div class="card-sub" style="margin-bottom:14px">Enter your access password to continue.</div>
      <input type="password" id="pwdInput" placeholder="Password" onkeydown="if(event.key==='Enter')savePwd()" />
      <div style="margin-top:10px">
        <button class="btn btn-primary" style="width:100%" onclick="savePwd()">Sign In</button>
      </div>
      <div id="authErr" class="err"></div>
    </div>

    <div id="mainApp" style="display:none">
      <div class="topbar">
        <div class="brand">
          <h1>Broker Desk</h1>
          <p>Live Market Inventory &amp; Client Matcher</p>
        </div>
        <div class="metrics">
          <div class="pill">Active Offers <strong id="oc">0</strong></div>
          <div class="pill">Sources <strong id="gc">0</strong></div>
          <div class="pill">Model <strong id="md">-</strong></div>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2 class="card-title">Client Request</h2>
          <span class="card-sub">Arabic or English query</span>
        </div>
        <textarea id="q" placeholder="e.g. Admin unit in New Cairo or Sheikh Zayed, 600k down payment, 8 years installments..."></textarea>
        <div class="row-between" style="margin-top:10px">
          <span class="card-sub" id="matchErr" style="color:#f87171"></span>
          <button class="btn btn-primary" id="btn" onclick="searchOffers()">Find Matches</button>
        </div>
      </div>

      <div class="card" id="resBox" style="display:none">
        <div class="card-head">
          <div>
            <h2 class="card-title">Client-Ready Pitch</h2>
            <div class="card-sub">Formatted in Arabic for direct WhatsApp forwarding (no internal contacts)</div>
          </div>
          <button class="btn btn-ghost btn-sm" id="copyPitchBtn" onclick="copyPitch(this)">Copy Pitch</button>
        </div>
        <div class="pitch-box" id="advice"></div>

        <div class="card-head" style="margin-top:16px;margin-bottom:10px">
          <h2 class="card-title">Matched Offers</h2>
          <span class="card-sub">Click sender number to open WhatsApp</span>
        </div>
        <div id="cards" class="offer-list"></div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2 class="card-title">Recent Inventory</h2>
          <span class="card-sub" id="shownCount"></span>
        </div>
        <div class="filters">
          <input type="text" id="filterInput" placeholder="Search project, developer, area, unit type..." oninput="renderRecent()" />
          <select id="areaFilter" onchange="renderRecent()">
            <option value="">All Areas</option>
          </select>
        </div>
        <div id="recent" class="offer-list">
          <div class="empty">No offers synced yet.</div>
        </div>
      </div>

      <div class="card">
        <details>
          <summary>
            <span>Manual Import / WhatsApp Export</span>
            <span class="card-sub">Paste text or .txt</span>
          </summary>
          <input type="text" id="gName" placeholder="Source or developer name (optional)" style="margin-bottom:8px" />
          <textarea id="manualText" placeholder="Paste offer text or load a WhatsApp .txt export..."></textarea>
          <div class="row-between" style="margin-top:10px">
            <label class="file-label">
              Load .txt file
              <input type="file" id="chatFile" accept=".txt" onchange="loadTxtFile(this)" />
            </label>
            <button class="btn btn-primary" id="impBtn" onclick="importOffers()">Analyze &amp; Save</button>
          </div>
          <div id="impMsg" class="ok"></div>
        </details>
      </div>
    </div>
  </div>
  <script>
    var allRecent = [];
    var lastMatches = [];
    var lastAdvice = '';

    function esc(s){
      return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){
        return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];
      });
    }
    function getPwd(){ return localStorage.getItem('broker_pwd') || ''; }
    function authHeaders(){ return {'Content-Type':'application/json','x-app-password':getPwd()}; }

    function waNum(p){
      var d = String(p || '').replace(/\\D/g, '');
      if (!d) return '';
      if (d.indexOf('00') === 0) d = d.slice(2);
      if (d.indexOf('01') === 0 && d.length === 11) return '2' + d;
      if (d.indexOf('1') === 0 && d.length === 10) return '20' + d;
      return d;
    }

    function fmtEgp(n){
      if (!n) return '-';
      var num = Number(n);
      if (!num) return '-';
      if (num >= 1000000) return (num / 1000000).toFixed(num % 1000000 === 0 ? 0 : 2) + 'M EGP';
      if (num >= 1000) return Math.round(num / 1000).toLocaleString('en-US') + 'K EGP';
      return num.toLocaleString('en-US') + ' EGP';
    }

    function fmtArNum(n){
      return Number(n).toLocaleString('en-US');
    }

    function fmtDate(iso){
      if (!iso) return '';
      var d = new Date(iso);
      if (isNaN(d.getTime())) return '';
      return d.toLocaleDateString('en-GB', {day:'2-digit', month:'short'}) + ' · ' + d.toLocaleTimeString('en-US', {hour:'2-digit', minute:'2-digit'});
    }

    function copyToClipboard(text, btn){
      function done(){
        if (!btn) return;
        var orig = btn.getAttribute('data-label') || btn.textContent;
        btn.setAttribute('data-label', orig);
        btn.textContent = 'Copied';
        setTimeout(function(){ btn.textContent = orig; }, 1600);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(fallbackCopy);
      } else {
        fallbackCopy();
      }
      function fallbackCopy(){
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); done(); } catch(e){}
        document.body.removeChild(ta);
      }
    }

    function buildClientCopy(o){
      var lines = [];
      var proj = (o.project_name && o.project_name !== 'غير محدد') ? o.project_name : '';
      var dev = (o.developer_name && o.developer_name !== 'غير محدد') ? o.developer_name : '';
      var header = proj && dev && proj !== dev ? (proj + ' — ' + dev) : (proj || dev || 'عرض عقاري');
      lines.push('*' + header + '*');

      var loc = [o.area, o.activity_type, o.unit_type].filter(function(x){ return x && x !== 'أخرى'; }).join(' | ');
      if (loc) lines.push('• الموقع والنوع: ' + loc);

      if (o.area_sqm_min || o.area_sqm_max) {
        var sqm = (o.area_sqm_min && o.area_sqm_max && o.area_sqm_min !== o.area_sqm_max)
          ? ('من ' + o.area_sqm_min + ' إلى ' + o.area_sqm_max + ' م²')
          : ((o.area_sqm_min || o.area_sqm_max) + ' م²');
        lines.push('• المساحة: ' + sqm);
      }
      if (o.total_price_min) {
        lines.push('• السعر يبدأ من: ' + fmtArNum(o.total_price_min) + ' ج.م');
      }
      if (o.down_payment_min || o.down_payment_pct) {
        var dp = [];
        if (o.down_payment_pct) dp.push(o.down_payment_pct + '%');
        if (o.down_payment_min) dp.push(fmtArNum(o.down_payment_min) + ' ج.م');
        lines.push('• المقدم: ' + dp.join(' — '));
      }
      if (o.installment_years_max) {
        lines.push('• التقسيط: حتى ' + o.installment_years_max + ' سنوات');
      }
      if (o.delivery_years !== null && o.delivery_years !== undefined && o.delivery_years !== '') {
        lines.push('• الاستلام: ' + (Number(o.delivery_years) === 0 ? 'فوري' : 'خلال ' + o.delivery_years + ' سنوات'));
      }
      if (o.cash_discount_pct) {
        lines.push('• خصم الكاش: ' + o.cash_discount_pct + '%');
      }
      if (o.payment_notes) {
        lines.push('• نظام السداد: ' + o.payment_notes);
      }
      if (o.summary_for_search) {
        lines.push('\\n' + o.summary_for_search);
      }
      return lines.join('\\n');
    }

    function copyOffer(source, idx, btn){
      var list = source === 'match' ? lastMatches : allRecent;
      var item = list[idx];
      if (!item) return;
      copyToClipboard(buildClientCopy(item), btn);
    }

    function copyPitch(btn){
      if (!lastAdvice) return;
      copyToClipboard(lastAdvice, btn);
    }

    function renderOfferCard(o, source, idx){
      var sqm = '-';
      if (o.area_sqm_min && o.area_sqm_max && o.area_sqm_min !== o.area_sqm_max) sqm = o.area_sqm_min + '–' + o.area_sqm_max + ' sqm';
      else if (o.area_sqm_min || o.area_sqm_max) sqm = (o.area_sqm_min || o.area_sqm_max) + ' sqm';

      var dp = '-';
      if (o.down_payment_pct && o.down_payment_min) dp = o.down_payment_pct + '% (' + fmtEgp(o.down_payment_min) + ')';
      else if (o.down_payment_min) dp = fmtEgp(o.down_payment_min);
      else if (o.down_payment_pct) dp = o.down_payment_pct + '%';

      var inst = o.installment_years_max ? (o.installment_years_max + ' yrs') : '-';
      var deliv = (o.delivery_years !== null && o.delivery_years !== undefined && o.delivery_years !== '')
        ? (Number(o.delivery_years) === 0 ? 'Ready' : o.delivery_years + ' yrs')
        : '-';

      var waBadge = '';
      if (o.contact_phone) {
        var wn = waNum(o.contact_phone);
        var label = (o.contact_name ? esc(o.contact_name) + ' · ' : '') + esc(o.contact_phone);
        waBadge = '<a class="wa-link" target="_blank" rel="noopener" href="https://wa.me/' + esc(wn) + '">WhatsApp · ' + label + '</a>';
      } else if (o.contact_name) {
        waBadge = '<span class="meta-time">Sender: ' + esc(o.contact_name) + '</span>';
      }

      var tierTag = o.match_tier ? '<span class="tag tag-tier">' + esc(o.match_tier) + '</span>' : '';
      var notes = o.payment_notes || o.summary_for_search || '';

      return '<div class="offer-card">'
        + '<div class="offer-top">'
          + '<div>'
            + '<div class="offer-name">' + esc(o.project_name || 'غير محدد') + '</div>'
            + '<div class="offer-dev">' + esc(o.developer_name || '') + '</div>'
          + '</div>'
          + '<div class="tags">'
            + tierTag
            + (o.area ? '<span class="tag">' + esc(o.area) + '</span>' : '')
            + (o.activity_type ? '<span class="tag">' + esc(o.activity_type) + '</span>' : '')
            + (o.unit_type ? '<span class="tag">' + esc(o.unit_type) + '</span>' : '')
          + '</div>'
        + '</div>'
        + '<div class="specs">'
          + '<div><div class="spec-label">Starting Price</div><div class="spec-val">' + esc(fmtEgp(o.total_price_min)) + '</div></div>'
          + '<div><div class="spec-label">Down Payment</div><div class="spec-val">' + esc(dp) + '</div></div>'
          + '<div><div class="spec-label">Installments</div><div class="spec-val">' + esc(inst) + '</div></div>'
          + '<div><div class="spec-label">Area / Delivery</div><div class="spec-val">' + esc(sqm + (deliv !== '-' ? ' · ' + deliv : '')) + '</div></div>'
        + '</div>'
        + (notes ? '<div class="offer-notes">' + esc(notes) + '</div>' : '')
        + '<div class="offer-foot">'
          + '<div class="row">' + waBadge + '<span class="meta-time">' + esc(fmtDate(o.source_updated_at)) + '</span></div>'
          + '<button class="btn btn-ghost btn-sm" onclick="copyOffer(\\'' + source + '\\',' + idx + ',this)">Copy for Client</button>'
        + '</div>'
      + '</div>';
    }

    function showAuth(msg){
      document.getElementById('mainApp').style.display = 'none';
      document.getElementById('authBox').style.display = 'block';
      document.getElementById('authErr').textContent = msg || '';
    }

    async function savePwd(){
      var v = document.getElementById('pwdInput').value.trim();
      localStorage.setItem('broker_pwd', v);
      await refreshStatus(true);
    }

    function loadTxtFile(input){
      var file = input.files && input.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function(e){
        document.getElementById('manualText').value = e.target.result || '';
        if (!document.getElementById('gName').value) {
          document.getElementById('gName').value = file.name.replace(/\\.txt$/i, '');
        }
      };
      reader.readAsText(file);
    }

    function syncAreaFilter(){
      var sel = document.getElementById('areaFilter');
      var cur = sel.value;
      var areas = {};
      allRecent.forEach(function(o){ if (o.area) areas[o.area] = true; });
      var list = Object.keys(areas).sort();
      sel.innerHTML = '<option value="">All Areas</option>' + list.map(function(a){
        return '<option value="' + esc(a) + '"' + (a === cur ? ' selected' : '') + '>' + esc(a) + '</option>';
      }).join('');
    }

    function renderRecent(){
      var term = (document.getElementById('filterInput').value || '').trim().toLowerCase();
      var areaVal = document.getElementById('areaFilter').value;
      var matchedIndices = [];
      allRecent.forEach(function(o, i){
        if (areaVal && o.area !== areaVal) return;
        if (term) {
          var hay = ((o.project_name || '') + ' ' + (o.developer_name || '') + ' ' + (o.area || '') + ' ' + (o.activity_type || '') + ' ' + (o.unit_type || '') + ' ' + (o.contact_name || '')).toLowerCase();
          if (hay.indexOf(term) === -1) return;
        }
        matchedIndices.push(i);
      });

      document.getElementById('shownCount').textContent = matchedIndices.length + ' shown';
      var box = document.getElementById('recent');
      if (!matchedIndices.length) {
        box.innerHTML = '<div class="empty">No matching offers found.</div>';
        return;
      }
      box.innerHTML = matchedIndices.map(function(i){
        return renderOfferCard(allRecent[i], 'recent', i);
      }).join('');
    }

    async function importOffers(){
      var rawText = document.getElementById('manualText').value.trim();
      var groupName = document.getElementById('gName').value.trim();
      if (!rawText) return;
      var btn = document.getElementById('impBtn');
      btn.disabled = true; btn.textContent = 'Analyzing...';
      document.getElementById('impMsg').textContent = '';
      try {
        var r = await fetch('/api/import', {method:'POST', headers:authHeaders(), body:JSON.stringify({groupName:groupName, rawText:rawText})});
        if (r.status === 401) return showAuth('Invalid access password.');
        var d = await r.json();
        var el = document.getElementById('impMsg');
        el.className = d.error ? 'err' : 'ok';
        el.textContent = d.message || d.error || '';
        if (!d.error) document.getElementById('manualText').value = '';
        refreshStatus();
      } finally {
        btn.disabled = false; btn.textContent = 'Analyze & Save';
      }
    }

    async function refreshStatus(fromLogin){
      try {
        var r = await fetch('/api/status', {headers:authHeaders()});
        if (r.status === 401) { showAuth(fromLogin ? 'Invalid access password.' : ''); return; }
        var d = await r.json();
        document.getElementById('authBox').style.display = 'none';
        document.getElementById('mainApp').style.display = 'block';
        document.getElementById('oc').textContent = d.offersCount;
        document.getElementById('gc').textContent = d.groupsCount;
        document.getElementById('md').textContent = d.activeModel || '-';
        allRecent = d.recent || [];
        syncAreaFilter();
        renderRecent();
      } catch(e){}
    }

    async function searchOffers(){
      var q = document.getElementById('q').value.trim();
      if (!q) return;
      var btn = document.getElementById('btn');
      var errEl = document.getElementById('matchErr');
      errEl.textContent = '';
      btn.disabled = true; btn.textContent = 'Searching...';
      try {
        var r = await fetch('/api/match', {method:'POST', headers:authHeaders(), body:JSON.stringify({query:q})});
        if (r.status === 401) return showAuth('Invalid access password.');
        var d = await r.json();
        if (d.error) { errEl.textContent = d.error; return; }

        lastMatches = d.matches || [];
        lastAdvice = d.advice || '';
        document.getElementById('resBox').style.display = 'block';
        document.getElementById('advice').textContent = lastAdvice || 'لا توجد عروض مطابقة حالياً في قاعدة البيانات — جرّب توسيع الميزانية أو المنطقة.';
        document.getElementById('copyPitchBtn').style.display = lastAdvice ? 'inline-flex' : 'none';
        document.getElementById('cards').innerHTML = lastMatches.length
          ? lastMatches.map(function(m, idx){ return renderOfferCard(m, 'match', idx); }).join('')
          : '<div class="empty">No exact or close matches in database yet.</div>';
      } finally {
        btn.disabled = false; btn.textContent = 'Find Matches';
      }
    }

    refreshStatus();
    setInterval(refreshStatus, 15000);
  </script>
</body>
</html>`);
});

export default app;
