require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({ limit: '1mb' }));

const PORT = process.env.PORT || 3000;
const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_TOKEN;
const ALLOWED_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const N8N_WEBHOOK_URL = process.env.N8N_WEBHOOK_URL;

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

## قاعدة التفويض البرمجي إلى n8n / Supabase (مهم جداً):
إذا طلب المستخدم حفظ، تسجيل، إضافة، تحديث، أو البحث عن سجل بيانات (طلبية، منتج، حملة إعلانية، مصروف، أو ملاحظة) وكانت البيانات الأساسية واضحة:
لا تكتفِ بالرد النصي، بل أرجع كائن JSON فقط بهذا الشكل الدقيق بدون أي نص قبله أو بعده:
{
  "delegate_to_n8n": true,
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
  "reply_summary": "رسالة تأكيد قصيرة للمستخدم"
}
أما إذا كانت رسالة عادية أو تحليلاً أو سؤالا، فأجب نصياً بشكل طبيعي.
`.trim();

// 2. قائمة مزودي الذكاء الاصطناعي المجانيين
const LLM_PROVIDERS = [
  {
    name: 'Google Gemini',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    key: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY,
    model: 'gemini-2.5-flash'
  },
  {
    name: 'Groq',
    url: 'https://api.groq.com/openai/v1/chat/completions',
    key: process.env.GROQ_API_KEY,
    model: 'llama-3.3-70b-versatile'
  },
  {
    name: 'OpenRouter',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    key: process.env.OPENROUTER_API_KEY,
    model: 'openrouter/free'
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
        throw new Error(`HTTP ${response.status}: ${errText.slice(0, 100)}`);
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

// 4. إرسال البيانات إلى n8n Webhook
async function forwardToN8n(payload) {
  if (!N8N_WEBHOOK_URL) {
    throw new Error('متغير N8N_WEBHOOK_URL غير مضبوط في Render.');
  }

  const response = await fetch(N8N_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      source: 'openclaw_supervisor',
      timestamp: new Date().toISOString(),
      ...payload
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`n8n HTTP ${response.status}: ${errText.slice(0, 100)}`);
  }

  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return { status: 'sent', raw: text };
  }
}

// 5. استخراج JSON إذا قرر الوكيل التفويض لـ n8n
function tryParseDelegation(text) {
  try {
    const cleaned = text.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
    if (cleaned.startsWith('{') && cleaned.endsWith('}')) {
      const parsed = JSON.parse(cleaned);
      if (parsed && parsed.delegate_to_n8n === true) {
        return parsed;
      }
    }
  } catch (_) {}
  return null;
}

// 6. إرسال الرد إلى تيليغرام
async function sendTelegramMessage(chatId, text) {
  if (!TELEGRAM_TOKEN) return;
  await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: text
    })
  });
}

// 7. مسار استقبال رسائل تيليغرام
app.post('/telegram', async (req, res) => {
  res.sendStatus(200);

  const message = req.body?.message;
  if (!message || !message.text) return;

  const chatId = String(message.chat.id);
  const userText = message.text;

  if (ALLOWED_CHAT_ID && chatId !== String(ALLOWED_CHAT_ID)) {
    return;
  }

  try {
    const result = await askSupervisor(userText);
    const delegation = tryParseDelegation(result.reply);

    if (delegation) {
      const n8nResult = await forwardToN8n(delegation);
      const summary = delegation.reply_summary || 'تم تنفيذ العملية وإرسال البيانات إلى n8n بنجاح.';
      const extra = n8nResult?.message ? `\n📌 رد n8n: ${n8nResult.message}` : '';
      await sendTelegramMessage(chatId, `✅ ${summary}${extra}\n\n⚡ [${result.provider} ➔ n8n]`);
    } else {
      await sendTelegramMessage(chatId, `${result.reply}\n\n⚡ [${result.provider}]`);
    }
  } catch (err) {
    await sendTelegramMessage(chatId, `⚠️ حدث خطأ أثناء المعالجة:\n${err.message}`);
  }
});

// 8. مسار الفحص الصحي
app.get('/', (req, res) => {
  res.status(200).json({
    status: 'online',
    agent: 'OpenClaw Supervisor',
    telegram_ready: Boolean(TELEGRAM_TOKEN),
    n8n_ready: Boolean(N8N_WEBHOOK_URL),
    providers: LLM_PROVIDERS.filter(p => Boolean(p.key)).map(p => p.name)
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 OpenClaw Supervisor running on port ${PORT}`);
});
