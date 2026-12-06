import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
dotenv.config({ path: fileURLToPath(new URL('./.env', import.meta.url)), override: true });
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { GoogleGenAI } from '@google/genai';
import { createClient } from '@supabase/supabase-js';

const app = express();
app.set('trust proxy', 1); // cần khi chạy sau proxy của Render
const allowedOrigins = (process.env.ALLOWED_ORIGIN || '*')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, '')) // bỏ khoảng trắng và dấu "/" thừa ở cuối
  .filter(Boolean);

app.use(
  cors({
    origin: allowedOrigins.includes('*')
      ? '*'
      : (origin, cb) => cb(null, !origin || allowedOrigins.includes(origin)),
  })
);
app.use(express.json({ limit: '6mb' }));
app.use('/api/', rateLimit({ windowMs: 60_000, limit: 20 }));

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const MODELS = [
  process.env.GEMINI_MODEL,
  process.env.GEMINI_MODEL_FALLBACK || process.env.GEMINI_MODEL,
];

// ---------- Xác thực: mỗi request dùng JWT của user, RLS tự lọc dữ liệu ----------
async function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Chưa đăng nhập' });
  const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data, error } = await db.auth.getUser(token);
  if (error || !data.user) return res.status(401).json({ error: 'Phiên đăng nhập hết hạn' });
  req.db = db;
  req.user = data.user;
  next();
}

// ---------- Gọi Gemini, lỗi thì thử model dự phòng ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RETRYABLE = new Set([429, 500, 503, 504]);

// Thử từng model, mỗi model tối đa 2 lần; lỗi tạm thời thì chờ rồi thử lại
async function withRetry(fn) {
  let lastErr;
  for (const model of MODELS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await fn(model);
      } catch (e) {
        lastErr = e;
        console.error('LLM lỗi', model, 'lần', attempt + 1, e.status || e.message);
        if (!RETRYABLE.has(e.status)) break; // lỗi không tạm thời: sang model khác ngay
        await sleep(1500 * (attempt + 1));
      }
    }
  }
  throw lastErr || new Error('LLM_UNAVAILABLE');
}

const generateStream = (args) =>
  withRetry((model) => ai.models.generateContentStream({ ...args, model }));
const generateOnce = (args) =>
  withRetry((model) => ai.models.generateContent({ ...args, model }));

// ---------- Thời tiết (Open-Meteo, không cần key) ----------
async function getWeather(lat, lon) {
  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&current=temperature_2m,relative_humidity_2m,precipitation` +
      `&daily=precipitation_probability_max&forecast_days=3&timezone=auto`;
    const j = await (await fetch(url, { signal: AbortSignal.timeout(5000) })).json();
    return (
      `Hiện tại ${j.current.temperature_2m}°C, độ ẩm ${j.current.relative_humidity_2m}%, ` +
      `mưa ${j.current.precipitation}mm. Xác suất mưa 3 ngày tới: ` +
      `${j.daily.precipitation_probability_max.join('%, ')}%.`
    );
  } catch {
    return null;
  }
}

// ---------- RAG ----------
async function embed(text) {
  const r = await ai.models.embedContent({
    model: process.env.EMBED_MODEL,
    contents: text,
    config: { outputDimensionality: 768 },
  });
  return r.embeddings[0].values;
}

async function retrieve(db, question) {
  try {
    const { data, error } = await db.rpc('match_chunks', {
      query_embedding: await embed(question),
      match_count: 4,
    });
    if (error) {
      console.error('RAG rpc lỗi:', error.message);
      return [];
    }
    console.log('RAG độ giống:', (data || []).map((c) => c.similarity.toFixed(3)));
    return (data || []).filter((c) => c.similarity > 0.4);
  } catch (e) {
    console.error('RAG embed lỗi:', e.message || e);
    return [];
  }
}

// ---------- Kiểm tra server còn sống ----------
app.get('/', (req, res) => res.send('Plant bot đang chạy'));

// ---------- Chat (SSE streaming) ----------
app.post('/api/chat', auth, async (req, res) => {
  const { conversationId, message, image, lat, lon, plantId } = req.body;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (plantId && (typeof plantId !== 'string' || !UUID_RE.test(plantId)))
    return res.status(400).json({ error: 'plantId không hợp lệ' });
  if (!message || message.length > 2000)
    return res.status(400).json({ error: 'Tin nhắn không hợp lệ' });
  if (image && (!/^image\/(jpeg|png|webp)$/.test(image.mimeType) || image.data.length > 5_000_000))
    return res.status(400).json({ error: 'Ảnh không hợp lệ hoặc quá lớn' });

  let started = false;
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  try {
    const [hist, plants, weather, chunks] = await Promise.all([
      conversationId
        ? req.db.from('messages')
            .select('role,content')
            .eq('conversation_id', conversationId)
            .order('created_at', { ascending: false })
            .limit(10)
        : { data: [] },
      req.db.from('plants').select('id,name,species,location,planted_at,notes'),
      lat && lon ? getWeather(lat, lon) : null,
      retrieve(req.db, message),
    ]);

    if (plantId && plants.error) throw plants.error;
    const allPlants = plants.data || [];
    const focus = plantId ? allPlants.find((p) => p.id === plantId.toLowerCase()) : null;
    if (plantId && !focus) return res.status(404).json({ error: 'Không tìm thấy cây đã chọn' });

    let convId = conversationId;
    if (!convId) {
      const { data, error } = await req.db
        .from('conversations')
        .insert({ title: message.slice(0, 40), plant_id: plantId || null })
        .select()
        .single();
      if (error) throw error;
      convId = data.id;
    }

    const system = `Bạn là trợ lý chăm sóc cây trồng. Trả lời bằng tiếng Việt tự nhiên, ngắn gọn, dễ làm theo.
Quy tắc: chỉ khuyên khi có cơ sở, không chắc thì nói rõ; không đưa liều lượng thuốc bảo vệ thực vật cụ thể;
bệnh nặng thì khuyên hỏi cán bộ khuyến nông. Nếu dùng tài liệu tham khảo, ghi [số] ngay sau ý đó.
Cây người dùng đang hỏi (trả lời đúng cho cây này): ${focus ? JSON.stringify(focus) : 'không chọn cây cụ thể'}
Các cây khác của người dùng: ${JSON.stringify(allPlants.filter((p) => p !== focus))}
Thời tiết: ${weather ?? 'không có dữ liệu'}
Tài liệu tham khảo:
${chunks.map((c, i) => `[${i + 1}] ${c.content}`).join('\n') || '(không có)'}`;

    const parts = [{ text: message }];
    if (image) parts.unshift({ inlineData: { mimeType: image.mimeType, data: image.data } });

    const history = (hist.data || [])
      .reverse()
      .map((m) => ({
        role: m.role === 'user' ? 'user' : 'model',
        parts: [{ text: m.content }],
      }));
    while (history.length && history[0].role === 'model') history.shift(); // lịch sử phải bắt đầu bằng user

    const contents = [...history, { role: 'user', parts }];

    const stream = await generateStream({ contents, config: { systemInstruction: system } });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    started = true;
    send({
      conversationId: convId,
      sources: chunks.map((c, i) => ({ n: i + 1, title: c.source_title, url: c.source_url })),
    });

    let full = '';
    for await (const chunk of stream) {
      if (chunk.text) {
        full += chunk.text;
        send({ t: chunk.text });
      }
    }

    // Lưu 2 lần riêng để created_at khác nhau, giữ đúng thứ tự khi đọc lại
    await req.db
      .from('messages')
      .insert({ conversation_id: convId, role: 'user', content: message, has_image: !!image });
    const { data: saved } = await req.db
      .from('messages')
      .insert({ conversation_id: convId, role: 'assistant', content: full })
      .select()
      .single();

    send({ done: true, messageId: saved?.id });
    res.end();
  } catch (e) {
    console.error(e);
    const msg = 'Xin lỗi, hệ thống đang bận. Bạn thử lại sau ít phút nhé.';
    if (started) {
      send({ error: msg });
      res.end();
    } else {
      res.status(503).json({ error: msg });
    }
  }
});

// ---------- Tạo lịch chăm sóc ----------
app.post('/api/schedule', auth, async (req, res) => {
  try {
    const { plantId, lat, lon } = req.body;
    const { data: plant } = await req.db.from('plants').select('*').eq('id', plantId).single();
    if (!plant) return res.status(404).json({ error: 'Không tìm thấy cây' });

    const weather = lat && lon ? await getWeather(lat, lon) : null;
    const today = new Date().toISOString().slice(0, 10);

    const r = await generateOnce({
  
      contents:
        `Hôm nay là ${today}. Tạo lịch chăm sóc 14 ngày cho cây: ${JSON.stringify(plant)}. ` +
        `Thời tiết: ${weather ?? 'không rõ'}. Chỉ trả JSON dạng ` +
        `[{"task":"tưới nước|bón phân|kiểm tra sâu bệnh|xoay chậu","date":"YYYY-MM-DD","note":"..."}]`,
      config: { responseMimeType: 'application/json' },
    });

    const items = JSON.parse(r.text);
    const rows = items
      .filter((i) => i.task && /^\d{4}-\d{2}-\d{2}$/.test(i.date))
      .slice(0, 30)
      .map((i) => ({
        plant_id: plantId,
        task: i.task,
        due_date: i.date,
        note: i.note || '',
      }));

    const { data: inserted, error } = await req.db.from('reminders').insert(rows).select();
    if (error) throw error;
    res.json({ reminders: inserted });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Không tạo được lịch, thử lại nhé.' });
  }
});

// ---------- Đánh giá câu trả lời ----------
app.post('/api/feedback', auth, async (req, res) => {
  const { messageId, rating, comment } = req.body;
  if (![1, -1].includes(rating)) return res.status(400).json({ error: 'Đánh giá không hợp lệ' });
  const { error } = await req.db
    .from('feedback')
    .insert({ message_id: messageId, rating, comment: (comment || '').slice(0, 500) });
  if (error) return res.status(500).json({ error: 'Không lưu được đánh giá' });
  res.json({ ok: true });
});

app.listen(process.env.PORT || 3000, () => console.log('Server chạy'));
