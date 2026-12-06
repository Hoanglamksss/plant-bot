import dotenv from 'dotenv';
import { randomUUID } from 'node:crypto';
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
app.use((req, _res, next) => {
  req.requestId = randomUUID();
  req.requestStartedAt = performance.now();
  req.timings = {};
  next();
});

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const MODELS = [
  process.env.GEMINI_MODEL,
  process.env.GEMINI_MODEL_FALLBACK || process.env.GEMINI_MODEL,
];

// ---------- Xác thực: mỗi request dùng JWT của user, RLS tự lọc dữ liệu ----------
async function auth(req, res, next) {
  const startedAt = performance.now();
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Chưa đăng nhập' });
  const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data, error } = await db.auth.getUser(token);
  if (error || !data.user) return res.status(401).json({ error: 'Phiên đăng nhập hết hạn' });
  req.db = db;
  req.user = data.user;
  req.timings.auth_ms = Math.round(performance.now() - startedAt);
  next();
}

async function timed(timings, key, operation) {
  const startedAt = performance.now();
  try {
    return await operation();
  } finally {
    timings[key] = (timings[key] || 0) + Math.round(performance.now() - startedAt);
  }
}

function logChatTiming(req, firstTokenAt, modelStartedAt, modelEndedAt) {
  console.info(JSON.stringify({
    event: 'chat_timing',
    request_id: req.requestId,
    auth_ms: req.timings.auth_ms ?? null,
    plants_db_ms: req.timings.plants_db_ms ?? null,
    history_db_ms: req.timings.history_db_ms ?? null,
    conversation_db_ms: req.timings.conversation_db_ms ?? null,
    weather_ms: req.timings.weather_ms ?? null,
    embedding_ms: req.timings.embedding_ms ?? null,
    retrieval_db_ms: req.timings.retrieval_db_ms ?? null,
    model_first_token_ms: modelStartedAt === null || modelEndedAt === null ? null : Math.round(modelEndedAt - modelStartedAt),
    first_token_ms: firstTokenAt === null ? null : Math.round(firstTokenAt - req.requestStartedAt),
    total_ms: Math.round(performance.now() - req.requestStartedAt),
  }));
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
const weatherCache = new Map();
const weatherTtlMs = 12 * 60 * 1000;
const weatherCacheLimit = 256;

async function getWeather(lat, lon) {
  const key = `${Math.round(lat * 100) / 100},${Math.round(lon * 100) / 100}`;
  const cached = weatherCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  if (cached) weatherCache.delete(key);
  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${key.split(',')[0]}&longitude=${key.split(',')[1]}` +
      `&current=temperature_2m,relative_humidity_2m,precipitation` +
      `&daily=precipitation_probability_max&forecast_days=3&timezone=auto`;
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`weather_http_${response.status}`);
    const j = await response.json();
    const value = (
      `Hiện tại ${j.current.temperature_2m}°C, độ ẩm ${j.current.relative_humidity_2m}%, ` +
      `mưa ${j.current.precipitation}mm. Xác suất mưa 3 ngày tới: ` +
      `${j.daily.precipitation_probability_max.join('%, ')}%.`
    );
    weatherCache.set(key, { value, expiresAt: Date.now() + weatherTtlMs });
    if (weatherCache.size > weatherCacheLimit) weatherCache.delete(weatherCache.keys().next().value);
    return value;
  } catch (error) {
    console.warn('[weather] provider_unavailable', error instanceof Error ? error.message : 'unknown_error');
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

function shouldRetrieve(question) {
  const normalized = question.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  if (/^(xin chao|chao|hello|hi|hey|cam on|tam biet)(\b|[!.? ]*$)/.test(normalized)) return false;
  return normalized.split(/\s+/).filter(Boolean).length >= 4;
}

async function retrieve(db, question, timings) {
  if (!shouldRetrieve(question)) {
    timings.embedding_ms = 0;
    timings.retrieval_db_ms = 0;
    return [];
  }
  try {
    const embedding = await timed(timings, 'embedding_ms', () => embed(question));
    const { data, error } = await timed(timings, 'retrieval_db_ms', () => db.rpc('match_chunks', {
      query_embedding: embedding,
      match_count: 4,
    }));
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
  if (typeof message !== 'string' || !message.trim() || message.length > 2000)
    return res.status(400).json({ error: 'Tin nhắn không hợp lệ' });
  if (image && (!/^image\/(jpeg|png|webp)$/.test(image.mimeType) || typeof image.data !== 'string' || image.data.length > 5_000_000))
    return res.status(400).json({ error: 'Ảnh không hợp lệ hoặc quá lớn' });

  let started = false;
  let firstTokenAt = null;
  let modelStartedAt = null;
  let modelEndedAt = null;
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  try {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write(': connected\n\n');
    started = true;

    const hasCoordinates = Number.isFinite(lat) && Number.isFinite(lon)
      && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
    const [hist, plants, weather, chunks] = await Promise.all([
      timed(req.timings, 'history_db_ms', () => conversationId
        ? req.db.from('messages')
            .select('role,content')
            .eq('conversation_id', conversationId)
            .order('created_at', { ascending: false })
            .limit(6)
        : Promise.resolve({ data: [], error: null })),
      timed(req.timings, 'plants_db_ms', () => req.db.from('plants')
        .select('id,external_id,name,species,location,planted_at,notes')
        .eq('user_id', req.user.id)),
      hasCoordinates
        ? timed(req.timings, 'weather_ms', () => getWeather(lat, lon))
        : Promise.resolve(null),
      retrieve(req.db, message, req.timings),
    ]);
    if (hist.error) throw hist.error;
    if (plants.error) throw plants.error;
    const allPlants = plants.data || [];
    const focus = plantId
      ? allPlants.find((p) => p.external_id === plantId.toLowerCase() || p.id === plantId.toLowerCase())
      : null;
    if (plantId && !focus) {
      send({ error: 'Không tìm thấy cây đã chọn. Hãy đồng bộ lại hồ sơ cây rồi thử lại.' });
      return res.end();
    }

    let convId = conversationId;
    if (!convId) {
      const { data, error } = await timed(req.timings, 'conversation_db_ms', () => req.db
        .from('conversations')
        .insert({ title: message.slice(0, 40), plant_id: focus?.id || null })
        .select()
        .single());
      if (error) throw error;
      convId = data.id;
    } else {
      const { data, error } = await timed(req.timings, 'conversation_db_ms', () => req.db
        .from('conversations')
        .update({ plant_id: focus?.id || null })
        .eq('id', convId)
        .select('id')
        .maybeSingle());
      if (error) throw error;
      if (!data) {
        send({ error: 'Không tìm thấy cuộc trò chuyện này.' });
        return res.end();
      }
    }

    const system = `Bạn là trợ lý chăm sóc cây trồng. Trả lời bằng tiếng Việt tự nhiên, ngắn gọn, dễ làm theo.
Quy tắc: chỉ khuyên khi có cơ sở, không chắc thì nói rõ; không đưa liều lượng thuốc bảo vệ thực vật cụ thể;
bệnh nặng thì khuyên hỏi cán bộ khuyến nông. Nếu dùng tài liệu tham khảo, ghi [số] ngay sau ý đó.
Hồ sơ cây người dùng đang hỏi (chỉ tư vấn theo cây này): ${focus ? JSON.stringify(focus) : 'chưa chọn cây cụ thể'}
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

    send({
      conversationId: convId,
      sources: chunks.map((c, i) => ({ n: i + 1, title: c.source_title, url: c.source_url })),
    });
    modelStartedAt = performance.now();
    const stream = await generateStream({ contents, config: { systemInstruction: system } });

    let full = '';
    for await (const chunk of stream) {
      if (chunk.text) {
        firstTokenAt ??= performance.now();
        modelEndedAt ??= firstTokenAt;
        full += chunk.text;
        send({ t: chunk.text });
      }
    }
    modelEndedAt ??= performance.now();

    // Lưu 2 lần riêng để created_at khác nhau, giữ đúng thứ tự khi đọc lại
    await timed(req.timings, 'conversation_db_ms', async () => {
      const { error: userMessageError } = await req.db
        .from('messages')
        .insert({ conversation_id: convId, role: 'user', content: message, has_image: !!image });
      if (userMessageError) throw userMessageError;
      const { data: saved, error: assistantMessageError } = await req.db
        .from('messages')
        .insert({ conversation_id: convId, role: 'assistant', content: full })
        .select()
        .single();
      if (assistantMessageError) throw assistantMessageError;
      if (!saved?.id) throw new Error('CHAT_MESSAGE_NOT_SAVED');

      send({ done: true, messageId: saved?.id });
    });
    logChatTiming(req, firstTokenAt, modelStartedAt, modelEndedAt);
    res.end();
  } catch (e) {
    console.error('[chat] request_failed', req.requestId, e instanceof Error ? e.message : 'unknown_error');
    logChatTiming(req, firstTokenAt, modelStartedAt, modelEndedAt);
    const msg = 'Xin lỗi, hệ thống đang bận. Bạn thử lại sau ít phút nhé.';
    if (started) {
      send({ error: msg });
      res.end();
    } else {
      res.status(503).json({ error: msg });
    }
  }
});

const scanAnalysisSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['suspectedDisease', 'confidence', 'symptomsObserved', 'treatmentSteps', 'consultAgronomistWhen'],
  properties: {
    suspectedDisease: { type: 'string', description: 'Nhận định ngắn, tối đa 200 ký tự.' },
    confidence: { type: 'string', enum: ['cao', 'trung bình', 'thấp'] },
    symptomsObserved: { type: 'array', maxItems: 8, items: { type: 'string' } },
    treatmentSteps: { type: 'array', maxItems: 8, items: { type: 'string' } },
    consultAgronomistWhen: { type: 'string', description: 'Khi cần tư vấn thêm, tối đa 800 ký tự.' },
  },
};
const scanTextLimits = { suspectedDisease: 200, confidence: 20, consultAgronomistWhen: 800 };
const scanBlockedReasons = new Set([
  'SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII',
  'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'ESCALATION', 'PUP_LIMITED_DISABLED',
]);

function parseScanAnalysis(result) {
  const finishReason = result?.candidates?.[0]?.finishReason;
  if (result?.promptFeedback?.blockReason || scanBlockedReasons.has(finishReason)) {
    throw new Error('AI_SCAN_BLOCKED');
  }
  if (finishReason === 'MAX_TOKENS') throw new Error('AI_SCAN_TRUNCATED');
  if (typeof result?.text !== 'string' || !result.text.trim()) throw new Error('AI_SCAN_EMPTY_RESPONSE');
  let parsed;
  try {
    parsed = JSON.parse(result.text);
  } catch {
    throw new Error('AI_SCAN_INVALID_JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || scanAnalysisSchema.required.some((key) => !Object.hasOwn(parsed, key))
    || Object.keys(parsed).some((key) => !Object.hasOwn(scanAnalysisSchema.properties, key))) {
    throw new Error('AI_SCAN_INVALID_SHAPE');
  }
  const analysis = {};
  for (const [key, schema] of Object.entries(scanAnalysisSchema.properties)) {
    const value = parsed[key];
    if (schema.type === 'string') {
      if (typeof value !== 'string' || !value.trim() || value.length > scanTextLimits[key]
        || (schema.enum && !schema.enum.includes(value))) throw new Error('AI_SCAN_INVALID_SHAPE');
      analysis[key] = value.trim();
    } else {
      if (!Array.isArray(value) || value.length > schema.maxItems
        || value.some((item) => typeof item !== 'string' || !item.trim() || item.length > 500)) {
        throw new Error('AI_SCAN_INVALID_SHAPE');
      }
      analysis[key] = value.map((item) => item.trim());
    }
  }
  return analysis;
}

async function generateScanAnalysis(contents, requestId) {
  const models = [...new Set(MODELS.filter((model) => typeof model === 'string' && model.trim()))].slice(0, 2);
  if (!models.length) throw new Error('AI_SCAN_MODEL_NOT_CONFIGURED');
  const signal = AbortSignal.timeout(90_000);
  let lastError;
  // At most two provider calls, including output validation; use the fallback
  // model on the second call, or retry the sole configured model once.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await ai.models.generateContent({
        model: models[Math.min(attempt, models.length - 1)],
        contents,
        config: {
          responseMimeType: 'application/json',
          responseJsonSchema: scanAnalysisSchema,
          maxOutputTokens: 8192,
          abortSignal: signal,
          httpOptions: { timeout: 40_000, retryOptions: { attempts: 1 } },
          systemInstruction: 'Bạn là chuyên gia chăm sóc cây trồng. Không suy diễn dấu hiệu không nhìn thấy; nếu chưa đủ bằng chứng, nói chưa thể xác định. Trả lời ngắn gọn bằng tiếng Việt theo schema JSON.',
        },
      });
      return parseScanAnalysis(result);
    } catch (error) {
      const code = error instanceof Error && /^AI_SCAN_[A-Z_]+$/.test(error.message)
        ? error.message : 'AI_SCAN_PROVIDER_ERROR';
      const status = Number.isInteger(error?.status) ? error.status : null;
      console.warn('[scan] attempt_failed', { request_id: requestId, attempt: attempt + 1, code, status });
      lastError = new Error(code);
      if (code === 'AI_SCAN_BLOCKED' || signal.aborted || status === 401 || status === 403) throw lastError;
    }
  }
  throw lastError;
}

app.post('/api/scan', auth, async (req, res) => {
  const { image, plantId, speciesCode } = req.body;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const supportedSpecies = new Set(['tomato', 'cucumber', 'chili', 'basil', 'mint']);
  if (!supportedSpecies.has(speciesCode)) {
    return res.status(400).json({ error: 'Loại cây chưa được hỗ trợ để phân tích ảnh.' });
  }
  if (plantId && (typeof plantId !== 'string' || !UUID_RE.test(plantId))) {
    return res.status(400).json({ error: 'plantId không hợp lệ' });
  }
  if (!image || image.mimeType !== 'image/jpeg' || typeof image.data !== 'string'
    || image.data.length > 5_000_000 || image.data.length % 4 !== 0
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) {
    return res.status(400).json({ error: 'Ảnh JPEG không hợp lệ hoặc quá lớn.' });
  }

  try {
    let plant = null;
    if (plantId) {
      const { data, error } = await req.db.from('plants')
        .select('id,external_id,name,species,location,planted_at,notes')
        .eq('user_id', req.user.id)
        .or(`external_id.eq.${plantId.toLowerCase()},id.eq.${plantId.toLowerCase()}`)
        .maybeSingle();
      if (error) throw error;
      if (!data) return res.status(404).json({ error: 'Không tìm thấy cây đã chọn.' });
      plant = data;
    }

    const speciesLabels = {
      tomato: 'cà chua',
      cucumber: 'dưa leo',
      chili: 'ớt',
      basil: 'húng quế',
      mint: 'bạc hà',
    };
    const prompt = `Phân tích ảnh cây ${speciesLabels[speciesCode]} theo triệu chứng nhìn thấy. ` +
      `Không khẳng định bệnh nếu ảnh không đủ cơ sở; mức chắc chắn phải là một trong: cao, trung bình, thấp. ` +
      `Chỉ gợi ý bước xử lý an toàn, không kê liều thuốc bảo vệ thực vật. ` +
      `Trả duy nhất JSON theo cấu trúc: ` +
      `{"suspectedDisease":"...","confidence":"cao|trung bình|thấp",` +
      `"symptomsObserved":["..."],"treatmentSteps":["..."],` +
      `"consultAgronomistWhen":"..."}.` +
      `Nêu rõ khi nào cần hỏi cán bộ khuyến nông. ` +
      (plant ? `Hồ sơ cây đã chọn: ${JSON.stringify(plant)}.` : 'Người dùng chưa chọn hồ sơ cây.');
    const analysis = await generateScanAnalysis([{
        role: 'user',
        parts: [
          { text: prompt },
          { inlineData: { mimeType: 'image/jpeg', data: image.data } },
        ],
      }], req.requestId);
    res.json(analysis);
  } catch (error) {
    console.error('[scan] analysis_failed', req.requestId, error instanceof Error ? error.message : 'unknown_error');
    res.status(503).json({ error: 'AI chưa thể phân tích ảnh lúc này. Hãy thử lại; kết quả không được thay bằng lời khuyên mẫu.' });
  }
});

// ---------- Tạo lịch chăm sóc ----------
app.post('/api/schedule', auth, async (req, res) => {
  try {
    const { plantId, lat, lon } = req.body;
    if (typeof plantId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(plantId)) {
      return res.status(400).json({ error: 'plantId không hợp lệ' });
    }
    const { data: plant, error: plantError } = await req.db.from('plants')
      .select('*')
      .eq('user_id', req.user.id)
      .or(`external_id.eq.${plantId.toLowerCase()},id.eq.${plantId.toLowerCase()}`)
      .maybeSingle();
    if (plantError) throw plantError;
    if (!plant) return res.status(404).json({ error: 'Không tìm thấy cây' });

    const hasPosition = Number.isFinite(lat) && Number.isFinite(lon);
    const weather = hasPosition ? await getWeather(lat, lon) : null;
    const dateParts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const today = `${dateParts.find((part) => part.type === 'year')?.value}-${dateParts.find((part) => part.type === 'month')?.value}-${dateParts.find((part) => part.type === 'day')?.value}`;
    const profile = {
      name: plant.name,
      species: plant.species,
      location: plant.location || null,
      plantedAt: plant.planted_at || null,
      notes: plant.notes || null,
    };

    const r = await generateOnce({
      contents:
        `Hôm nay theo giờ Việt Nam là ${today}. Tạo tối đa 14 việc chăm sóc phù hợp riêng cho hồ sơ cây sau: ${JSON.stringify(profile)}. ` +
        `Cân nhắc ngày trồng, vị trí, ghi chú và thời tiết hiện tại (${weather ?? 'không có dữ liệu thời tiết'}). ` +
        `Chỉ tạo việc cần thiết, không đưa liều lượng thuốc hoặc khẳng định chẩn đoán. ` +
        `Chỉ trả JSON array, mỗi phần tử có title (tối đa 100 ký tự), activity (một trong watering, fertilizing, observation, pruning, repotting, rotation, misting, custom), ` +
        `date (YYYY-MM-DD từ ngày mai đến 14 ngày tới), note (tối đa 500 ký tự). Đây là bản xem trước, không lưu lịch.`,
      config: { responseMimeType: 'application/json' },
    });

    const items = JSON.parse(r.text);
    const allowedActivities = new Set(['watering', 'fertilizing', 'observation', 'pruning', 'repotting', 'rotation', 'misting', 'custom']);
    const validDate = (value) => {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const timestamp = Date.parse(`${value}T00:00:00.000Z`);
      return Number.isFinite(timestamp)
        && new Date(timestamp).toISOString().slice(0, 10) === value
        && value > today
        && value <= new Date(Date.parse(`${today}T00:00:00.000Z`) + 14 * 86400000).toISOString().slice(0, 10);
    };
    if (!Array.isArray(items)) throw new Error('invalid_schedule_shape');
    const candidates = items.slice(0, 14);
    if (candidates.some((item) => !item || typeof item !== 'object'
        || typeof item.title !== 'string' || !item.title.trim()
        || !allowedActivities.has(item.activity)
        || !validDate(item.date)
        || (item.note !== undefined && typeof item.note !== 'string'))) {
      throw new Error('invalid_schedule_item');
    }
    const suggestions = candidates.map((item) => ({
        title: item.title.trim().slice(0, 100),
        activity: item.activity,
        date: item.date,
        note: (item.note || '').trim().slice(0, 500),
      }));
    if (!suggestions.length) throw new Error('empty_schedule_preview');
    res.json({ plantName: plant.name, items: suggestions });
  } catch (e) {
    console.error('[schedule] preview_failed', e instanceof Error ? e.message : 'unknown_error');
    res.status(503).json({ error: 'Không thể tạo bản xem trước lịch lúc này. Hãy thử lại.' });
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
