// Cách dùng:
//   node test-extra.js image <duong-dan-anh> ["câu hỏi tùy chọn"]
//   node test-extra.js schedule
//   node test-extra.js feedback <messageId> <1|-1>
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import fs from 'fs';
import path from 'path';
import { createClient } from '@supabase/supabase-js';

dotenv.config({ path: fileURLToPath(new URL('./.env', import.meta.url)), override: true });

const API = (process.env.TEST_API_URL || 'http://localhost:3000').replace(/\/+$/, '');
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);

const { data: login, error } = await supabase.auth.signInWithPassword({
  email: process.env.TEST_EMAIL,
  password: process.env.TEST_PASSWORD,
});
if (error) {
  console.error('Đăng nhập lỗi:', error.message);
  process.exit(1);
}
const headers = {
  'Content-Type': 'application/json',
  Authorization: `Bearer ${login.session.access_token}`,
};

async function streamChat(body) {
  const res = await fetch(`${API}/api/chat`, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) {
    console.error('Lỗi', res.status, await res.text());
    process.exit(1);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const events = buf.split('\n\n');
    buf = events.pop();
    for (const ev of events) {
      const payload = ev.split('\n').filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart()).join('\n');
      if (!payload) continue;
      const d = JSON.parse(payload);
      if (d.t) process.stdout.write(d.t);
      else console.log('\n[meta]', JSON.stringify(d));
    }
  }
  console.log('\n');
}

const [cmd, a, b] = process.argv.slice(2);

if (cmd === 'image') {
  if (!a) {
    console.error('Thiếu đường dẫn ảnh. Ví dụ: node test-extra.js image la-benh.jpg');
    process.exit(1);
  }
  const mimes = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
  const mimeType = mimes[path.extname(a).toLowerCase()];
  if (!mimeType) {
    console.error('Chỉ hỗ trợ ảnh .jpg, .jpeg, .png, .webp');
    process.exit(1);
  }
  const data = fs.readFileSync(a).toString('base64');
  if (data.length > 5_000_000) {
    console.error('Ảnh quá lớn (giới hạn khoảng 3,7 MB). Hãy chọn ảnh nhỏ hơn hoặc nén lại.');
    process.exit(1);
  }
  const message =
    b || 'Cây này bị sao? Hãy mô tả triệu chứng, nguyên nhân có thể, mức độ chắc chắn và cách xử lý.';
  await streamChat({ message, image: { mimeType, data }, lat: 21.0285, lon: 105.8542 });
} else if (cmd === 'schedule') {
  const { data: plants, error: e } = await supabase.from('plants').select('id,name').limit(1);
  if (e || !plants?.length) {
    console.error('Chưa có cây nào trong bảng plants (hoặc không đọc được):', e?.message || '');
    process.exit(1);
  }
  console.log('Tạo lịch cho cây:', plants[0].name);
  const res = await fetch(`${API}/api/schedule`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ plantId: plants[0].id, lat: 21.0285, lon: 105.8542 }),
  });
  const j = await res.json();
  if (!res.ok) {
    console.error('Lỗi', res.status, j);
    process.exit(1);
  }
  if (!Array.isArray(j.items)) {
    console.error('Response thiếu danh sách xem trước:', j);
    process.exit(1);
  }
  for (const item of j.items) console.log(`${item.date}  ${item.title}  ${item.activity}  ${item.note}`);
} else if (cmd === 'feedback') {
  const rating = Number(b);
  const res = await fetch(`${API}/api/feedback`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ messageId: a, rating, comment: 'test' }),
  });
  console.log(res.status, await res.json());
} else {
  console.log('Dùng: image <ảnh> | schedule | feedback <messageId> <1|-1>');
}
