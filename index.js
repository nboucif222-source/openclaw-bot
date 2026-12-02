require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({ limit: '1mb' }));

const PORT = process.env.PORT || 3000;
const TELEGRAM_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_TOKEN || '').trim();
const ALLOWED_CHAT_ID = (process.env.TELEGRAM_CHAT_ID || '').trim();

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_KEY = (
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  ''
).trim();

const GOOGLE_API_KEY = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
const GROQ_API_KEY = (process.env.GROQ_API_KEY || '').trim();
const OPENROUTER_API_KEY = (process.env.OPENROUTER_API_KEY || '').trim();

// 1. قراءة ملف skills.md
let skillsContent = '';
try {
  const skillPath = path.join(__dirname, 'skills.md');
  if (fs.existsSync(skillPath)) {
    skillsContent = fs.readFileSync(skillPath, 'utf8');
  }
} catch (err) {
  console.warn('Could not load skills.md:', err.message);
}

const SYSTEM_PROMPT = `
أنت OpenClaw، الوكيل المشرف الذكي (Supervisor AI).
أسلوبك: عملي، دقيق، ومباشر باللغة العربية.
${skillsContent}

## قاعدة حفظ واسترجاع البيانات في Supabase (مهم جداً):
إذا طلب المستخدم حفظ، تسجيل، إضافة، أو البحث/الاستعلام عن سجلات (طلبات، منتجات، حملات، مصاريف، ملاحظات):
أرجع كائن JSON فقط بدون أي نص قبله أو بعده وبدون علامات \`\`\` بهذا الشكل:
{
  "db_action": {
    "action": "create",
    "project_name": "اسم المشروع أو المتجر",
    "record_type": "order",
    "data": {
      "customer_name": "",
      "phone": "",
      "wilaya": "",
      "product_name": "",
      "quantity": 1,
      "price": 0,
      "status": "pending",
      "notes": ""
    },
    "reply_summary": "رسالة تأكيد أو ملخص مختصر للمستخدم"
  }
}
ملاحظة:
- إذا كان الطلب استعلاماً أو بحثاً أو عرض آخر السجلات، اجعل "action": "read" واجعل "project_name": "all" و "record_type": "all" إلا إذا حدد المستخدم اسم مشروع بعينه.
- أما إذا كان سؤالاً عادياً أو تحليلاً أو كتابة إعلان، فأجب نصياً بشكل طبيعي.
`.trim();

// 2. جلب النماذج المتاحة تلقائياً من Google Gemini و Groq
async function getAvailableGeminiModels() {
  if (!GOOGLE_API_KEY) return [];
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${GOOGLE_API_KEY}`);
    if (!res.ok) return ['gemini-2.5-flash-lite', 'gemini-flash-latest'];
    const data = await res.json();
    const models = (data.models || [])
      .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''))
      .filter(name => name.includes('gemini') && !name.includes('embedding') && !name.includes('vision'));
    return models.length ? models.slice(0, 4) : ['gemini-2.5-flash-lite', 'gemini-flash-latest'];
  } catch {
    return ['gemini-2.5-flash-lite', 'gemini-flash-latest'];
  }
}

async function getAvailableGroqModels() {
  if (!GROQ_API_KEY) return [];
  try {
    const res = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { 'Authorization': `Bearer ${GROQ_API_KEY}` }
    });
    if (!res.ok) return ['llama3-8b-8192', 'mixtral-8x7b-32768'];
    const data = await res.json();
    const models = (data.data || [])
      .map(m => m.id)
      .filter(id => !id.includes('whisper') && !id.includes('guard') && !id.includes('tts'));
    return models.length ? models.slice(0, 4) : ['llama3-8b-8192'];
  } catch {
    return ['llama3-8b-8192'];
  }
}

// 3. استدعاء متوافق مع OpenAI
async function callOpenAICompatible(providerName, url, apiKey, model, userMessage) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userMessage }
        ],
        temperature: 0.2,
        max_tokens: 1024
      }),
      signal: controller.signal
    });

    clearTimeout(timeout);

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`${providerName} (${model}) HTTP ${response.status}: ${errText.slice(0, 120)}`);
    }

    const data = await response.json();
    const reply = data?.choices?.[0]?.message?.content;
    if (!reply) throw new Error(`${providerName} (${model}): رد فارغ`);

    return { provider: `${providerName} (${model})`, reply: reply.trim() };
  } catch (err) {
    clearTimeout(timeout);
    throw err;
  }
}

// 4. محرك التفكير مع التبديل التلقائي
async function askSupervisor(userMessage) {
  const errors = [];

  if (OPENROUTER_API_KEY) {
    const orModels = [process.env.OPENROUTER_MODEL, 'openrouter/free'].filter(Boolean);
    for (const model of orModels) {
      try {
        return await callOpenAICompatible(
          'OpenRouter',
          'https://openrouter.ai/api/v1/chat/completions',
          OPENROUTER_API_KEY,
          model.trim(),
          userMessage
        );
      } catch (e) {
        errors.push(e.message);
      }
    }
  }

  if (GOOGLE_API_KEY) {
    const geminiModels = process.env.GEMINI_MODEL
      ? [process.env.GEMINI_MODEL.trim()]
      : await getAvailableGeminiModels();

    for (const model of geminiModels) {
      try {
        return await callOpenAICompatible(
          'Google Gemini',
          'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
          GOOGLE_API_KEY,
          model,
          userMessage
        );
      } catch (e) {
        errors.push(e.message);
      }
    }
  }

  if (GROQ_API_KEY) {
    const groqModels = process.env.GROQ_MODEL
      ? [process.env.GROQ_MODEL.trim()]
      : await getAvailableGroqModels();

    for (const model of groqModels) {
      try {
        return await callOpenAICompatible(
          'Groq',
          'https://api.groq.com/openai/v1/chat/completions',
          GROQ_API_KEY,
          model,
          userMessage
        );
      } catch (e) {
        errors.push(e.message);
      }
    }
  }

  throw new Error(`فشلت جميع النماذج:\n${errors.join('\n')}`);
}

// 5. تنفيذ العملية مباشرة على جدول project_records في Supabase
async function executeSupabaseAction(dbAction) {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    throw new Error('متغيرات SUPABASE_URL أو مفتاح Supabase غير مضبوطة في Render.');
  }

  const headers = {
    'Content-Type': 'application/json',
    'apikey': SUPABASE_KEY,
    'Authorization': `Bearer ${SUPABASE_KEY}`,
    'Prefer': 'return=representation'
  };

  if (dbAction.action === 'read') {
    const params = new URLSearchParams({
      select: '*',
      limit: '5'
    });
    if (dbAction.project_name && !['all', 'general', ''].includes(String(dbAction.project_name).toLowerCase())) {
      params.append('project_name', `ilike.*${dbAction.project_name}*`);
    }

    const res = await fetch(`${SUPABASE_URL}/rest/v1/project_records?${params.toString()}`, {
      method: 'GET',
      headers
    });

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`Supabase READ error (${res.status}): ${err.slice(0, 150)}`);
    }

    return await res.json();
  }

  const d = dbAction.data || {};
  const row = {
    project_name: dbAction.project_name || 'general',
    record_type: dbAction.record_type || 'note',
    customer_name: d.customer_name || null,
    phone: d.phone || null,
    wilaya: d.wilaya || null,
    product_name: d.product_name || null,
    quantity: Number(d.quantity) > 0 ? Number(d.quantity) : 1,
    price: Number(d.price) >= 0 ? Number(d.price) : 0,
    status: d.status || 'pending',
    notes: d.notes || null
  };

  const res = await fetch(`${SUPABASE_URL}/rest/v1/project_records`, {
    method: 'POST',
    headers,
    body: JSON.stringify(row)
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Supabase INSERT error (${res.status}): ${err.slice(0, 150)}`);
  }

  return await res.json();
}

// 6. استخراج JSON إذا كان الرد عملية قاعدة بيانات
function tryParseDbAction(text) {
  try {
    const cleaned = text.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
    const startIdx = cleaned.indexOf('{');
    const endIdx = cleaned.lastIndexOf('}');
    if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
      const jsonStr = cleaned.slice(startIdx, endIdx + 1);
      const parsed = JSON.parse(jsonStr);
      if (parsed && parsed.db_action) {
        return parsed.db_action;
      }
    }
  } catch (_) {}
  return null;
}

// 7. إرسال الرد إلى تيليغرام
async function sendTelegramMessage(chatId, text) {
  if (!TELEGRAM_TOKEN) return;
  const resp = await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: text
    })
  });
  if (!resp.ok) {
    const errText = await resp.text();
    console.error('Telegram sendMessage error:', errText);
  }
}

// 8. مسار استقبال رسائل تيليغرام
app.post('/telegram', async (req, res) => {
  res.sendStatus(200);

  const message = req.body?.message;
  if (!message || !message.text) return;

  const chatId = String(message.chat.id);
  const userText = message.text;

  if (ALLOWED_CHAT_ID && chatId !== ALLOWED_CHAT_ID) {
    console.warn(`Unauthorized chat attempt from ${chatId}`);
    return;
  }

  try {
    const result = await askSupervisor(userText);
    const dbAction = tryParseDbAction(result.reply);

    if (dbAction) {
      const dbResult = await executeSupabaseAction(dbAction);
      if (dbAction.action === 'read') {
        const list = Array.isArray(dbResult) && dbResult.length
          ? dbResult
              .map((r, idx) => {
                const details = [
                  r.customer_name ? `الزبون: ${r.customer_name}` : null,
                  r.product_name ? `المنتج: ${r.product_name}` : null,
                  r.wilaya ? `الولاية: ${r.wilaya}` : null,
                  r.price ? `السعر: ${r.price}` : null,
                  r.notes ? `ملاحظة: ${r.notes}` : null
                ]
                  .filter(Boolean)
                  .join(' | ');
                return `${idx + 1}. [${r.project_name || 'عام'}] ${details || 'سجل محفوظ'}`;
              })
              .join('\n')
          : 'لا توجد سجلات مطابقة.';
        await sendTelegramMessage(chatId, `📋 آخر السجلات:\n${list}\n\n⚡ [${result.provider} ➔ Supabase]`);
      } else {
        const saved = Array.isArray(dbResult) ? dbResult[0] : dbResult;
        const summary = dbAction.reply_summary || 'تم حفظ السجل في قاعدة البيانات بنجاح.';
        await sendTelegramMessage(
          chatId,
          `✅ ${summary}\n🆔 المعرف: ${saved?.id || 'تم'}\n\n⚡ [${result.provider} ➔ Supabase]`
        );
      }
    } else {
      await sendTelegramMessage(chatId, `${result.reply}\n\n⚡ [${result.provider}]`);
    }
  } catch (err) {
    console.error('Telegram processing error:', err);
    await sendTelegramMessage(chatId, `⚠️ حدث خطأ أثناء المعالجة:\n${err.message}`);
  }
});

// 9. مسار الفحص الصحي
app.get('/', (req, res) => {
  res.status(200).json({
    status: 'online',
    agent: 'OpenClaw Supervisor',
    telegram_ready: Boolean(TELEGRAM_TOKEN),
    supabase_ready: Boolean(SUPABASE_URL && SUPABASE_KEY),
    providers: [
      OPENROUTER_API_KEY ? 'OpenRouter' : null,
      GOOGLE_API_KEY ? 'Google Gemini' : null,
      GROQ_API_KEY ? 'Groq' : null
    ].filter(Boolean)
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 OpenClaw Supervisor running on port ${PORT}`);
});
