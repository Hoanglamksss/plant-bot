// Cấp quyền Admin cho tài khoản Supabase Auth đã tồn tại.
// CHẠY TRÊN MÁY BẠN. KHÔNG commit file này cùng key, KHÔNG deploy lên Render/Vercel.
//
// Cách dùng (PowerShell, trong thư mục plant-bot có .env chứa SUPABASE_URL và SUPABASE_SECRET_KEY):
//   $env:ADMIN_EMAIL="admin@gmail.com"
//   node --env-file=.env create-admin.js
import { createClient } from '@supabase/supabase-js';

const { SUPABASE_URL, SUPABASE_SECRET_KEY, ADMIN_EMAIL } = process.env;

if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !ADMIN_EMAIL) {
  console.error('Thiếu biến: cần SUPABASE_URL, SUPABASE_SECRET_KEY, ADMIN_EMAIL');
  process.exit(1);
}

const admin = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

let found = null;
for (let page = 1; page <= 20 && !found; page++) {
  const { data: list, error: listErr } = await admin.auth.admin.listUsers({ page, perPage: 100 });
  if (listErr) {
    console.error('Không đọc được danh sách người dùng:', listErr.message);
    process.exit(1);
  }
  found = list.users.find((u) => u.email?.toLowerCase() === ADMIN_EMAIL.toLowerCase());
  if (list.users.length < 100) break;
}

if (!found) {
  console.error('Không tìm thấy tài khoản. Hãy đăng ký và xác minh email trước khi cấp Admin.');
  process.exit(1);
}

// Preserve existing metadata and credentials; only change the server-controlled role.
const { error: updateErr } = await admin.auth.admin.updateUserById(found.id, {
  app_metadata: { ...found.app_metadata, role: 'admin' },
});
if (updateErr) {
  console.error('Không cập nhật được:', updateErr.message);
  process.exit(1);
}
console.log('Đã cấp quyền Admin cho tài khoản:', found.email);
