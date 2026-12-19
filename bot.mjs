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
const GEMINI_KEY = (process.env.GEMINI_API_KEY || '').trim();
const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim();
const SUPABASE_KEY = (process.env.SUPABASE_SECRET_KEY || '').trim();
const APP_PASSWORD = (process.env.APP_PASSWORD || '').trim();

// قائمة الموديلات حسب نوع المهمة (وتقدر تزود أي موديل مخصص من .env في GEMINI_MODELS)
const CUSTOM_MODELS = (process.env.GEMINI_MODELS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

const MODEL_POOLS = {
  text: [...new Set([...CUSTOM_MODELS, 'gemini-helium', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'])],
  heavy: [...new Set([...CUSTOM_MODELS, 'gemini-2.5-flash', 'gemini-helium', 'gemini-2.5-pro', 'gemini-2.0-flash'])]
};

const modelCooldownUntil = new Map();
let lastUsedModel = MODEL_POOLS.text[0];

if (!GEMINI_KEY || !SUPABASE_URL || !SUPABASE_KEY) {
  console.error('❌ متغيرات البيئة ناقصة: GEMINI_API_KEY / SUPABASE_URL / SUPABASE_SECRET_KEY');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const groupCache = new Map();
const queue = [];
let isProcessingQueue = false;
let isStartingWA = false;
let waStatus = 'جاري تجهيز الاتصال...';
let currentQrDataUrl = null;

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

// قارئ ZIP/XML مدمج لاستخراج النص من ملفات Word (.docx) و Excel (.xlsx) بدون مكتبات خارجية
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

// ---------- Supabase Auth State for Baileys (24/7 Cloud Persistence) ----------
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

// ---------- Gemini Smart Router (Auto-Switch on Load & Task Need) ----------
function getOrderedModels(tier = 'text') {
  const pool = MODEL_POOLS[tier] || MODEL_POOLS.text;
  const now = Date.now();
  const ready = pool.filter(m => (modelCooldownUntil.get(m) || 0) <= now);
  const cooling = pool
    .filter(m => (modelCooldownUntil.get(m) || 0) > now)
    .sort((a, b) => (modelCooldownUntil.get(a) || 0) - (modelCooldownUntil.get(b) || 0));
  return [...ready, ...cooling];
}

async function callGeminiWithFallback({ systemPrompt, parts, jsonMode = false, tier = 'text', temperature = 0.1 }) {
  const models = getOrderedModels(tier);
  let lastErr = null;

  for (let pass = 0; pass < 2; pass++) {
    for (const model of models) {
      if (pass === 0 && (modelCooldownUntil.get(model) || 0) > Date.now()) continue;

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
        lastErr = new Error(`Gemini (${model}) HTTP ${res.status}: ${errText.slice(0, 160)}`);

        if (res.status === 429 || res.status === 503 || res.status === 500) {
          modelCooldownUntil.set(model, Date.now() + 120000); // تهدئة دقيقتين والتبديل لموديل تاني
          console.log(`⚡ ضغط على ${model} (${res.status}) — جاري التبديل تلقائياً...`);
          continue;
        }
        if (res.status === 404) {
          modelCooldownUntil.set(model, Date.now() + 6 * 3600000); // غير متاح على المفتاح
          continue;
        }
        throw lastErr; // خطأ 400 (صيغة ملف غير مدعومة أو حجم كبير)
      } catch (err) {
        lastErr = err;
        if (/HTTP 400/.test(err.message)) throw err;
        modelCooldownUntil.set(model, Date.now() + 60000);
      }
    }
    if (pass === 0) {
      await new Promise(r => setTimeout(r, 6000));
    }
  }
  throw lastErr || new Error('كل موديلات Gemini عليها ضغط مؤقتاً');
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

async function ensureSourceInDB(sock, jid, fallbackName) {
  if (groupCache.has(jid)) return groupCache.get(jid);
  let sourceName = fallbackName || jid;
  if (sock && jid.endsWith('@g.us')) {
    try {
      const meta = await sock.groupMetadata(jid);
      if (meta?.subject) sourceName = meta.subject;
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

// تجهيز الميديا والملفات أياً كان نوعها قبل إرسالها لـ Gemini
async function prepareMediaForGemini(job) {
  const { rawMsg, unwrapped, mediaKind, fileName, rawMime, fileSize } = job;
  if (!mediaKind || !rawMsg || !unwrapped) return { inlinePart: null, extraText: '', isHeavy: false };

  const MAX_BYTES = 14 * 1024 * 1024; // 14 MB (آمن لحدود Gemini ورامات الموبايل)
  if (fileSize && fileSize > MAX_BYTES) {
    return { inlinePart: null, extraText: `\n(مرفق كبير الحجم ${Math.round(fileSize / 1048576)}MB تم تخطي تحميله: ${fileName || mediaKind})`, isHeavy: false };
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

  // 1) صور
  if (mediaKind === 'image' || mime.startsWith('image/')) {
    return {
      inlinePart: { inline_data: { mime_type: mime.startsWith('image/') ? mime : 'image/jpeg', data: buf.toString('base64') } },
      extraText: '',
      isHeavy: true
    };
  }

  // 2) ريكوردات وصوتيات
  if (mediaKind === 'audio' || mime.startsWith('audio/')) {
    const safeAudioMime = mime.startsWith('audio/') ? mime : 'audio/ogg';
    return {
      inlinePart: { inline_data: { mime_type: safeAudioMime, data: buf.toString('base64') } },
      extraText: '\n(مرفق ريكورد/رسالة صوتية — استمع لها بدقة واستخرج أي عرض عقاري أو أسعار)',
      isHeavy: true
    };
  }

  // 3) فيديوهات قصيرة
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

  // 4) ملفات PDF
  if (mime === 'application/pdf' || ext === 'pdf') {
    return {
      inlinePart: { inline_data: { mime_type: 'application/pdf', data: buf.toString('base64') } },
      extraText: `\n(مرفق ملف PDF: ${fileName || 'brochure.pdf'})`,
      isHeavy: true
    };
  }

  // 5) ملفات Excel (.xlsx)
  if (ext === 'xlsx' || mime.includes('spreadsheetml')) {
    const extracted = extractXlsxText(buf);
    if (extracted) {
      return {
        inlinePart: null,
        extraText: `\n--- محتوى شيت Excel (${fileName || 'sheet.xlsx'}) ---\n${extracted.slice(0, 35000)}`,
        isHeavy: true
      };
    }
  }

  // 6) ملفات Word (.docx)
  if (ext === 'docx' || mime.includes('wordprocessingml')) {
    const extracted = extractDocxText(buf);
    if (extracted) {
      return {
        inlinePart: null,
        extraText: `\n--- محتوى ملف Word (${fileName || 'doc.docx'}) ---\n${extracted.slice(0, 35000)}`,
        isHeavy: true
      };
    }
  }

  // 7) ملفات نصية / CSV / JSON / HTML / MD
  if (mime.startsWith('text/') || ['txt', 'csv', 'json', 'md', 'html', 'xml'].includes(ext)) {
    const txt = buf.toString('utf8').trim();
    if (txt) {
      return {
        inlinePart: null,
        extraText: `\n--- محتوى ملف (${fileName || 'file.txt'}) ---\n${txt.slice(0, 35000)}`,
        isHeavy: true
      };
    }
  }

  return { inlinePart: null, extraText: '', isHeavy: false };
}

async function processJob(job) {
  const { sock, jid, isPrivate, fallbackName, senderName, senderPhone, text, hash } = job;
  const sevenDaysAgo = new Date(Date.now() - 7 * 86400000).toISOString();
  const { data: dup } = await supabase
    .from('market_offers')
    .select('id')
    .eq('raw_message_hash', hash)
    .gte('created_at', sevenDaysAgo)
    .limit(1);

  if (dup && dup.length > 0) return { saved: 0, note: 'العرض ده محفوظ بالفعل قبل كده.' };

  const source = await ensureSourceInDB(sock, jid, fallbackName);
  const { inlinePart, extraText, isHeavy } = await prepareMediaForGemini(job);

  const combinedText = `${text || ''}${extraText || ''}`.trim();
  if (combinedText.length < 18 && !inlinePart) {
    return { saved: 0, note: 'محتوى غير مدعوم أو قصير جداً.' };
  }

  const headerInfo = isPrivate
    ? `نوع المصدر: شات خاص (برايفت)\nاسم المرسل: ${senderName || source.group_name}\nرقم المرسل: ${senderPhone || 'غير معروف'}`
    : `نوع المصدر: جروب واتساب\nاسم الجروب: ${source.group_name}${senderName ? `\nالمرسل: ${senderName}` : ''}`;

  const parts = [{ text: `${headerInfo}\nنص الرسالة:\n${combinedText || '(ميديا بدون نص)'}` }];
  if (inlinePart) parts.push(inlinePart);

  const tier = isHeavy || combinedText.length > 2500 ? 'heavy' : 'text';
  const parsed = await callGeminiJSON(EXTRACTION_PROMPT, parts, tier);

  if (!parsed || parsed.action_type === 'irrelevant') {
    return { saved: 0, note: 'الرسالة مش عرض عقاري (اتصنفت كدردشة).' };
  }

  const projectName = (parsed.project_name || '').trim() || 'غير محدد';
  const developerName = (parsed.developer_name || '').trim() || (!isPrivate ? source.group_name : senderName) || 'غير محدد';
  const area = (parsed.area || '').trim() || 'أخرى';
  const activity = (parsed.activity_type || '').trim() || 'مختلط';

  if (parsed.action_type === 'sold_out' && projectName !== 'غير محدد') {
    await supabase
      .from('market_offers')
      .update({ status: 'sold_out' })
      .eq('status', 'active')
      .ilike('project_name', projectName);
    return { saved: 0, note: `تم تحديث حالة ${projectName} إلى نفاد الوحدات.` };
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
      source_updated_at: new Date().toISOString()
    };

    const { error } = await supabase.from('market_offers').insert(row);
    if (!error) {
      savedCount++;
      console.log(`✅ [${lastUsedModel}] عرض اتحفظ: ${developerName} - ${projectName} (${area} | ${activity})`);
    }
  }
  return { saved: savedCount, note: `تم حفظ ${savedCount} عرض لمشروع ${projectName} (${area} | ${activity})` };
}

async function runQueue() {
  if (isProcessingQueue) return;
  isProcessingQueue = true;
  while (queue.length > 0) {
    const job = queue.shift();
    try {
      await processJob(job);
    } catch (err) {
      console.log('⚠️ تخطي رسالة:', err.message);
    }
    await new Promise(r => setTimeout(r, 3500));
  }
  isProcessingQueue = false;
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
  return msgs.slice(-40);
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
      syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        waStatus = 'في انتظار مسح الـ QR Code';
        try {
          currentQrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
        } catch {}
      }
      if (connection === 'open') {
        currentQrDataUrl = null;
        waStatus = 'متصل وشغال (جروبات + خاص + ميديا)';
        console.log('✅ الواتساب متصل وشغال (جروبات + خاص + صور + ريكوردات + ملفات)');
      }
      if (connection === 'close') {
        currentQrDataUrl = null;
        const code = lastDisconnect?.error?.output?.statusCode;
        isStartingWA = false;
        if (code === DisconnectReason.loggedOut) {
          waStatus = 'تم تسجيل الخروج — جاري تجهيز QR جديد...';
          await supabase.from('wa_auth_state').delete().neq('id', '');
          setTimeout(startWhatsApp, 3000);
        } else {
          waStatus = 'جاري إعادة الاتصال...';
          setTimeout(startWhatsApp, 5000);
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const msg of messages) {
        if (!msg.message || msg.key.fromMe) continue;

        const jid = msg.key.remoteJid || '';
        // تجاهل الحالات والقنوات فقط، وقراءة الجروبات والبرايفت بالكامل
        if (!jid || jid === 'status@broadcast' || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) continue;

        const isGroup = jid.endsWith('@g.us');
        const isPrivate = !isGroup;

        const m = unwrapMessage(msg.message);
        if (!m) continue;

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
        if (clean.length < 20 && !mediaKind) continue;

        const shaStr = mediaSha ? Buffer.from(mediaSha).toString('base64') : '';
        const hashSource = shaStr ? `${shaStr}|${clean}` : clean;
        const hash = crypto.createHash('sha256').update(hashSource).digest('hex');

        const senderJid = isPrivate
          ? (msg.key.remoteJidAlt || jid)
          : (msg.key.participantAlt || msg.key.participant || '');
        const senderPhone = formatPhoneFromJid(senderJid);
        const senderName = (msg.pushName || '').trim() || senderPhone || null;
        const fallbackName = isPrivate ? `خاص: ${senderName || jid}` : jid;

        if (queue.length < 250) {
          queue.push({
            sock,
            jid,
            isPrivate,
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
            hash
          });
          runQueue();
        }
      }
    });
  } catch (err) {
    isStartingWA = false;
    waStatus = 'خطأ مؤقت في الاتصال — جاري إعادة المحاولة...';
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
    return res.status(401).json({ error: 'كلمة المرور غير صحيحة', needsAuth: true });
  }
  next();
}

app.get('/api/status', requireAuth, async (_req, res) => {
  const { count: offersCount } = await supabase.from('market_offers').select('*', { count: 'exact', head: true }).eq('status', 'active');
  const { count: groupsCount } = await supabase.from('whatsapp_groups').select('*', { count: 'exact', head: true });
  const { data: recent } = await supabase
    .from('market_offers')
    .select('developer_name, project_name, area, activity_type, down_payment_min, installment_years_max, source_updated_at')
    .eq('status', 'active')
    .order('source_updated_at', { ascending: false })
    .limit(10);
  res.json({
    waStatus,
    activeModel: lastUsedModel,
    qrDataUrl: currentQrDataUrl,
    offersCount: offersCount || 0,
    groupsCount: groupsCount || 0,
    queueLength: queue.length,
    recent: recent || []
  });
});

app.post('/api/import', requireAuth, async (req, res) => {
  try {
    const groupName = (req.body?.groupName || 'إدخال يدوي / Export').trim();
    const rawText = (req.body?.rawText || '').trim();
    if (rawText.length < 20) return res.status(400).json({ error: 'النص قصير جداً — الزق عرض كامل أو ارفع ملف Export.' });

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
      queue.push({ sock: null, jid, isPrivate: false, fallbackName: groupName, text: clean, hash });
    }
    runQueue();
    res.json({ message: `تمت إضافة ${msgs.length} رسالة لطابور المذاكرة — هتظهر تلقائياً خلال دقايق.` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/match', requireAuth, async (req, res) => {
  try {
    const query = (req.body?.query || '').trim();
    if (!query) return res.status(400).json({ error: 'اكتب ريكويست العميل الأول' });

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

    let advice = 'مفيش عروض مطابقة متسجلة في الداتابيز للريكويست ده لحد دلوقتي — جرب وسّع البادجت أو غذّي المخزن بعروض أكتر.';
    if (matches && matches.length > 0) {
      const advisorPrompt = 'أنت مساعد مبيعات عقاري مصري شاطر. بناءً على العروض دي فقط (ممنوع تأليف أي رقم)، رشّح أفضل الاختيارات لريكويست العميل بالعامية المهنية في نقاط واضحة مع ذكر المقدم، القسط، تاريخ آخر تحديث، ورقم مسؤول المطور.';
      const text = await callGeminiText(advisorPrompt, `ريكويست العميل: ${query}\n\nالعروض المتاحة:\n${JSON.stringify(matches, null, 2)}`, 'heavy');
      if (text) advice = text;
    }

    res.json({ filters, matches: matches || [], advice });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/', (_req, res) => {
  res.send(`<!doctype html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
  <title>مساعد البروكر الذكي</title>
  <style>
    *{box-sizing:border-box}
    body{font-family:system-ui,-apple-system,sans-serif;background:#0b1120;color:#e2e8f0;margin:0;padding:16px}
    .wrap{max-width:760px;margin:0 auto}
    .card{background:#151f32;border:1px solid #26334d;border-radius:12px;padding:16px;margin-bottom:14px}
    h2{margin:0 0 10px;font-size:19px}
    h3{margin:0 0 10px;font-size:16px;color:#f8fafc}
    .stats{display:flex;gap:8px;flex-wrap:wrap;font-size:13px;color:#94a3b8}
    .badge{background:#0b1120;padding:5px 10px;border-radius:8px;border:1px solid #26334d}
    textarea,input[type=text],input[type=password]{width:100%;background:#0b1120;color:#fff;border:1px solid #334155;border-radius:10px;padding:11px 12px;font-size:15px;font-family:inherit}
    textarea{min-height:84px;resize:vertical}
    button{background:#10b981;color:#052e16;border:0;padding:9px 18px;border-radius:8px;font-weight:700;cursor:pointer;font-size:14px;margin-top:10px}
    button.sec{background:#38bdf8;color:#082f49}
    button:disabled{opacity:.5;cursor:wait}
    .advice{white-space:pre-wrap;line-height:1.75;font-size:15px}
    .offer{border-top:1px solid #26334d;padding:10px 0;font-size:14px;line-height:1.6}
    .offer:first-child{border-top:0;padding-top:0}
    .muted{color:#94a3b8;font-size:13px}
    .row{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:8px}
    .qr-wrap{text-align:center;padding:8px 0}
    .qr-wrap img{border-radius:10px;background:#fff;padding:8px;max-width:240px;width:100%}
    a.phone{color:#38bdf8;text-decoration:none;font-weight:600}
    details summary{cursor:pointer;font-weight:600;color:#cbd5e1;font-size:15px}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card" id="authBox" style="display:none">
      <h3>دخول مساعد البروكر</h3>
      <p class="muted" style="margin-top:0">اكتب الباسورد الخاص بيك عشان تفتح السيستم:</p>
      <input type="password" id="pwdInput" placeholder="كلمة المرور" onkeydown="if(event.key==='Enter')savePwd()" />
      <button onclick="savePwd()">دخول</button>
      <div id="authErr" class="muted" style="color:#f87171;margin-top:8px"></div>
    </div>

    <div id="mainApp" style="display:none">
      <div class="card">
        <h2>مساعد البروكر الذكي</h2>
        <div class="stats">
          <div class="badge" id="st">الواتساب: جاري التحميل...</div>
          <div class="badge" id="md">الموديل: -</div>
          <div class="badge" id="oc">العروض: 0</div>
          <div class="badge" id="gc">المصادر: 0</div>
          <div class="badge" id="ql">طابور المذاكرة: 0</div>
        </div>
      </div>

      <div class="card" id="qrCard" style="display:none">
        <h3>ربط الواتساب</h3>
        <div class="qr-wrap">
          <p class="muted" style="margin-top:0">افتح الواتساب &larr; الأجهزة المرتبطة &larr; ربط جهاز وامسح الكود ده:</p>
          <img id="qrImg" alt="WhatsApp QR" />
        </div>
      </div>

      <div class="card">
        <label style="display:block;margin-bottom:8px;font-weight:600">اكتب ريكويست العميل:</label>
        <textarea id="q" placeholder="مثال: عميل عايز إداري في التجمع أو زايد مقدم 600 ألف وقسط 8 سنين"></textarea>
        <button id="btn" onclick="searchOffers()">هاتلي أقرب عروض</button>
      </div>

      <div class="card" id="resBox" style="display:none">
        <h3>ترشيح السيستم</h3>
        <div class="advice" id="advice"></div>
        <div id="cards" style="margin-top:14px"></div>
      </div>

      <div class="card">
        <details>
          <summary>تغذية المخزن يدوياً أو بملف Export</summary>
          <div style="margin-top:12px">
            <input type="text" id="gName" placeholder="اسم الجروب أو المطور (اختياري)" style="margin-bottom:8px" />
            <textarea id="manualText" placeholder="الزق هنا عرض من جروبات الواتس أو اختار ملف .txt"></textarea>
            <div class="row">
              <button class="sec" id="impBtn" onclick="importOffers()">ذاكر واحفظ</button>
              <input type="file" id="chatFile" accept=".txt" onchange="loadTxtFile(this)" style="color:#94a3b8;font-size:13px" />
            </div>
            <div id="impMsg" class="muted" style="margin-top:8px"></div>
          </div>
        </details>
      </div>

      <div class="card">
        <h3>آخر العروض المحفوظة</h3>
        <div id="recent" class="muted">لسه مفيش عروض اتسحبت.</div>
      </div>
    </div>
  </div>
  <script>
    function esc(s){return String(s||'').replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
    function getPwd(){return localStorage.getItem('broker_pwd')||'';}
    function authHeaders(){return {'Content-Type':'application/json','x-app-password':getPwd()};}

    function showAuth(msg){
      document.getElementById('mainApp').style.display='none';
      document.getElementById('authBox').style.display='block';
      document.getElementById('authErr').textContent=msg||'';
    }
    async function savePwd(){
      var v=document.getElementById('pwdInput').value.trim();
      localStorage.setItem('broker_pwd',v);
      await refreshStatus(true);
    }
    function loadTxtFile(input){
      var file=input.files&&input.files[0];
      if(!file)return;
      var reader=new FileReader();
      reader.onload=function(e){
        document.getElementById('manualText').value=e.target.result||'';
        if(!document.getElementById('gName').value){
          document.getElementById('gName').value=file.name.replace(/\\.txt$/i,'');
        }
      };
      reader.readAsText(file);
    }
    async function importOffers(){
      var rawText=document.getElementById('manualText').value.trim();
      var groupName=document.getElementById('gName').value.trim();
      if(!rawText)return;
      var btn=document.getElementById('impBtn');
      btn.disabled=true;btn.textContent='جاري المذاكرة...';
      document.getElementById('impMsg').textContent='';
      try{
        var r=await fetch('/api/import',{method:'POST',headers:authHeaders(),body:JSON.stringify({groupName:groupName,rawText:rawText})});
        if(r.status===401)return showAuth('كلمة المرور غير صحيحة');
        var d=await r.json();
        document.getElementById('impMsg').textContent=d.message||d.error||'';
        document.getElementById('manualText').value='';
        refreshStatus();
      }finally{btn.disabled=false;btn.textContent='ذاكر واحفظ';}
    }
    async function refreshStatus(fromLogin){
      try{
        var r=await fetch('/api/status',{headers:authHeaders()});
        if(r.status===401){showAuth(fromLogin?'كلمة المرور غير صحيحة':'');return;}
        var d=await r.json();
        document.getElementById('authBox').style.display='none';
        document.getElementById('mainApp').style.display='block';
        document.getElementById('st').textContent='الواتساب: '+d.waStatus;
        document.getElementById('md').textContent='الموديل: '+(d.activeModel||'-');
        document.getElementById('oc').textContent='العروض: '+d.offersCount;
        document.getElementById('gc').textContent='المصادر: '+d.groupsCount;
        document.getElementById('ql').textContent='طابور المذاكرة: '+d.queueLength;
        var qrCard=document.getElementById('qrCard');
        if(d.qrDataUrl){
          qrCard.style.display='block';
          document.getElementById('qrImg').src=d.qrDataUrl;
        }else{
          qrCard.style.display='none';
        }
        if(d.recent&&d.recent.length){
          document.getElementById('recent').innerHTML=d.recent.map(function(o){
            var dp=o.down_payment_min?Number(o.down_payment_min).toLocaleString('en-US')+' ج':'غير مذكور';
            var dt=new Date(o.source_updated_at).toLocaleString('ar-EG');
            return '<div class="offer"><b>'+esc(o.project_name)+'</b> ('+esc(o.developer_name)+') — '+esc(o.area)+' | '+esc(o.activity_type)+'<br><span class="muted">مقدم: '+dp+' ('+dt+')</span></div>';
          }).join('');
        }
      }catch(e){}
    }
    async function searchOffers(){
      var q=document.getElementById('q').value.trim();
      if(!q)return;
      var btn=document.getElementById('btn');
      btn.disabled=true;btn.textContent='بيدوّر...';
      try{
        var r=await fetch('/api/match',{method:'POST',headers:authHeaders(),body:JSON.stringify({query:q})});
        if(r.status===401)return showAuth('كلمة المرور غير صحيحة');
        var d=await r.json();
        document.getElementById('resBox').style.display='block';
        document.getElementById('advice').textContent=d.advice||d.error||'';
        document.getElementById('cards').innerHTML=(d.matches||[]).map(function(m){
          var dp=m.down_payment_min?Number(m.down_payment_min).toLocaleString('en-US')+' ج':'غير مذكور';
          var ph=m.contact_phone?' | للتأكيد: '+esc(m.contact_name||'')+' <a class="phone" href="tel:'+esc(m.contact_phone)+'">'+esc(m.contact_phone)+'</a>':'';
          return '<div class="offer"><b>['+esc(m.match_tier)+'] '+esc(m.project_name)+'</b> — '+esc(m.developer_name)+' ('+esc(m.area)+' / '+esc(m.activity_type)+')<br><span class="muted">المقدم: '+dp+' | القسط: '+(m.installment_years_max||'-')+' سنين'+ph+'</span></div>';
        }).join('');
      }finally{btn.disabled=false;btn.textContent='هاتلي أقرب عروض';}
    }
    refreshStatus();
    setInterval(refreshStatus,8000);
  </script>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log(`🚀 السيرفر شغال على بورت ${PORT}`);
  startWhatsApp();
});
