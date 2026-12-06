import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
dotenv.config({ path: fileURLToPath(new URL('./.env', import.meta.url)), override: true });
import { createClient } from '@supabase/supabase-js';

const API = (process.env.TEST_API_URL || 'http://localhost:3000').replace(/\/+$/, '');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
const { data, error } = await supabase.auth.signInWithPassword({
  email: process.env.TEST_EMAIL,
  password: process.env.TEST_PASSWORD,
});
if (error) {
  console.error('Đăng nhập lỗi:', error.message);
  process.exit(1);
}
console.log('Đăng nhập OK\n');

const message = process.argv[2] || 'Lá cây cà chua nhà mình bị vàng, tại sao vậy?';
const conversationId = process.argv[3]; // tùy chọn: truyền id để hỏi tiếp trong cùng hội thoại

const res = await fetch(`${API}/api/chat`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${data.session.access_token}`,
  },
  // lat/lon ở đây là Hà Nội, đổi lại nếu cần
  body: JSON.stringify({ message, conversationId, lat: 21.0285, lon: 105.8542 }),
});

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
