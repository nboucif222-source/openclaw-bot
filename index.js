require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({ limit: '1mb' }));

const PORT = process.env.PORT || 3000;
const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_TOKEN;
const ALLOWED_CHAT_ID = process.env.TELEGRAM_CHAT_ID;

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_KEY = (
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  ''
).trim();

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
- إذا كان الطلب استعلاماً أو بحثاً أو عرض آخر السجلات، اجعل "action": "read".
- أما إذا كان سؤالاً عادياً أو تحليلاً أو كتابة إعلان، فأجب نصياً بشكل طبيعي.
`.trim();

// 2. قائمة مزودي الذكاء الاصطناعي المجانيين (مع إمكانية التخصيص من متغيرات البيئة)
const LLM_PROVIDERS = [
  {
    name: 'OpenRouter',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    key: (process.env.OPENROUTER_API_KEY || '').trim(),
    model: (process.env.OPENROUTER_MODEL || 'openrouter/free').trim()
  },
  {
    name: 'Google Gemini',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    key: (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim(),
    model: (process.env.GEMINI_MODEL || 'gemini-2.0-flash').trim()
  },
  {
    name: 'Groq',
    url: 'https://api.groq.com/openai/v1/chat/completions',
    key: (process.env.GROQ_API_KEY || '').trim(),
    model: (process.env.GROQ_MODEL || 'llama-3.1-8b-instant').trim()
  }
];

// 3. محرك التفكير مع التبديل التلقائي
async function askSupervisor(userMessage) {
  const errors = [];

  for (const provider of LLM_PROVIDERS) {
    if (!provider.key) continue;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);

    try {
      const response = await fetch(provider.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${provider.key}`
        },
        body: JSON.stringify({
          model: provider.model,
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
        throw new Error(`HTTP ${response.status}: ${errText.slice(0, 120)}`);
      }

      const data = await response.json();
      const reply = data?.choices?.[0]?.message?.content;

      if (reply) {
        return { provider: provider.name, reply: reply.trim() };
      }
    } catch (error) {
      clearTimeout(timeout);
      errors.push(`${provider.name}: ${error.message}`);
    }
  }

  throw new Error(`فشلت جميع النماذج: ${errors.join(' | ')}`);
}

// 4. تنفيذ العملية مباشرة على جدول project_records في Supabase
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
      order: 'created_at.desc',
      limit: '5'
    });
    if (dbAction.project_name && dbAction.project_name !== 'all') {
      params.append('project_name', `eq.${dbAction.project_name}`);
    }
    if (dbAction.record_type && dbAction.record_type !== 'all') {
      params.append('record_type', `eq.${dbAction.record_type}`);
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

// 5. استخراج JSON إذا كان الرد عملية قاعدة بيانات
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

// 6. إرسال الرد إلى تيليغرام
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

// 7. مسار استقبال رسائل تيليغرام
app.post('/telegram', async (req, res) => {
  res.sendStatus(200);

  const message = req.body?.message;
  if (!message || !message.text) return;

  const chatId = String(message.chat.id);
  const userText = message.text;

  if (ALLOWED_CHAT_ID && chatId !== String(ALLOWED_CHAT_ID).trim()) {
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
              .map(
                (r, idx) =>
                  `${idx + 1}. [${r.project_name} | ${r.record_type}] ${r.product_name || r.notes || ''} ${
                    r.price ? `- ${r.price}` : ''
                  } (${r.status || ''})`
              )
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

// 8. مسار الفحص الصحي
app.get('/', (req, res) => {
  res.status(200).json({
    status: 'online',
    agent: 'OpenClaw Supervisor',
    telegram_ready: Boolean(TELEGRAM_TOKEN),
    supabase_ready: Boolean(SUPABASE_URL && SUPABASE_KEY),
    providers: LLM_PROVIDERS.filter(p => Boolean(p.key)).map(p => p.name)
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 OpenClaw Supervisor running on port ${PORT}`);
});
