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
const noSearchModels = new Set();
let lastUsedModel = MODEL_POOLS.text[0];
let modelsDiscovered = false;

if (!GEMINI_KEY || !SUPABASE_URL || !SUPABASE_KEY) {
  console.error('❌ Missing env vars: GEMINI_API_KEY / SUPABASE_URL / SUPABASE_SECRET_KEY');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const groupCache = new Map();
const projectLocCache = new Map();
const chatNamesCache = new Map();
const recentChatContext = new Map();
const seenHashes = new Set();
const liveQueue = [];
const historyQueue = [];
let isProcessingQueue = false;
let isStartingWA = false;
let waStatus = 'Initializing...';
let currentQrDataUrl = null;

const VALID_AREAS = [
  'التجمع الخامس', 'القاهرة الجديدة', 'العاصمة الإدارية', 'الشيخ زايد',
  '6 أكتوبر', 'زايد الجديدة', 'أكتوبر الجديدة', 'مستقبل سيتي',
  'الساحل الشمالي', 'العين السخنة', 'الشروق', 'العبور',
  'المعادي', 'مدينة نصر', 'هليوبوليس الجديدة', 'مدينتي', 'أخرى'
];

const REAL_ESTATE_RE = /(مقدم|قسط|اقساط|أقساط|سنين|سنة|مليون|الف|ألف|متر|م2|م²|استلام|تشطيب|كمبوند|كومباوند|مول|مشروع|مطور|وحدة|وحدات|شقة|شقق|فيلا|فيلات|تاون|توين|دوبلكس|بنتهاوس|شاليه|محل|مكتب|عيادة|اداري|إداري|تجاري|طبي|فندقي|سكني|سعر|اسعار|أسعار|خصم|كاش|لونش|طرح|حجز|عائد|تجمع|زايد|اكتوبر|أكتوبر|عاصمة|العاصمة|ساحل|سخنة|مستقبل|شروق|عبور|eoi|dp|down\s*payment|installment|price|sqm|m2|compound|mall|launch|delivery|studio|villa|chalet|office|clinic|retail|commercial|admin|residential|egp|million)/i;

// ---------- Helpers ----------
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

function buildMapsUrl(query) {
  const q = String(query || '').trim();
  if (!q) return null;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
}

function extractJsonObject(raw) {
  if (!raw) return {};
  const cleaned = raw.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (m) {
      try { return JSON.parse(m[0]); } catch {}
    }
    return {};
  }
}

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
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function readZipEntries(buf, matchFn) {
  const entries = {};
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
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
  return decodeXmlEntities(xml.replace(/<\/w:p>/g, '\n').replace(/<\/w:tc>/g, ' | ').replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function extractXlsxText(buf) {
  const entries = readZipEntries(buf, n => n === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/i.test(n));
  const shared = [];
  if (entries['xl/sharedStrings.xml']) {
    for (const m of entries['xl/sharedStrings.xml'].matchAll(/<si[^>]*>([\s\S]*?)<\/si>/g)) {
      const texts = [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(t => decodeXmlEntities(t[1]));
      shared.push(texts.join(''));
    }
  }
  const sheetNames = Object.keys(entries).filter(n => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n)).sort();
  const out = [];
  for (const sName of sheetNames.slice(0, 4)) {
    const rows = [...entries[sName].matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].slice(0, 150);
    for (const r of rows) {
      const cells = [];
      for (const c of r[1].matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = c[1], body = c[2];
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

// ---------- Auto-Discover Active Gemini Models (Excludes transcribe/image/etc.) ----------
async function discoverModels() {
  if (modelsDiscovered) return;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${GEMINI_KEY}`);
    if (!res.ok) return;
    const data = await res.json();
    const excludeRe = /embedding|imagen|image|veo|tts|audio|live|aqa|robotics|computer-use|deep-research|customtools|transcribe|translate|med|shield|learnlm|gemma|2\.0-flash|2\.5-flash/i;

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
      return 6;
    };

    MODEL_POOLS.text = [...new Set([...CUSTOM_MODELS, 'gemini-helium', ...[...valid].sort((a, b) => scoreText(a) - scoreText(b)), 'gemini-flash-latest'])].filter(m => !deadModels.has(m));
    MODEL_POOLS.heavy = [...new Set([...CUSTOM_MODELS, ...[...valid].sort((a, b) => scoreHeavy(a) - scoreHeavy(b)), 'gemini-helium', 'gemini-flash-latest'])].filter(m => !deadModels.has(m));
    modelsDiscovered = true;
    console.log(`🤖 Active Models: ${MODEL_POOLS.text.slice(0, 6).join(' -> ')}`);
  } catch {}
}

// ---------- Gemini Smart Router ----------
function getLiveModels(tier = 'text', useSearch = false) {
  const pool = (MODEL_POOLS[tier] || MODEL_POOLS.text).filter(
    m => !deadModels.has(m) && (!useSearch || !noSearchModels.has(m))
  );
  const fallback = pool.length ? pool : (useSearch ? [] : ['gemini-helium']);
  const now = Date.now();
  const ready = fallback.filter(m => (modelCooldownUntil.get(m) || 0) <= now);
  const cooling = fallback
    .filter(m => (modelCooldownUntil.get(m) || 0) > now)
    .sort((a, b) => (modelCooldownUntil.get(a) || 0) - (modelCooldownUntil.get(b) || 0));
  return { ready, cooling };
}

async function callGemini({ systemPrompt, parts, jsonMode = false, useSearch = false, tier = 'text', temperature = 0.1 }) {
  if (!modelsDiscovered) await discoverModels();
  let lastErr = null;

  for (let pass = 0; pass < 2; pass++) {
    const { ready, cooling } = getLiveModels(tier, useSearch);
    let candidates = ready;

    if (!candidates.length && cooling.length) {
      const waitMs = Math.min(35000, Math.max(8000, (modelCooldownUntil.get(cooling[0]) || 0) - Date.now() + 1500));
      console.log(`⏳ Models cooling — retrying in ${Math.round(waitMs / 1000)}s...`);
      await new Promise(r => setTimeout(r, waitMs));
      candidates = cooling;
    }

    for (const model of candidates) {
      if (deadModels.has(model)) continue;
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_KEY}`;
      const generationConfig = { temperature };
      if (jsonMode && !useSearch) generationConfig.responseMimeType = 'application/json';

      const body = {
        contents: [{ role: 'user', parts }],
        generationConfig
      };
      if (systemPrompt) body.system_instruction = { parts: [{ text: systemPrompt }] };
      if (useSearch) body.tools = [{ google_search: {} }];

      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });

        if (res.ok) {
          const data = await res.json();
          const raw = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
          lastUsedModel = model;
          return jsonMode ? extractJsonObject(raw) : (raw || null);
        }

        const errText = await res.text();
        lastErr = new Error(`Gemini (${model}) HTTP ${res.status}: ${errText.slice(0, 140)}`);

        if (res.status === 404 || /no longer available|not found|not supported|developer instruction|system instruction/i.test(errText)) {
          deadModels.add(model);
          console.log(`🚫 Disabled incompatible model: ${model}`);
          continue;
        }
        if (res.status === 429 || res.status === 503 || res.status === 500) {
          modelCooldownUntil.set(model, Date.now() + (res.status === 429 ? 45000 : 25000));
          continue;
        }
        if (res.status === 400 && useSearch) {
          noSearchModels.add(model);
          continue;
        }
        throw lastErr;
      } catch (err) {
        lastErr = err;
        if (/HTTP 400/.test(err.message) && !useSearch) throw err;
        await new Promise(r => setTimeout(r, 3000));
      }
    }
  }
  throw lastErr || new Error('All Gemini models are temporarily busy.');
}

async function getEmbedding(text) {
  if (!text || text.trim().length < 5) return null;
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

// ---------- AI Group & Project Memory ----------
async function lookupEgyptRealEstate({ groupName = '', developerName = '', projectName = '', sampleText = '' }) {
  const cleanGroup = cleanBrokerName(groupName);
  const cleanDev = cleanBrokerName(developerName);
  const cleanPrj = cleanBrokerName(projectName);
  const cacheKey = `${cleanDev}|${cleanPrj}|${cleanGroup}`.toLowerCase();
  if (projectLocCache.has(cacheKey)) return projectLocCache.get(cacheKey);

  const prompt = `أنت خبير في السوق العقاري المصري. حدد البيانات الدقيقة للكيان/المشروع ده:
اسم الجروب بعد التنظيف: ${cleanGroup || 'غير متوفر'}
المطور المحتمل: ${cleanDev || 'غير متوفر'}
المشروع المحتمل: ${cleanPrj || 'غير متوفر'}
مقتطف من الرسالة: ${(sampleText || '').slice(0, 350)}

رد بـ JSON صافي فقط بدون أي شرح أو كلام قبله أو بعده:
{
  "developer_name": "الاسم الرسمي للمطور العقاري بدون أي اسم شركة بروكريدج زي Green أو b.elmetr أو بالمتر",
  "project_name": "اسم المشروع الرسمي لو الجروب أو الرسالة لمشروع واحد محدد، أو null لو المطور عنده مشاريع كتير ومش واضح انهي مشروع",
  "area": "واحدة فقط من القائمة: ${VALID_AREAS.join(' | ')}",
  "sub_area": "الحي أو المنطقة الدقيقة زي R8 أو R7 أو الداون تاون أو المستثمرين الجنوبية أو بيت الوطن أو محور بن زايد أو null",
  "activity_type": "سكني | تجاري | إداري | طبي | فندقي | مختلط",
  "maps_query": "أدق جملة بحث لفتح موقع المشروع على Google Maps بالإنجليزي (مثلاً: Janora Residence Orbis New Administrative Capital Egypt)"
}`;

  try {
    let info = null;
    try {
      info = await callGemini({ parts: [{ text: prompt }], jsonMode: true, useSearch: true, tier: 'heavy', temperature: 0.1 });
    } catch {}
    if (!info || !Object.keys(info).length) {
      info = await callGemini({ parts: [{ text: prompt }], jsonMode: true, useSearch: false, tier: 'text', temperature: 0.1 });
    }
    const result = {
      developer_name: cleanBrokerName(info?.developer_name || cleanDev || cleanGroup) || null,
      project_name: cleanBrokerName(info?.project_name) || null,
      area: VALID_AREAS.includes(info?.area) ? info.area : null,
      sub_area: (info?.sub_area || '').trim() || null,
      activity_type: (info?.activity_type || '').trim() || null,
      maps_url: info?.maps_query ? buildMapsUrl(info.maps_query) : null
    };
    projectLocCache.set(cacheKey, result);
    return result;
  } catch {
    return null;
  }
}

async function ensureSourceInDB(sock, jid, fallbackName, sampleText = '') {
  let cached = groupCache.get(jid);
  let sourceName = cached?.group_name || chatNamesCache.get(jid) || fallbackName || jid;

  if (sock && jid.endsWith('@g.us') && (!chatNamesCache.has(jid) || sourceName === jid)) {
    try {
      const meta = await sock.groupMetadata(jid);
      if (meta?.subject) {
        sourceName = meta.subject;
        chatNamesCache.set(jid, sourceName);
      }
    } catch {}
  }

  if (!cached) {
    const { data: existing } = await supabase
      .from('whatsapp_groups')
      .select('id, group_name, source_priority, default_developer, default_project, default_area, default_sub_area, default_activity, maps_url, profile_learned')
      .eq('group_jid', jid)
      .maybeSingle();

    if (existing) {
      cached = existing;
      if (sourceName !== jid && existing.group_name !== sourceName) {
        await supabase.from('whatsapp_groups').update({ group_name: sourceName }).eq('id', existing.id);
        cached.group_name = sourceName;
      }
    } else {
      const { data: created } = await supabase
        .from('whatsapp_groups')
        .upsert({ group_jid: jid, group_name: sourceName }, { onConflict: 'group_jid' })
        .select('id, group_name, source_priority, default_developer, default_project, default_area, default_sub_area, default_activity, maps_url, profile_learned')
        .single();
      cached = created || { id: null, group_name: sourceName, source_priority: 2 };
    }
  }

  if (jid.endsWith('@g.us') && cached.id && !cached.profile_learned && sourceName !== jid) {
    const cleanName = cleanBrokerName(sourceName);
    if (cleanName.length >= 2) {
      const learned = await lookupEgyptRealEstate({ groupName: sourceName, sampleText });
      if (learned) {
        const updates = {
          default_developer: cached.default_developer || learned.developer_name,
          default_project: cached.default_project || learned.project_name,
          default_area: cached.default_area || (learned.area && learned.area !== 'أخرى' ? learned.area : null),
          default_sub_area: cached.default_sub_area || learned.sub_area,
          default_activity: cached.default_activity || learned.activity_type,
          maps_url: cached.maps_url || learned.maps_url,
          profile_learned: true
        };
        await supabase.from('whatsapp_groups').update(updates).eq('id', cached.id);
        cached = { ...cached, ...updates };
        console.log(`🧠 Learned group [${sourceName}] => ${cached.default_developer || '-'} | ${cached.default_area || '-'} | ${cached.default_activity || '-'}`);
      }
    }
  }

  groupCache.set(jid, cached);
  return cached;
}

const EXTRACTION_PROMPT = `أنت محلل بيانات سوق عقاري مصري خبير جداً بالمطورين والمشاريع المصرية.
مهمتك استخراج **عروض البيع الحقيقية فقط** من رسائل الواتساب (نص، صورة، ريكورد، PDF، Excel، Word).

قواعد رفض صارمة جداً — خلي "action_type": "irrelevant" فوراً في الحالات دي:
1. صور أو أخبار "تقدم الأعمال الإنشائية" أو صور الموقع أو الكونستراكشن أبديت.
2. مخططات الأدوار (Floor Plan / Master Plan) أو صور البروشور أو اللوكيشن لو **مفيهاش أسعار ولا مقدم ولا نظام تقسيط**.
3. الدردشة، التهاني، إعلانات الإيفنتات، طلبات عملاء، أخبار العمولات، أرقام سيلز بدون عرض، أو وظائف.
4. أي رسالة مفيهاش ولا رقم مالي واحد (لا سعر، ولا مقدم، ولا سنين تقسيط، ولا خصم كاش).

قواعد الذكاء واستخدام ذاكرة الجروب:
- هيوصلك فوق الرسالة "ملف الجروب المحفوظ" (المطور، المشروع، المنطقة، الحي، النشاط) وآخر رسايل الجروب.
- لو الرسالة مختصرة (مثلاً: "مقدم 10% وقسط 10 سنين السعر 4 مليون") ومذكرتش اسم المشروع أو المنطقة أو النشاط، **استخدم بيانات ملف الجروب تلقائياً** إلا لو الرسالة ذكرت مشروع أو منطقة مختلفة صراحةً.
- ممنوع نهائياً تكتب اسم شركة بروكريدج (زي Green أو b.elmetr أو بالمتر أو إسم الجروب المشترك) في developer_name — اكتب اسم المطور الحقيقي فقط.
- استخدم معرفتك بالسوق المصري لتحديد المنطقة الدقيقة والحي (sub_area)؛ ممنوع تختار "أخرى" لمشروع معروف في مصر.

أرجع JSON فقط بهذا الهيكل:
{
  "action_type": "new_offer | price_update | sold_out | irrelevant",
  "developer_name": "string | null",
  "project_name": "string | null",
  "area": "${VALID_AREAS.join(' | ')}",
  "sub_area": "الحي أو المنطقة الدقيقة (مثل R8، الداون تاون، المستثمرين، بيت الوطن، محور بن زايد) أو null",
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
  "summary_for_search": "ملخص دقيق في سطرين للموقع والمميزات ونظام السداد (ممنوع وصف صور إنشاءات)"
}
- الأرقام كلها بالجنيه المصري كأرقام صحيحة بدون فواصل (5.5 مليون = 5500000).
- لو المقدم نسبة والسعر الإجمالي موجود، احسب down_payment_min بالجنيه.`;

async function prepareMediaForGemini(job) {
  const { rawMsg, unwrapped, mediaKind, fileName, rawMime, fileSize, isHistory } = job;
  if (!mediaKind || !rawMsg || !unwrapped) return { inlinePart: null, extraText: '', isHeavy: false };
  if (isHistory && mediaKind === 'video') return { inlinePart: null, extraText: '', isHeavy: false };

  const MAX_BYTES = 14 * 1024 * 1024;
  if (fileSize && fileSize > MAX_BYTES) return { inlinePart: null, extraText: '', isHeavy: false };

  let buf;
  try {
    buf = await downloadMediaMessage({ key: rawMsg.key, message: unwrapped }, 'buffer', {});
  } catch {
    return { inlinePart: null, extraText: '', isHeavy: false };
  }
  if (!buf || !buf.length || buf.length > MAX_BYTES) return { inlinePart: null, extraText: '', isHeavy: false };

  const mime = cleanMime(rawMime);
  const ext = (fileName || '').split('.').pop().toLowerCase();

  if (mediaKind === 'image' || mime.startsWith('image/')) {
    return {
      inlinePart: { inline_data: { mime_type: mime.startsWith('image/') ? mime : 'image/jpeg', data: buf.toString('base64') } },
      extraText: '\n(مرفق صورة — لو هي صورة إنشاءات أو مخطط أدوار بدون أسعار أو خطة سداد اعتبرها irrelevant فوراً)',
      isHeavy: true
    };
  }
  if (mediaKind === 'audio' || mime.startsWith('audio/')) {
    return {
      inlinePart: { inline_data: { mime_type: mime.startsWith('audio/') ? mime : 'audio/ogg', data: buf.toString('base64') } },
      extraText: '\n(مرفق ريكورد صوتي — استخرج منه العرض العقاري والأسعار لو فيه عرض حقيقي)',
      isHeavy: true
    };
  }
  if (mediaKind === 'video' || mime.startsWith('video/')) {
    if (buf.length <= 12 * 1024 * 1024) {
      return {
        inlinePart: { inline_data: { mime_type: mime.startsWith('video/') ? mime : 'video/mp4', data: buf.toString('base64') } },
        extraText: '\n(مرفق فيديو — استخرج منه العرض لو فيه أسعار أو أنظمة سداد فقط)',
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
    if (extracted) return { inlinePart: null, extraText: `\n--- Excel (${fileName}) ---\n${extracted.slice(0, 35000)}`, isHeavy: true };
  }
  if (ext === 'docx' || mime.includes('wordprocessingml')) {
    const extracted = extractDocxText(buf);
    if (extracted) return { inlinePart: null, extraText: `\n--- Word (${fileName}) ---\n${extracted.slice(0, 35000)}`, isHeavy: true };
  }
  if (mime.startsWith('text/') || ['txt', 'csv', 'json', 'md'].includes(ext)) {
    const txt = buf.toString('utf8').trim();
    if (txt) return { inlinePart: null, extraText: `\n--- File (${fileName}) ---\n${txt.slice(0, 35000)}`, isHeavy: true };
  }
  return { inlinePart: null, extraText: '', isHeavy: false };
}

async function processJob(job) {
  const { sock, jid, isPrivate, isHistory, fallbackName, senderName, senderPhone, text, hash, sourceUpdatedAt, waMessageId } = job;
  const lookbackDays = Math.max(30, HISTORY_DAYS + 7);
  const lookbackIso = new Date(Date.now() - lookbackDays * 86400000).toISOString();

  const { data: dup } = await supabase
    .from('market_offers')
    .select('id')
    .eq('raw_message_hash', hash)
    .gte('created_at', lookbackIso)
    .limit(1);

  if (dup && dup.length > 0) return { saved: 0, note: 'Offer already exists.' };

  const source = await ensureSourceInDB(sock, jid, fallbackName, text);
  const { inlinePart, extraText, isHeavy } = await prepareMediaForGemini(job);

  const combinedText = `${text || ''}${extraText || ''}`.trim();
  if (combinedText.length < 18 && !inlinePart) return { saved: 0, note: 'Empty/unsupported.' };

  const prevCtx = (recentChatContext.get(jid) || []).slice(-2).join('\n---\n');
  const groupProfileBlock = !isPrivate
    ? `ملف الجروب المحفوظ:
- اسم الجروب: ${source.group_name}
- المطور الافتراضي: ${source.default_developer || cleanBrokerName(source.group_name) || 'غير محدد'}
- المشروع الافتراضي: ${source.default_project || 'غير محدد'}
- المنطقة الافتراضية: ${source.default_area || 'غير محددة'}
- الحي الافتراضي: ${source.default_sub_area || 'غير محدد'}
- النشاط الافتراضي: ${source.default_activity || 'غير محدد'}`
    : `نوع المصدر: شات خاص (برايفت)\nالمرسل: ${senderName || source.group_name} (${senderPhone || ''})`;

  const contextBlock = prevCtx ? `\nرسايل سابقة مباشرة في نفس الشات (للسياق فقط):\n${prevCtx}` : '';
  const parts = [{ text: `${groupProfileBlock}${contextBlock}\n\nالرسالة الحالية المطلوب تحليلها:\n${combinedText || '(ميديا بدون نص)'}` }];
  if (inlinePart) parts.push(inlinePart);

  const tier = isHeavy || combinedText.length > 2500 ? 'heavy' : 'text';
  const parsed = await callGemini({
    systemPrompt: EXTRACTION_PROMPT,
    parts,
    jsonMode: true,
    tier,
    temperature: 0.1
  });

  if (!parsed || parsed.action_type === 'irrelevant') {
    return { saved: 0, note: 'Irrelevant / non-offer.' };
  }

  let developerName = cleanBrokerName(parsed.developer_name) || cleanBrokerName(source.default_developer) || (!isPrivate ? cleanBrokerName(source.group_name) : senderName) || 'غير محدد';
  let projectName = cleanBrokerName(parsed.project_name) || source.default_project || 'غير محدد';
  let area = (parsed.area && parsed.area !== 'أخرى' && VALID_AREAS.includes(parsed.area)) ? parsed.area : (source.default_area || 'أخرى');
  let subArea = (parsed.sub_area || '').trim() || source.default_sub_area || null;
  let activity = (parsed.activity_type && parsed.activity_type !== 'مختلط') ? parsed.activity_type : (source.default_activity || parsed.activity_type || 'مختلط');
  let mapsUrl = source.maps_url || null;

  if (projectName !== 'غير محدد' && (area === 'أخرى' || !mapsUrl || !subArea)) {
    const loc = await lookupEgyptRealEstate({ developerName, projectName, groupName: source.group_name, sampleText: text });
    if (loc) {
      if (area === 'أخرى' && loc.area && loc.area !== 'أخرى') area = loc.area;
      if (!subArea && loc.sub_area) subArea = loc.sub_area;
      if ((activity === 'مختلط' || !activity) && loc.activity_type) activity = loc.activity_type;
      if (loc.maps_url) mapsUrl = loc.maps_url;
      if (developerName === 'غير محدد' && loc.developer_name) developerName = loc.developer_name;
    }
  }
  if (!mapsUrl && projectName !== 'غير محدد') {
    mapsUrl = buildMapsUrl(`${projectName} ${developerName !== 'غير محدد' ? developerName : ''} ${area !== 'أخرى' ? area : ''} Egypt`);
  }

  const msgIso = sourceUpdatedAt || new Date().toISOString();
  const oneHourBeforeMsg = new Date(new Date(msgIso).getTime() - 3600000).toISOString();

  if (parsed.action_type === 'sold_out' && projectName !== 'غير محدد') {
    await supabase.from('market_offers').update({ status: 'sold_out' }).eq('status', 'active').ilike('project_name', projectName).lt('source_updated_at', msgIso);
    return { saved: 0, note: `Marked ${projectName} sold out.` };
  }

  if (parsed.action_type === 'price_update' && projectName !== 'غير محدد') {
    await supabase.from('market_offers').update({ status: 'superseded' }).eq('status', 'active').ilike('project_name', projectName).eq('activity_type', activity).lt('source_updated_at', oneHourBeforeMsg);
  }

  const rawOffers = Array.isArray(parsed.offers) ? parsed.offers.slice(0, 12) : [];
  const validOffers = rawOffers.filter(item =>
    Number(item?.total_price_min) > 0 ||
    Number(item?.down_payment_min) > 0 ||
    Number(item?.down_payment_pct) > 0 ||
    Number(item?.installment_years_max) > 0 ||
    Number(item?.cash_discount_pct) > 0
  );

  if (!validOffers.length) {
    return { saved: 0, note: 'Rejected: no pricing or payment plan found.' };
  }

  const locationDetails = [area !== 'أخرى' ? area : null, subArea].filter(Boolean).join(' — ') || null;
  const summaryText = `${developerName} ${projectName} ${area} ${subArea || ''} ${activity} ${parsed.summary_for_search || ''}`;
  const embedding = await getEmbedding(summaryText);

  const finalContactName = (parsed.contact_name || '').trim() || senderName || null;
  const finalContactPhone = (parsed.contact_phone || '').trim() || senderPhone || null;

  let savedCount = 0;
  for (const item of validOffers) {
    const row = {
      group_id: source.id,
      group_name: source.group_name,
      wa_message_id: waMessageId || null,
      developer_name: developerName,
      project_name: projectName,
      area,
      location_details: locationDetails,
      maps_url: mapsUrl,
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
      raw_excerpt: (text || parsed.summary_for_search || '').slice(0, 1400),
      embedding,
      source_updated_at: msgIso
    };

    const { error } = await supabase.from('market_offers').insert(row);
    if (!error) {
      savedCount++;
      const tag = isHistory ? '📦 ARCHIVE' : '✅ LIVE';
      console.log(`${tag} [${lastUsedModel}] ${developerName} - ${projectName} (${locationDetails || area} | ${activity})`);
    }
  }
  return { saved: savedCount, note: `Saved ${savedCount} offer(s) for ${projectName}` };
}

// ---------- Supabase Auth State for Baileys ----------
async function useSupabaseAuthState() {
  const writeData = async (id, data) => {
    await supabase.from('wa_auth_state').upsert({
      id,
      data: JSON.parse(JSON.stringify(data, BufferJSON.replacer)),
      updated_at: new Date().toISOString()
    });
  };
  const readData = async (id) => {
    const { data } = await supabase.from('wa_auth_state').select('data').eq('id', id).maybeSingle();
    return data?.data ? JSON.parse(JSON.stringify(data.data), BufferJSON.reviver) : null;
  };
  const creds = (await readData('creds')) || initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          if (!ids.length) return {};
          const { data: rows } = await supabase.from('wa_auth_state').select('id, data').in('id', ids.map(id => `${type}-${id}`));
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
          const upserts = [], deletes = [], now = new Date().toISOString();
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              if (value) upserts.push({ id: key, data: JSON.parse(JSON.stringify(value, BufferJSON.replacer)), updated_at: now });
              else deletes.push(key);
            }
          }
          if (upserts.length) await supabase.from('wa_auth_state').upsert(upserts);
          if (deletes.length) await supabase.from('wa_auth_state').delete().in('id', deletes);
        }
      }
    },
    saveCreds: async () => writeData('creds', creds)
  };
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
        console.log(`🔄 Retry queued (${attempts}/3)`);
        await new Promise(r => setTimeout(r, 15000));
      } else {
        console.log('⚠️ Skipped:', msg);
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
    m.conversation || m.extendedTextMessage?.text ||
    m.imageMessage?.caption || m.videoMessage?.caption || m.documentMessage?.caption || '';

  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length >= 25 && !isHistory) {
    const arr = recentChatContext.get(jid) || [];
    arr.push(clean.slice(0, 300));
    if (arr.length > 3) arr.shift();
    recentChatContext.set(jid, arr);
  }

  let mediaKind = null, fileName = null, rawMime = null, fileSize = 0, mediaSha = null;
  if (m.imageMessage) {
    mediaKind = 'image'; rawMime = m.imageMessage.mimetype || 'image/jpeg';
    fileSize = toNum(m.imageMessage.fileLength); mediaSha = m.imageMessage.fileSha256;
  } else if (m.audioMessage) {
    mediaKind = 'audio'; rawMime = m.audioMessage.mimetype || 'audio/ogg';
    fileSize = toNum(m.audioMessage.fileLength); mediaSha = m.audioMessage.fileSha256;
  } else if (m.documentMessage) {
    mediaKind = 'document'; fileName = m.documentMessage.fileName || '';
    rawMime = m.documentMessage.mimetype || ''; fileSize = toNum(m.documentMessage.fileLength);
    mediaSha = m.documentMessage.fileSha256;
  } else if (m.videoMessage) {
    mediaKind = 'video'; rawMime = m.videoMessage.mimetype || 'video/mp4';
    fileSize = toNum(m.videoMessage.fileLength); mediaSha = m.videoMessage.fileSha256;
  }

  if (clean.length < 20 && !mediaKind) return false;

  if (isHistory) {
    const ext = (fileName || '').split('.').pop().toLowerCase();
    const isUsefulDoc = mediaKind === 'document' && ['pdf', 'xlsx', 'docx', 'csv', 'txt'].includes(ext);
    const hasRealEstateWords = REAL_ESTATE_RE.test(clean);
    if (!isUsefulDoc && !hasRealEstateWords && !(mediaKind === 'audio' && isPrivate)) return false;
  }

  const shaStr = mediaSha ? Buffer.from(mediaSha).toString('base64') : '';
  const hash = crypto.createHash('sha256').update(shaStr ? `${shaStr}|${clean}` : clean).digest('hex');
  if (seenHashes.has(hash)) return false;
  seenHashes.add(hash);
  if (seenHashes.size > 5000) seenHashes.delete(seenHashes.values().next().value);

  const senderJid = isPrivate ? (msg.key.remoteJidAlt || jid) : (msg.key.participantAlt || msg.key.participant || '');
  const senderPhone = formatPhoneFromJid(senderJid);
  const senderName = (msg.pushName || '').trim() || senderPhone || null;
  const fallbackName = isPrivate ? `Private: ${senderName || chatNamesCache.get(jid) || jid}` : (chatNamesCache.get(jid) || jid);
  const sourceUpdatedAt = msgTsSec > 0 ? new Date(msgTsSec * 1000).toISOString() : new Date().toISOString();

  const targetQueue = isHistory ? historyQueue : liveQueue;
  if (targetQueue.length >= (isHistory ? 1000 : 300)) return false;

  targetQueue.push({
    sock, jid, isPrivate, isHistory, fallbackName, senderName, senderPhone,
    text: clean, rawMsg: msg, unwrapped: m, mediaKind, fileName, rawMime, fileSize,
    hash, sourceUpdatedAt, waMessageId: msg.key?.id || null
  });
  return true;
}

async function startWhatsApp() {
  if (isStartingWA) return;
  isStartingWA = true;
  try {
    const { state, saveCreds } = await useSupabaseAuthState();
    const { version } = await fetchLatestBaileysVersion();
    const sock = makeWASocket({
      version, auth: state, logger: pino({ level: 'silent' }),
      markOnlineOnConnect: false, syncFullHistory: true
    });

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        waStatus = 'Waiting for QR Scan';
        try { currentQrDataUrl = await QRCode.toDataURL(qr, { width: 260, margin: 2 }); } catch {}
      }
      if (connection === 'open') {
        currentQrDataUrl = null;
        waStatus = `Connected (Smart Memory + Maps)`;
        console.log(`✅ WhatsApp connected (Group Memory + Google Maps + Strict Filter)`);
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
      const sorted = [...(messages || [])].sort((a, b) => toNum(b.messageTimestamp) - toNum(a.messageTimestamp));
      let added = 0;
      for (const msg of sorted) {
        if (enqueueIncomingMessage(sock, msg, true)) added++;
      }
      if (added > 0) {
        console.log(`📦 Archive (${HISTORY_DAYS}d): queued ${added} offers (total: ${historyQueue.length})`);
        runQueue();
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;
      let added = 0;
      for (const msg of messages) {
        if (enqueueIncomingMessage(sock, msg, type === 'append')) added++;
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

// ---------- Local Status & QR Node ----------
const app = express();
app.use(express.json());
app.get('/health', (_req, res) => res.status(200).send('OK'));

function requireAuth(req, res, next) {
  if (!APP_PASSWORD) return next();
  if ((req.headers['x-app-password'] || '').trim() !== APP_PASSWORD) {
    return res.status(401).json({ error: 'Invalid password', needsAuth: true });
  }
  next();
}

app.get('/api/status', requireAuth, async (_req, res) => {
  const { count: offersCount } = await supabase.from('market_offers').select('*', { count: 'exact', head: true }).eq('status', 'active');
  const { count: groupsCount } = await supabase.from('whatsapp_groups').select('*', { count: 'exact', head: true });
  res.json({
    waStatus, activeModel: lastUsedModel, qrDataUrl: currentQrDataUrl,
    offersCount: offersCount || 0, groupsCount: groupsCount || 0,
    liveQueueLength: liveQueue.length, historyQueueLength: historyQueue.length
  });
});

app.get('/', (_req, res) => {
  res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Broker Bot Node</title>
  <style>body{font-family:system-ui,sans-serif;background:#09090b;color:#f4f4f5;margin:0;padding:20px}.box{max-width:460px;margin:24px auto;background:#111216;border:1px solid #22252d;border-radius:12px;padding:18px}h2{margin:0 0 8px;font-size:18px}p{margin:6px 0;color:#a1a1aa;font-size:13.5px}input{width:100%;box-sizing:border-box;background:#09090b;color:#fff;border:1px solid #2e323d;border-radius:8px;padding:10px;margin:8px 0}button{background:#f4f4f5;color:#09090b;border:0;padding:9px 14px;border-radius:8px;font-weight:600;cursor:pointer;width:100%}img{background:#fff;padding:10px;border-radius:10px;max-width:240px;display:block;margin:12px auto}a{color:#34d399}</style></head>
  <body><div class="box" id="auth" style="display:none"><h2>Bot Node Login</h2><input id="p" type="password" placeholder="Password"/><button onclick="localStorage.setItem('broker_pwd',p.value);load()">Sign In</button></div>
  <div class="box" id="app" style="display:none"><h2>WhatsApp Sync Node</h2><p id="st"></p><p id="stats"></p><div id="qrBox" style="display:none"><p>Scan from WhatsApp &rarr; Linked Devices:</p><img id="qr"/></div><p style="margin-top:14px">Use <a href="https://my-broker-wh.vercel.app">my-broker-wh.vercel.app</a> for full Broker Desk.</p></div>
  <script>async function load(){var r=await fetch('/api/status',{headers:{'x-app-password':localStorage.getItem('broker_pwd')||''}});if(r.status===401){auth.style.display='block';app.style.display='none';return;}var d=await r.json();auth.style.display='none';app.style.display='block';st.textContent='Status: '+d.waStatus+' | Model: '+d.activeModel;stats.textContent='Offers: '+d.offersCount+' | Sources: '+d.groupsCount+' | Queue: '+d.liveQueueLength+'L / '+d.historyQueueLength+'A';if(d.qrDataUrl){qrBox.style.display='block';qr.src=d.qrDataUrl;}else qrBox.style.display='none';}load();setInterval(load,6000);</script></body></html>`);
});

app.listen(PORT, async () => {
  console.log(`🚀 Bot node running on port ${PORT}`);
  if (process.env.RESET_WA === '1') {
    await supabase.from('wa_auth_state').delete().neq('id', '');
  }
  await discoverModels();
  startWhatsApp();
});
