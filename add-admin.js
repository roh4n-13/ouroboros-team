// add-admin.js — creates ONE admin account in TeamTask Premium.
// (Used for Rahul Sir, the second admin, 2026-12-09.)
// Run ONLY after schema.sql + migration 20261209_four_features.sql
// are applied in the project.
// Reads a JSON payload from STDIN (never put secrets in a file):
//   { "supabaseUrl": "https://<ref>.supabase.co",
//     "serviceRoleKey": "<service_role key>",
//     "anonKey": "<anon key>",
//     "admin": { "name": "Rahul Sir", "phone": "9879193957",
//                "password": "<password>" },
//     "rohan": { "phone": "9998851767", "password": "<Rohan's password>" } }
// Prints a summary with NO passwords. Exit 0 only if the admin Auth
// user + profile row exist and a sign-in as the new admin succeeds.
// Requires Node 18+ (global fetch). Run with NODE_USE_ENV_PROXY=1 so
// fetch uses the VM proxy.
//
// Why this script (and not the in-app Add member flow): the in-app
// flow only offers Member/Manager roles (Rohan's instruction). An
// admin is created here, or by the dashboard (Auth -> Users -> Add
// user, then the profile INSERT in the §10 template with role
// 'admin' and team_id NULL). The script and the dashboard path do
// exactly the same thing; use whichever is at hand.
//
// Safety: this script NEVER deletes or changes any existing user.
// It creates (or fetches, if already registered) exactly one Auth
// user and upserts exactly one profile row (role='admin',
// team_id=NULL). Re-running it is safe.
const readline = require('node:readline');

function phoneToEmail(phone) {
  const digits = String(phone).replace(/\D/g, '');
  const withCountry = digits.length === 10 ? '91' + digits : digits;
  return withCountry + '@teamtask.in';
}

async function main() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const cfg = JSON.parse(input);
  const { supabaseUrl, serviceRoleKey, anonKey, admin, rohan } = cfg;
  if (!supabaseUrl || !serviceRoleKey || !anonKey) {
    throw new Error('stdin JSON must contain supabaseUrl, serviceRoleKey, anonKey');
  }
  if (!admin || !admin.name || !admin.phone || !admin.password) {
    throw new Error('stdin JSON must contain admin {name, phone, password}');
  }
  if (!rohan || !rohan.phone || !rohan.password) {
    throw new Error('stdin JSON must contain rohan {phone, password} (signs the profile insert)');
  }
  const SR = {
    'apikey': serviceRoleKey,
    'Authorization': 'Bearer ' + serviceRoleKey,
    'Content-Type': 'application/json',
  };
  const fail = (msg) => { throw new Error(msg); };

  // 1. Create (or fetch) the admin Auth user.
  const email = phoneToEmail(admin.phone);
  let userId = null;
  let authState = '';
  const createRes = await fetch(supabaseUrl + '/auth/v1/admin/users', {
    method: 'POST',
    headers: SR,
    body: JSON.stringify({
      email,
      password: admin.password,
      email_confirm: true,
      user_metadata: { name: admin.name, phone: admin.phone },
    }),
  });
  if (createRes.ok) {
    const created = await createRes.json();
    userId = created.id;
    authState = 'created';
  } else {
    const body = await createRes.text();
    if (createRes.status === 422 && /already|registered|exists/i.test(body)) {
      const listRes = await fetch(supabaseUrl + '/auth/v1/admin/users?per_page=100', { headers: SR });
      if (!listRes.ok) fail('list users failed: ' + listRes.status);
      const list = await listRes.json();
      const found = (list.users || list).find((x) => x.email === email);
      if (!found) fail('user already registered but not found in list: ' + email);
      userId = found.id;
      authState = 'already-existed';
    } else {
      fail('create Auth user ' + email + ' failed: ' + createRes.status + ' ' + body.slice(0, 300));
    }
  }

  // 2. Sign in as Rohan (Admin) -> JWT (anon key as apikey).
  //    Rohan's profile must already exist (is_admin() must be true
  //    for the profile insert in step 3).
  const signRes = await fetch(supabaseUrl + '/auth/v1/token?grant_type=password', {
    method: 'POST',
    headers: { 'apikey': anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: phoneToEmail(rohan.phone), password: rohan.password }),
  });
  if (!signRes.ok) fail('Rohan sign-in failed: ' + signRes.status + ' ' + (await signRes.text()).slice(0, 300));
  const session = await signRes.json();
  const AJ = {
    'apikey': anonKey,
    'Authorization': 'Bearer ' + session.access_token,
    'Content-Type': 'application/json',
  };

  // 3. Upsert the admin profile row (role='admin', team_id NULL —
  //    an Admin sees all teams). Uses Rohan's JWT (is_admin() true).
  const profRes = await fetch(supabaseUrl + '/rest/v1/profiles', {
    method: 'POST',
    headers: { ...AJ, 'Prefer': 'resolution=merge-duplicates' },
    body: JSON.stringify({
      id: userId,
      name: admin.name,
      phone: String(admin.phone).replace(/\D/g, '').slice(-10),
      role: 'admin',
      team_id: null,
    }),
  });
  if (!profRes.ok) fail('profile upsert failed: ' + profRes.status + ' ' + (await profRes.text()).slice(0, 300));

  // 4. Verify: the profile reads back as admin, and the new admin
  //    can sign in with the supplied password.
  const verifyRes = await fetch(
    supabaseUrl + '/rest/v1/profiles?id=eq.' + userId + '&select=id,name,phone,role,team_id',
    { headers: SR },
  );
  if (!verifyRes.ok) fail('profile verify failed: ' + verifyRes.status);
  const rows = await verifyRes.json();
  if (!rows.length || rows[0].role !== 'admin') fail('profile did not read back as admin');
  const loginRes = await fetch(supabaseUrl + '/auth/v1/token?grant_type=password', {
    method: 'POST',
    headers: { 'apikey': anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: admin.password }),
  });
  if (!loginRes.ok) fail('new admin sign-in failed: ' + loginRes.status + ' ' + (await loginRes.text()).slice(0, 300));

  console.log('ADMIN: ' + admin.name + ' | ' + String(admin.phone).replace(/\D/g, '').slice(-10) + ' | role=admin | team=- | auth=' + authState);
  console.log('PROFILE: id=' + userId + ' role=admin team_id=null');
  console.log('SIGN-IN AS NEW ADMIN: OK');
  console.log('ADD-ADMIN DONE');
}

main().catch((e) => { console.error('ADD-ADMIN FAILED:', e.message); process.exit(1); });
