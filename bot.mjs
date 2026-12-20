import 'dotenv/config';
import crypto from 'crypto';
import zlib from 'zlib';
import express from 'express';
import pino from 'pino';
import QRCode from 'qrcode';
import { createClient } from '@supabase/supabase-js';
import * as baileys from '@whiskeysockets/baileys';

const makeWASocket = baileys.default?.default || baileys.default || baileys.makeWASocket;
const {
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  initAuthCreds,
  BufferJSON,
  proto
} = baileys;

const PORT = process.env.PORT || 3000;
const HISTORY_DAYS = Math.max(1, Number(process.env.HISTORY_DAYS || 14));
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

if (!GEMINI_KEY || !SUPABASE_URL || !SUPABASE_KEY) {
  console.error('❌ Missing env vars: GEMINI_API_KEY / SUPABASE_URL / SUPABASE_SECRET_KEY');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const groupCache = new Map();
const chatNamesCache = new Map();
const seenHashes = new Set();
const liveQueue = [];
const historyQueue = [];
let isProcessingQueue = false;
let isStartingWA = false;
let waStatus = 'Initializing...';
let currentQrDataUrl = null;

const REAL_ESTATE_RE = /(مقدم|قسط|اقساط|أقساط|سنين|سنة|مليون|الف|ألف|متر|م2|م²|استلام|تشطيب|كمبوند|كومباوند|مول|مشروع|مطور|وحدة|وحدات|شقة|شقق|فيلا|فيلات|تاون|توين|دوبلكس|بنتهاوس|شاليه|محل|مكتب|عيادة|اداري|إداري|تجاري|طبي|فندقي|سكني|سعر|اسعار|أسعار|خصم|كاش|لونش|لونت?ش|طرح|حجز|استثمار|عائد|تجمع|زايد|اكتوبر|أكتوبر|عاصمة|العاصمة|ساحل|سخنة|مستقبل|شروق|عبور|eoi|dp|down\s*payment|installment|price|sqm|m2|compound|mall|launch|delivery|studio|villa|chalet|office|clinic|retail|commercial|admin|residential|egp|million)/i;

// ---------- Auto-Discover Active Gemini Models ----------
async function discoverModels() {
  if (modelsDiscovered) return;
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${GEMINI_KEY}`;
    const res = await fetch(url);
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
    console.log(`🤖 Active Models: ${MODEL_POOLS.text.slice(0, 6).join(' -> ')}`);
  } catch {}
}

// ---------- Helpers ----------
function toNum(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'object' && typeof v.toNumber === 'function') return v.toNumber();
  return Number(v) || 0;
}

function cleanMime(raw) {
  return String(raw || '').split(';')[0].trim().toLowerCase();
}

function formatPhoneFromJid(jid) {
  if (!jid || !jid.endsWith('@s.whatsapp.net')) return null;
  const digits = jid.split('@')[0].split(':')[0].replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('201') && digits.length === 12) return '0' + digits.slice(2);
  return '+' + digits;
}

function unwrapMessage(m) {
  let cur = m;
  for (let i = 0; i < 6 && cur; i++) {
    if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
    else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
    else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
    else if (cur.viewOnceMessageV2Extension?.message) cur = cur.viewOnceMessageV2Extension.message;
    else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
    else if (cur.editedMessage?.message) cur = cur.editedMessage.message;
    else break;
  }
  return cur;
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function readZipEntries(buf, matchFn) {
  const entries = {};
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) return entries;

  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  let pos = cdOffset;
  const end = Math.min(buf.length, cdOffset + cdSize);

  while (pos + 46 <= end && buf.readUInt32LE(pos) === 0x02014b50) {
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;

    if (!matchFn(name)) continue;
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) continue;

    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) continue;

    const raw = buf.subarray(dataStart, dataStart + compSize);
    try {
      if (method === 0) entries[name] = raw.toString('utf8');
      else if (method === 8) entries[name] = zlib.inflateRawSync(raw).toString('utf8');
    } catch {}
  }
  return entries;
}

function extractDocxText(buf) {
  const entries = readZipEntries(buf, n => n === 'word/document.xml');
  const xml = entries['word/document.xml'];
  if (!xml) return '';
  return decodeXmlEntities(
    xml
      .replace(/<\/w:p>/g, '\n')
      .replace(/<\/w:tc>/g, ' | ')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractXlsxText(buf) {
  const entries = readZipEntries(
    buf,
    n => n === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/i.test(n)
  );
  const shared = [];
  if (entries['xl/sharedStrings.xml']) {
    const siMatches = entries['xl/sharedStrings.xml'].matchAll(/<si[^>]*>([\s\S]*?)<\/si>/g);
    for (const m of siMatches) {
      const texts = [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(t => decodeXmlEntities(t[1]));
      shared.push(texts.join(''));
    }
  }

  const sheetNames = Object.keys(entries)
    .filter(n => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n))
    .sort();

  const out = [];
  for (const sName of sheetNames.slice(0, 4)) {
    const rows = [...entries[sName].matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].slice(0, 150);
    for (const r of rows) {
      const cells = [];
      for (const c of r[1].matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = c[1];
        const body = c[2];
        let val = '';
        if (/t="s"/.test(attrs)) {
          const vm = body.match(/<v>(\d+)<\/v>/);
          if (vm) val = shared[Number(vm[1])] || '';
        } else if (/t="inlineStr"/.test(attrs)) {
          const tm = body.match(/<t[^>]*>([\s\S]*?)<\/t>/);
          if (tm) val = decodeXmlEntities(tm[1]);
        } else {
          const vm = body.match(/<v>([^<]+)<\/v>/);
          if (vm) val = decodeXmlEntities(vm[1]);
        }
        val = val.replace(/\s+/g, ' ').trim();
        if (val) cells.push(val);
      }
      if (cells.length) out.push(cells.join(' | '));
    }
  }
  return out.join('\n').trim();
}

// ---------- Supabase Auth State for Baileys ----------
async function useSupabaseAuthState() {
  const writeData = async (id, data) => {
    const payload = JSON.parse(JSON.stringify(data, BufferJSON.replacer));
    await supabase.from('wa_auth_state').upsert({
      id,
      data: payload,
      updated_at: new Date().toISOString()
    });
  };

  const readData = async (id) => {
    const { data } = await supabase
      .from('wa_auth_state')
      .select('data')
      .eq('id', id)
      .maybeSingle();
    if (!data?.data) return null;
    return JSON.parse(JSON.stringify(data.data), BufferJSON.reviver);
  };

  const creds = (await readData('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          if (!ids.length) return {};
          const fullIds = ids.map(id => `${type}-${id}`);
          const { data: rows } = await supabase
            .from('wa_auth_state')
            .select('id, data')
            .in('id', fullIds);
          const map = new Map((rows || []).map(r => [r.id, r.data]));
          const result = {};
          for (const id of ids) {
            const raw = map.get(`${type}-${id}`);
            if (raw) {
              let val = JSON.parse(JSON.stringify(raw), BufferJSON.reviver);
              if (type === 'app-state-sync-key' && val && proto?.Message?.AppStateSyncKeyData) {
                val = proto.Message.AppStateSyncKeyData.fromObject(val);
              }
              result[id] = val;
            }
          }
          return result;
        },
        set: async (data) => {
          const upserts = [];
          const deletes = [];
          const now = new Date().toISOString();
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              if (value) {
                upserts.push({
                  id: key,
                  data: JSON.parse(JSON.stringify(value, BufferJSON.replacer)),
                  updated_at: now
                });
              } else {
                deletes.push(key);
              }
            }
          }
          if (upserts.length) {
            await supabase.from('wa_auth_state').upsert(upserts);
          }
          if (deletes.length) {
            await supabase.from('wa_auth_state').delete().in('id', deletes);
          }
        }
      }
    },
    saveCreds: async () => {
      await writeData('creds', creds);
    }
  };
}

// ---------- Gemini Smart Router ----------
function getLiveModels(tier = 'text') {
  const pool = (MODEL_POOLS[tier] || MODEL_POOLS.text).filter(m => !deadModels.has(m));
  const fallback = pool.length ? pool : ['gemini-helium'];
  const now = Date.now();
  const ready = fallback.filter(m => (modelCooldownUntil.get(m) || 0) <= now);
  const cooling = fallback
    .filter(m => (modelCooldownUntil.get(m) || 0) > now)
    .sort((a, b) => (modelCooldownUntil.get(a) || 0) - (modelCooldownUntil.get(b) || 0));
  return { ready, cooling };
}

async function callGeminiWithFallback({ systemPrompt, parts, jsonMode = false, tier = 'text', temperature = 0.1 }) {
  if (!modelsDiscovered) await discoverModels();
  let lastErr = null;

  for (let pass = 0; pass < 2; pass++) {
    const { ready, cooling } = getLiveModels(tier);
    let candidates = ready;

    if (!candidates.length && cooling.length) {
      const waitMs = Math.min(35000, Math.max(8000, (modelCooldownUntil.get(cooling[0]) || 0) - Date.now() + 1500));
      console.log(`⏳ All models cooling down — retrying in ${Math.round(waitMs / 1000)}s...`);
      await new Promise(r => setTimeout(r, waitMs));
      candidates = cooling;
    }

    for (const model of candidates) {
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
          console.log(`🚫 Disabled unavailable model: ${model}`);
          continue;
        }
        if (res.status === 429 || res.status === 503 || res.status === 500) {
          const coolMs = res.status === 429 ? 45000 : 25000;
          modelCooldownUntil.set(model, Date.now() + coolMs);
          console.log(`⚡ ${model} busy (${res.status}) — switching model...`);
          continue;
        }
        throw lastErr;
      } catch (err) {
        lastErr = err;
        if (/HTTP 400/.test(err.message)) throw err;
        await new Promise(r => setTimeout(r, 4000));
      }
    }
  }
  throw lastErr || new Error('All Gemini models are temporarily busy.');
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
  if (!text || text.trim().length < 5) return null;
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=${GEMINI_KEY}`;
    const res = await fetch(url, {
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

const EXTRACTION_PROMPT = `أنت محلل بيانات سوق عقاري مصري متخصص في استخراج العروض من رسائل الواتساب (جروبات المطورين أو رسائل السيلز الخاصة)، سواء كانت نص، صورة، ريكورد صوتي بالعامية المصرية، ملف PDF، شيت Excel، ملف Word، أو فيديو.
حوّل المحتوى لـ JSON منظم بدقة صارمة:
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
  "summary_for_search": "ملخص في سطرين للموقع والمميزات ونظام السداد (ولو ريكورد أو ملف لخّص أهم اللي اتقال فيه)"
}
قواعد:
- لو الرسالة أو الريكورد أو الصورة دردشة شخصية أو تهنئة أو طلب عميل أو وظيفة أو ملهاش علاقة بعرض عقاري، خلي action_type = "irrelevant".
- لو الملف عبارة عن Price List فيها وحدات كتير، لخّص أهم أنواع الوحدات المتاحة (بحد أقصى 10 عناصر في offers) مع أقل مساحة وأقل سعر ومقدم لكل نوع.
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

async function ensureSourceInDB(sock, jid, fallbackName) {
  if (groupCache.has(jid)) return groupCache.get(jid);
  let sourceName = chatNamesCache.get(jid) || fallbackName || jid;
  if (sock && jid.endsWith('@g.us') && (!chatNamesCache.has(jid) || sourceName === jid)) {
    try {
      const meta = await sock.groupMetadata(jid);
      if (meta?.subject) {
        sourceName = meta.subject;
        chatNamesCache.set(jid, sourceName);
      }
    } catch {}
  }

  const { data } = await supabase
    .from('whatsapp_groups')
    .upsert({ group_jid: jid, group_name: sourceName }, { onConflict: 'group_jid' })
    .select('id, group_name, source_priority')
    .single();

  const info = data || { id: null, group_name: sourceName, source_priority: 2 };
  groupCache.set(jid, info);
  return info;
}

async function prepareMediaForGemini(job) {
  const { rawMsg, unwrapped, mediaKind, fileName, rawMime, fileSize, isHistory } = job;
  if (!mediaKind || !rawMsg || !unwrapped) return { inlinePart: null, extraText: '', isHeavy: false };
  if (isHistory && mediaKind === 'video') return { inlinePart: null, extraText: '', isHeavy: false };

  const MAX_BYTES = 14 * 1024 * 1024;
  if (fileSize && fileSize > MAX_BYTES) {
    return { inlinePart: null, extraText: `\n(Skipped large attachment ${Math.round(fileSize / 1048576)}MB: ${fileName || mediaKind})`, isHeavy: false };
  }

  let buf;
  try {
    buf = await downloadMediaMessage({ key: rawMsg.key, message: unwrapped }, 'buffer', {});
  } catch {
    return { inlinePart: null, extraText: '', isHeavy: false };
  }
  if (!buf || !buf.length || buf.length > MAX_BYTES) {
    return { inlinePart: null, extraText: '', isHeavy: false };
  }

  const mime = cleanMime(rawMime);
  const ext = (fileName || '').split('.').pop().toLowerCase();

  if (mediaKind === 'image' || mime.startsWith('image/')) {
    return {
      inlinePart: { inline_data: { mime_type: mime.startsWith('image/') ? mime : 'image/jpeg', data: buf.toString('base64') } },
      extraText: '',
      isHeavy: true
    };
  }

  if (mediaKind === 'audio' || mime.startsWith('audio/')) {
    const safeAudioMime = mime.startsWith('audio/') ? mime : 'audio/ogg';
    return {
      inlinePart: { inline_data: { mime_type: safeAudioMime, data: buf.toString('base64') } },
      extraText: '\n(مرفق ريكورد/رسالة صوتية — استمع لها بدقة واستخرج أي عرض عقاري أو أسعار)',
      isHeavy: true
    };
  }

  if (mediaKind === 'video' || mime.startsWith('video/')) {
    if (buf.length <= 12 * 1024 * 1024) {
      return {
        inlinePart: { inline_data: { mime_type: mime.startsWith('video/') ? mime : 'video/mp4', data: buf.toString('base64') } },
        extraText: '\n(مرفق فيديو — استخرج منه أي تفاصيل مشروع أو أسعار)',
        isHeavy: true
      };
    }
    return { inlinePart: null, extraText: '', isHeavy: false };
  }

  if (mime === 'application/pdf' || ext === 'pdf') {
    return {
      inlinePart: { inline_data: { mime_type: 'application/pdf', data: buf.toString('base64') } },
      extraText: `\n(مرفق ملف PDF: ${fileName || 'brochure.pdf'})`,
      isHeavy: true
    };
  }

  if (ext === 'xlsx' || mime.includes('spreadsheetml')) {
    const extracted = extractXlsxText(buf);
    if (extracted) {
      return {
        inlinePart: null,
        extraText: `\n--- Excel Sheet (${fileName || 'sheet.xlsx'}) ---\n${extracted.slice(0, 35000)}`,
        isHeavy: true
      };
    }
  }

  if (ext === 'docx' || mime.includes('wordprocessingml')) {
    const extracted = extractDocxText(buf);
    if (extracted) {
      return {
        inlinePart: null,
        extraText: `\n--- Word Doc (${fileName || 'doc.docx'}) ---\n${extracted.slice(0, 35000)}`,
        isHeavy: true
      };
    }
  }

  if (mime.startsWith('text/') || ['txt', 'csv', 'json', 'md', 'html', 'xml'].includes(ext)) {
    const txt = buf.toString('utf8').trim();
    if (txt) {
      return {
        inlinePart: null,
        extraText: `\n--- File (${fileName || 'file.txt'}) ---\n${txt.slice(0, 35000)}`,
        isHeavy: true
      };
    }
  }

  return { inlinePart: null, extraText: '', isHeavy: false };
}

async function processJob(job) {
  const { sock, jid, isPrivate, isHistory, fallbackName, senderName, senderPhone, text, hash, sourceUpdatedAt } = job;
  const lookbackDays = Math.max(30, HISTORY_DAYS + 7);
  const lookbackIso = new Date(Date.now() - lookbackDays * 86400000).toISOString();

  const { data: dup } = await supabase
    .from('market_offers')
    .select('id')
    .eq('raw_message_hash', hash)
    .gte('created_at', lookbackIso)
    .limit(1);

  if (dup && dup.length > 0) return { saved: 0, note: 'Offer already exists in database.' };

  const source = await ensureSourceInDB(sock, jid, fallbackName);
  const { inlinePart, extraText, isHeavy } = await prepareMediaForGemini(job);

  const combinedText = `${text || ''}${extraText || ''}`.trim();
  if (combinedText.length < 18 && !inlinePart) {
    return { saved: 0, note: 'Unsupported or empty content.' };
  }

  const headerInfo = isPrivate
    ? `نوع المصدر: شات خاص (برايفت)\nاسم المرسل: ${senderName || source.group_name}\nرقم المرسل: ${senderPhone || 'غير معروف'}`
    : `نوع المصدر: جروب واتساب\nاسم الجروب: ${source.group_name}${senderName ? `\nالمرسل: ${senderName}` : ''}`;

  const parts = [{ text: `${headerInfo}\nنص الرسالة:\n${combinedText || '(ميديا بدون نص)'}` }];
  if (inlinePart) parts.push(inlinePart);

  const tier = isHeavy || combinedText.length > 2500 ? 'heavy' : 'text';
  const parsed = await callGeminiJSON(EXTRACTION_PROMPT, parts, tier);

  if (!parsed || parsed.action_type === 'irrelevant') {
    return { saved: 0, note: 'Skipped — non-offer chat.' };
  }

  const projectName = (parsed.project_name || '').trim() || 'غير محدد';
  const developerName = (parsed.developer_name || '').trim() || (!isPrivate ? source.group_name : senderName) || 'غير محدد';
  const area = (parsed.area || '').trim() || 'أخرى';
  const activity = (parsed.activity_type || '').trim() || 'مختلط';
  const msgIso = sourceUpdatedAt || new Date().toISOString();
  const oneHourBeforeMsg = new Date(new Date(msgIso).getTime() - 3600000).toISOString();

  if (parsed.action_type === 'sold_out' && projectName !== 'غير محدد') {
    await supabase
      .from('market_offers')
      .update({ status: 'sold_out' })
      .eq('status', 'active')
      .ilike('project_name', projectName)
      .lt('source_updated_at', msgIso);
    return { saved: 0, note: `Marked ${projectName} as sold out.` };
  }

  if (parsed.action_type === 'price_update' && projectName !== 'غير محدد') {
    await supabase
      .from('market_offers')
      .update({ status: 'superseded' })
      .eq('status', 'active')
      .ilike('project_name', projectName)
      .eq('activity_type', activity)
      .lt('source_updated_at', oneHourBeforeMsg);
  }

  const offersList = Array.isArray(parsed.offers) && parsed.offers.length > 0 ? parsed.offers.slice(0, 12) : [{}];
  const summaryText = `${developerName} ${projectName} ${area} ${activity} ${parsed.summary_for_search || ''}`;
  const embedding = await getEmbedding(summaryText);

  const finalContactName = (parsed.contact_name || '').trim() || senderName || null;
  const finalContactPhone = (parsed.contact_phone || '').trim() || senderPhone || null;

  let savedCount = 0;
  for (const item of offersList) {
    const row = {
      group_id: source.id,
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
      contact_name: finalContactName,
      contact_phone: finalContactPhone,
      status: 'active',
      source_priority: source.source_priority || (isPrivate ? 1 : 2),
      raw_message_hash: hash,
      raw_excerpt: (combinedText || parsed.summary_for_search || '').slice(0, 600),
      embedding,
      source_updated_at: msgIso
    };

    const { error } = await supabase.from('market_offers').insert(row);
    if (!error) {
      savedCount++;
      const tag = isHistory ? '📦 ARCHIVE' : '✅ LIVE';
      console.log(`${tag} [${lastUsedModel}] ${developerName} - ${projectName} (${area} | ${activity})`);
    }
  }
  return { saved: savedCount, note: `Saved ${savedCount} offer(s) for ${projectName} (${area} | ${activity}).` };
}

async function runQueue() {
  if (isProcessingQueue) return;
  isProcessingQueue = true;
  while (liveQueue.length > 0 || historyQueue.length > 0) {
    const isFromLive = liveQueue.length > 0;
    const job = isFromLive ? liveQueue.shift() : historyQueue.shift();
    try {
      await processJob(job);
    } catch (err) {
      const msg = err?.message || String(err);
      const isTransient = /429|503|500|fetch failed|ETIMEDOUT|ECONNRESET|busy/i.test(msg);
      const attempts = (job.attempts || 0) + 1;
      const targetQueue = isFromLive ? liveQueue : historyQueue;
      if (isTransient && attempts <= 3 && targetQueue.length < 1500) {
        job.attempts = attempts;
        targetQueue.push(job);
        console.log(`🔄 Transient error — re-queued (attempt ${attempts}/3)`);
        await new Promise(r => setTimeout(r, 15000));
      } else {
        console.log('⚠️ Skipped message:', msg);
      }
    }
    await new Promise(r => setTimeout(r, 5500));
  }
  isProcessingQueue = false;
}

function enqueueIncomingMessage(sock, msg, isHistory = false) {
  if (!msg?.message || msg.key?.fromMe) return false;

  const jid = msg.key?.remoteJid || '';
  if (!jid || jid === 'status@broadcast' || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return false;

  const nowSec = Math.floor(Date.now() / 1000);
  const cutoffSec = nowSec - HISTORY_DAYS * 86400;
  const msgTsSec = toNum(msg.messageTimestamp);
  if (isHistory && msgTsSec > 0 && msgTsSec < cutoffSec) return false;

  const isGroup = jid.endsWith('@g.us');
  const isPrivate = !isGroup;

  const m = unwrapMessage(msg.message);
  if (!m) return false;

  const text =
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    '';

  let mediaKind = null;
  let fileName = null;
  let rawMime = null;
  let fileSize = 0;
  let mediaSha = null;

  if (m.imageMessage) {
    mediaKind = 'image';
    rawMime = m.imageMessage.mimetype || 'image/jpeg';
    fileSize = toNum(m.imageMessage.fileLength);
    mediaSha = m.imageMessage.fileSha256;
  } else if (m.audioMessage) {
    mediaKind = 'audio';
    rawMime = m.audioMessage.mimetype || 'audio/ogg';
    fileSize = toNum(m.audioMessage.fileLength);
    mediaSha = m.audioMessage.fileSha256;
  } else if (m.documentMessage) {
    mediaKind = 'document';
    fileName = m.documentMessage.fileName || '';
    rawMime = m.documentMessage.mimetype || '';
    fileSize = toNum(m.documentMessage.fileLength);
    mediaSha = m.documentMessage.fileSha256;
  } else if (m.videoMessage) {
    mediaKind = 'video';
    rawMime = m.videoMessage.mimetype || 'video/mp4';
    fileSize = toNum(m.videoMessage.fileLength);
    mediaSha = m.videoMessage.fileSha256;
  }

  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length < 20 && !mediaKind) return false;

  if (isHistory) {
    const ext = (fileName || '').split('.').pop().toLowerCase();
    const isUsefulDoc = mediaKind === 'document' && ['pdf', 'xlsx', 'docx', 'csv', 'txt'].includes(ext);
    const hasRealEstateWords = REAL_ESTATE_RE.test(clean);
    const isRecentImage = mediaKind === 'image' && (msgTsSec === 0 || msgTsSec >= nowSec - 5 * 86400);

    if (!isUsefulDoc && !hasRealEstateWords) {
      if (mediaKind === 'audio' && isPrivate) {
        // Process private voice notes
      } else if (!isRecentImage) {
        return false;
      }
    }
  }

  const shaStr = mediaSha ? Buffer.from(mediaSha).toString('base64') : '';
  const hashSource = shaStr ? `${shaStr}|${clean}` : clean;
  const hash = crypto.createHash('sha256').update(hashSource).digest('hex');

  if (seenHashes.has(hash)) return false;
  seenHashes.add(hash);
  if (seenHashes.size > 5000) {
    const first = seenHashes.values().next().value;
    seenHashes.delete(first);
  }

  const senderJid = isPrivate
    ? (msg.key.remoteJidAlt || jid)
    : (msg.key.participantAlt || msg.key.participant || '');
  const senderPhone = formatPhoneFromJid(senderJid);
  const senderName = (msg.pushName || '').trim() || senderPhone || null;
  const fallbackName = isPrivate
    ? `Private: ${senderName || chatNamesCache.get(jid) || jid}`
    : (chatNamesCache.get(jid) || jid);

  const sourceUpdatedAt = msgTsSec > 0 ? new Date(msgTsSec * 1000).toISOString() : new Date().toISOString();

  const targetQueue = isHistory ? historyQueue : liveQueue;
  const maxLen = isHistory ? 1000 : 300;
  if (targetQueue.length >= maxLen) return false;

  targetQueue.push({
    sock,
    jid,
    isPrivate,
    isHistory,
    fallbackName,
    senderName,
    senderPhone,
    text: clean,
    rawMsg: msg,
    unwrapped: m,
    mediaKind,
    fileName,
    rawMime,
    fileSize,
    hash,
    sourceUpdatedAt
  });
  return true;
}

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
  return msgs.slice(-200);
}

// ---------- WhatsApp Read-Only Connection ----------
async function startWhatsApp() {
  if (isStartingWA) return;
  isStartingWA = true;
  try {
    const { state, saveCreds } = await useSupabaseAuthState();
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      markOnlineOnConnect: false,
      syncFullHistory: true
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        waStatus = 'Waiting for QR Scan';
        try {
          currentQrDataUrl = await QRCode.toDataURL(qr, { width: 260, margin: 2 });
        } catch {}
      }
      if (connection === 'open') {
        currentQrDataUrl = null;
        waStatus = `Connected (${HISTORY_DAYS}d Sync)`;
        console.log(`✅ WhatsApp connected (Groups + Private + Media + ${HISTORY_DAYS}d Archive)`);
      }
      if (connection === 'close') {
        currentQrDataUrl = null;
        const code = lastDisconnect?.error?.output?.statusCode;
        isStartingWA = false;
        if (code === DisconnectReason.loggedOut) {
          waStatus = 'Logged out — generating QR...';
          await supabase.from('wa_auth_state').delete().neq('id', '');
          setTimeout(startWhatsApp, 3000);
        } else {
          waStatus = 'Reconnecting...';
          setTimeout(startWhatsApp, 5000);
        }
      }
    });

    sock.ev.on('messaging-history.set', ({ chats, messages }) => {
      for (const c of chats || []) {
        const name = c.name || c.subject || c.conversationName;
        if (c.id && name) chatNamesCache.set(c.id, name);
      }

      const sorted = [...(messages || [])].sort(
        (a, b) => toNum(b.messageTimestamp) - toNum(a.messageTimestamp)
      );

      let added = 0;
      for (const msg of sorted) {
        if (enqueueIncomingMessage(sock, msg, true)) added++;
      }
      if (added > 0) {
        console.log(`📦 Archive (${HISTORY_DAYS}d): queued ${added} candidate offers (total archive queue: ${historyQueue.length})`);
        runQueue();
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;
      const isHist = type === 'append';
      let added = 0;
      for (const msg of messages) {
        if (enqueueIncomingMessage(sock, msg, isHist)) added++;
      }
      if (added > 0) runQueue();
    });
  } catch (err) {
    isStartingWA = false;
    waStatus = 'Connection error — retrying...';
    console.error('WA Start Error:', err.message);
    setTimeout(startWhatsApp, 8000);
  }
}

// ---------- Web Server & Password Protection ----------
const app = express();
app.use(express.json({ limit: '5mb' }));

app.get('/health', (_req, res) => res.status(200).send('OK'));

function requireAuth(req, res, next) {
  if (!APP_PASSWORD) return next();
  const provided = (req.headers['x-app-password'] || '').trim();
  if (provided !== APP_PASSWORD) {
    return res.status(401).json({ error: 'Invalid access password.', needsAuth: true });
  }
  next();
}

app.get('/api/status', requireAuth, async (_req, res) => {
  const { count: offersCount } = await supabase.from('market_offers').select('*', { count: 'exact', head: true }).eq('status', 'active');
  const { count: groupsCount } = await supabase.from('whatsapp_groups').select('*', { count: 'exact', head: true });
  const { data: recent } = await supabase
    .from('market_offers')
    .select('developer_name, project_name, area, activity_type, unit_type, area_sqm_min, area_sqm_max, total_price_min, down_payment_min, down_payment_pct, installment_years_max, delivery_years, cash_discount_pct, payment_notes, summary_for_search, contact_name, contact_phone, source_updated_at')
    .eq('status', 'active')
    .order('source_updated_at', { ascending: false })
    .limit(60);
  res.json({
    waStatus,
    activeModel: lastUsedModel,
    qrDataUrl: currentQrDataUrl,
    offersCount: offersCount || 0,
    groupsCount: groupsCount || 0,
    queueLength: liveQueue.length + historyQueue.length,
    liveQueueLength: liveQueue.length,
    historyQueueLength: historyQueue.length,
    recent: recent || []
  });
});

app.post('/api/import', requireAuth, async (req, res) => {
  try {
    const groupName = (req.body?.groupName || 'Manual Import').trim();
    const rawText = (req.body?.rawText || '').trim();
    if (rawText.length < 20) return res.status(400).json({ error: 'Text is too short. Paste a full offer or upload a .txt export.' });

    const msgs = splitWhatsAppExport(rawText);
    const jid = 'manual:' + groupName;

    if (msgs.length === 1) {
      const clean = msgs[0].replace(/\s+/g, ' ').trim();
      const hash = crypto.createHash('sha256').update(clean).digest('hex');
      const result = await processJob({ sock: null, jid, isPrivate: false, fallbackName: groupName, text: clean, hash });
      return res.json({ message: result.note });
    }

    for (const m of msgs) {
      const clean = m.replace(/\s+/g, ' ').trim();
      const hash = crypto.createHash('sha256').update(clean).digest('hex');
      historyQueue.push({ sock: null, jid, isPrivate: false, isHistory: true, fallbackName: groupName, text: clean, hash });
    }
    runQueue();
    res.json({ message: `Queued ${msgs.length} messages for processing.` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/match', requireAuth, async (req, res) => {
  try {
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

    res.json({ filters, matches: matches || [], advice });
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
  <title>Broker Desk — Local Node</title>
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
    .qr-wrap{text-align:center;padding:8px 0}
    .qr-wrap img{border-radius:10px;background:#fff;padding:10px;max-width:230px;width:100%}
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
          <p id="st">WhatsApp: Initializing...</p>
        </div>
        <div class="metrics">
          <div class="pill">Offers <strong id="oc">0</strong></div>
          <div class="pill">Sources <strong id="gc">0</strong></div>
          <div class="pill">Queue <strong id="ql">0</strong></div>
          <div class="pill">Model <strong id="md">-</strong></div>
        </div>
      </div>

      <div class="card" id="qrCard" style="display:none">
        <div class="card-head">
          <h2 class="card-title">Link WhatsApp</h2>
          <span class="card-sub">Linked Devices &rarr; Link a Device</span>
        </div>
        <div class="qr-wrap">
          <img id="qrImg" alt="WhatsApp QR" />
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
        document.getElementById('st').textContent = 'WhatsApp: ' + d.waStatus;
        document.getElementById('oc').textContent = d.offersCount;
        document.getElementById('gc').textContent = d.groupsCount;
        document.getElementById('ql').textContent = d.liveQueueLength + 'L / ' + d.historyQueueLength + 'A';
        document.getElementById('md').textContent = d.activeModel || '-';
        var qrCard = document.getElementById('qrCard');
        if (d.qrDataUrl) {
          qrCard.style.display = 'block';
          document.getElementById('qrImg').src = d.qrDataUrl;
        } else {
          qrCard.style.display = 'none';
        }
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
    setInterval(refreshStatus, 8000);
  </script>
</body>
</html>`);
});

app.listen(PORT, async () => {
  console.log(`🚀 Server running on port ${PORT}`);
  if (process.env.RESET_WA === '1') {
    console.log(`🧹 Clearing old WhatsApp session for fresh QR + ${HISTORY_DAYS}d archive sync...`);
    await supabase.from('wa_auth_state').delete().neq('id', '');
  }
  await discoverModels();
  startWhatsApp();
});
