// Dùng: node ingest.js <file.txt> "<Tên nguồn>" "<https://link-nguon>"
// Ví dụ: node ingest.js kien-thuc/ca-chua.txt "Kỹ thuật trồng cà chua" "https://example.com/ca-chua"
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import fs from 'fs';
import { GoogleGenAI } from '@google/genai';
import { createClient } from '@supabase/supabase-js';

dotenv.config({ path: fileURLToPath(new URL('./.env', import.meta.url)), override: true });

const SECRET = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_KEY;
if (!SECRET) {
  console.error('Thiếu SUPABASE_SECRET_KEY trong .env');
  process.exit(1);
}

const [file, title, url] = process.argv.slice(2);
if (!file || !title) {
  console.error('Cách dùng: node ingest.js <file.txt> "<Tên nguồn>" "<link nguồn>"');
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const db = createClient(process.env.SUPABASE_URL, SECRET);

// Chia văn bản thành các chunk ~800 ký tự theo đoạn
const paragraphs = fs.readFileSync(file, 'utf8').split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
const chunks = [];
let cur = '';
for (const p of paragraphs) {
  if (cur && (cur + p).length > 800) {
    chunks.push(cur.trim());
    cur = '';
  }
  cur += p + '\n\n';
}
if (cur.trim()) chunks.push(cur.trim());

console.log(`Có ${chunks.length} đoạn, bắt đầu nạp...`);

let ok = 0;
for (const content of chunks) {
  try {
    const r = await ai.models.embedContent({
      model: process.env.EMBED_MODEL,
      contents: content,
      config: { outputDimensionality: 768 },
    });
    const embedding = r.embeddings[0].values;
    if (embedding.length !== 768) {
      console.error(`Model embedding trả về ${embedding.length} chiều, nhưng bảng cần 768. Dừng lại.`);
      process.exit(1);
    }
    const { error } = await db
      .from('knowledge_chunks')
      .insert({ content, source_title: title, source_url: url || null, embedding });
    if (error) throw error;
    ok++;
    process.stdout.write('.');
  } catch (e) {
    console.error('\nLỗi ở một đoạn:', e.message || e);
  }
  await new Promise((r) => setTimeout(r, 700)); // tránh vượt giới hạn gói miễn phí
}
console.log(`\nXong: ${ok}/${chunks.length} đoạn.`);
