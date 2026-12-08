#!/usr/bin/env node
/**
 * probe-hb-secfix-001.mjs — regression suite for bob-hb-secfix-001
 * (audit tessa-hb-security-001, findings F1-F7).
 *
 * Boots the compiled backend (dist/index.js) against a THROWAWAY SQLite
 * database in a temp dir, then drives the live HTTP surface:
 *   F1  invite ownership gates (GET + POST) + enum-safe bodies
 *   F2  /api/v1/familyshift route block 404s
 *   F3  /api/v1/connections/family/:id alias is self-only
 *   F4  POST /api/connections self-attachment blocked (owner consent only)
 *   F5  /api/connections/:id/role restricted to the row's own family member
 *       (regression target: the old inverted target-role 'admin' branch)
 *   F6  Stripe/RevenueCat dead surface 404s; native Play endpoints stay live
 *   F7  real JWT revocation: `tv` claim vs users.token_version, fail-closed
 *       for deleted accounts, legacy no-`tv` tokens still pass (v0) so the
 *       deploy logs nobody out
 *
 * Usage:  npm run build && node scripts/probe-hb-secfix-001.mjs
 * Exit 0 = all checks pass, 1 = any failure. No real credentials involved:
 * the JWT_SECRET here is a throwaway probe value, never a production one.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jwt = require('jsonwebtoken');
const Database = require('better-sqlite3');

const PORT = 3777;
const BASE = `http://127.0.0.1:${PORT}`;
const JWT_SECRET = 'secfix-probe-only-secret-2026-12-08';
const PASSWORD = 'Testpass123!';
const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'secfix-probe-'));
const dataDir = path.join(tmpDir, 'data');
fs.mkdirSync(dataDir, { recursive: true });

const child = spawn(process.execPath, ['dist/index.js'], {
  cwd: BACKEND_DIR,
  env: {
    ...process.env,
    PORT: String(PORT),
    JWT_SECRET,
    DATA_DIR: dataDir,
    // Mirror the production runtime (per the task card) while disabling the
    // self-hosted HTTPS redirect — locally there is no TLS terminator, the
    // same job the Railway proxy does in production.
    NODE_ENV: 'production',
    FORCE_HTTPS: 'false',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', () => {});
child.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));

let dbHandle;
const checks = [];
const record = (id, name, ok, detail = '') => {
  checks.push({ id, name, ok, detail: String(detail).slice(0, 220) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${name}${ok ? '' : ` — ${detail}`}`);
};

async function waitHealthy(tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await sleep(500);
  }
  return false;
}

function stopServer() {
  try {
    child.kill('SIGTERM');
  } catch { /* already gone */ }
}

async function api(method, urlPath, { token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers,
    body: body === undefined || method === 'GET' || method === 'HEAD'
      ? undefined
      : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch { /* non-JSON responses allowed (404 text, etc.) */ }
  return { status: res.status, json };
}

function signToken(payload) {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });
}

async function register(displayEmail, role) {
  const email = displayEmail.replace('@', `+${Date.now()}-${Math.random().toString(36).slice(2, 7)}@`);
  const { status, json } = await api('POST', '/api/v1/auth/register', {
    body: { email, password: PASSWORD, role },
  });
  if (status !== 201 || !json?.user?.id) {
    throw new Error(`register failed: ${status} ${JSON.stringify(json)}`);
  }
  return json.user.id;
}

async function main() {
  if (!(await waitHealthy())) {
    console.error('Server did not become healthy');
    record('C0', 'server health', false, 'no /health response');
    stopServer();
    process.exit(1);
  }
  record('C0', 'server health', true);

  const seniorA = await register('secfix-senior-a@probe.invalid', 'senior');
  const familyF1 = await register('secfix-family-f1@probe.invalid', 'family');
  const familyF2 = await register('secfix-family-f2@probe.invalid', 'family');
  const tA = () => signToken({ id: seniorA, email: 'secfix-senior-a@probe.invalid', role: 'senior', tv: 0 });
  const tF1 = () => signToken({ id: familyF1, email: 'secfix-family-f1@probe.invalid', role: 'family', tv: 0 });
  const tF2 = () => signToken({ id: familyF2, email: 'secfix-family-f2@probe.invalid', role: 'family', tv: 0 });

  // ---- F1: invite ownership gates --------------------------------------
  const notConnectedRead = await api('GET', `/api/v1/invites/${seniorA}`, { token: tF1() });
  record(
    'C1',
    'F1 cross-user invite read blocked',
    notConnectedRead.status === 403 &&
      notConnectedRead.json?.error === 'No active invite code',
    JSON.stringify(notConnectedRead)
  );

  const phantomRead = await api('GET', '/api/v1/invites/does-not-exist-999', { token: tF1() });
  record(
    'C2',
    'F1 enum-safety: 403 body matches 404 body for non-owner probes',
    phantomRead.status === 403 &&
      phantomRead.json?.error === 'No active invite code' &&
      phantomRead.json?.error === notConnectedRead.json?.error,
    JSON.stringify(phantomRead)
  );

  const notConnectedRotate = await api('POST', '/api/v1/invites', {
    token: tF1(),
    body: { seniorId: seniorA },
  });
  record(
    'C3',
    'F1 cross-user invite rotate blocked',
    notConnectedRotate.status === 403 &&
      notConnectedRotate.json?.error === 'Failed to generate invite code',
    JSON.stringify(notConnectedRotate)
  );

  const ownerRead = await api('GET', `/api/v1/invites/${seniorA}`, { token: tA() });
  record(
    'C4',
    'F1 owner invite read still works (no legit regression)',
    ownerRead.status === 200 && typeof ownerRead.json?.code === 'string',
    JSON.stringify(ownerRead)
  );

  // ---- F5 setup: connect seniorA <-> F1 through the LEGIT redeem flow ----
  const redeem = await api('POST', '/api/v1/invites/redeem', {
    token: tF1(),
    body: { code: ownerRead.json.code, familyMemberId: familyF1 },
  });
  if (redeem.status !== 201) {
    record('C5', 'F1 redeem flow (probe setup)', false, JSON.stringify(redeem));
  }
  const connId = `${seniorA}-${familyF1}`;

  // ---- F5: role route inversion fix ------------------------------------
  const upgradeToAdmin = await api('POST', `/api/connections/${connId}/role`, {
    token: tF1(),
    body: { role: 'admin' },
  });
  record(
    'C6',
    'F5 legit family member can set own connection role',
    upgradeToAdmin.status === 200,
    JSON.stringify(upgradeToAdmin)
  );

  const thirdPartyRole = await api('POST', `/api/connections/${connId}/role`, {
    token: tF2(),
    body: { role: 'editor' },
  });
  // Pre-fix, this returned 200 whenever the TARGET row read 'admin' — the
  // row above was flipped to admin on purpose so this check bites.
  record(
    'C7',
    'F5 unrelated user (even against admin-role row) blocked',
    thirdPartyRole.status === 403 && thirdPartyRole.json?.error === 'Access denied',
    JSON.stringify(thirdPartyRole)
  );

  const seniorRoleAttempts = await api('POST', `/api/connections/${connId}/role`, {
    token: tA(),
    body: { role: 'editor' },
  });
  record(
    'C8',
    'F5 senior (non family_member_id) blocked',
    seniorRoleAttempts.status === 403 && seniorRoleAttempts.json?.error === 'Access denied',
    JSON.stringify(seniorRoleAttempts)
  );

  // ---- F4: POST /api/connections owner-consent only ---------------------
  const selfAttach = await api('POST', '/api/connections', {
    token: tF2(),
    body: { seniorId: seniorA, familyMemberId: familyF2, permissionLevel: 'full', role: 'admin' },
  });
  record(
    'C9',
    'F4 family self-attachment with body-set role blocked',
    selfAttach.status === 403 &&
      selfAttach.json?.error === 'Cannot create connection for another user',
    JSON.stringify(selfAttach)
  );

  // ---- F3: v1 connections alias self-only -------------------------------
  const aliasLeak = await api('GET', `/api/v1/connections/family/${familyF1}`, { token: tF2() });
  record(
    'C10',
    'F3 v1 alias cross-user leak blocked',
    aliasLeak.status === 403 && aliasLeak.json?.error === 'Access denied',
    JSON.stringify(aliasLeak)
  );

  // ---- F6: Stripe/RevenueCat dead surface + live Play endpoints ----------
  const deadRoutes = [];
  for (const [method, p] of [
    ['POST', '/api/v1/subscriptions/checkout'],
    ['GET', '/api/v1/subscriptions/checkout/sess_123'],
    ['POST', '/api/v1/subscriptions/webhook'],
    ['POST', '/api/v1/subscriptions/portal'],
    ['POST', '/api/v1/subscriptions/cancel'],
    ['GET', '/api/v1/revenuecat/status'],
    ['POST', '/api/v1/revenuecat/sync'],
  ]) {
    const r = await api(method, p, { token: tA(), body: {} });
    deadRoutes.push({ p, status: r.status });
  }
  record(
    'C11',
    'F6 Stripe/RevenueCat surface 404s (route files removed)',
    deadRoutes.every((d) => d.status === 404),
    JSON.stringify(deadRoutes.filter((d) => d.status !== 404))
  );

  const plans = await api('GET', '/api/v1/subscriptions/plans');
  const plansOk =
    plans.status === 200 &&
    plans.json?.success === true &&
    Array.isArray(plans.json?.plans) &&
    plans.json.plans.length === 3 &&
    plans.json.plans.every((p) => !('stripe_price_monthly' in p) && !('stripe_price_annual' in p));
  record('C12', 'F6 native Play surface stays live (/plans, no stripe fields)', plansOk, JSON.stringify(plans).slice(0, 200));

  const current = await api('GET', '/api/v1/subscriptions/current', { token: tA() });
  record(
    'C13',
    'F6 /current self-read stays live',
    current.status === 200 && current.json?.subscription?.tier === 'free',
    JSON.stringify(current)
  );

  // ---- F7: real token revocation ----------------------------------------
  const legacyToken = signToken({ id: seniorA, email: 'secfix-senior-a@probe.invalid', role: 'senior' });
  const legacyOk = await api('GET', '/api/v1/account', { token: legacyToken });
  record(
    'C14',
    'F7 legacy no-`tv` token still accepted (version 0 — no forced logouts)',
    legacyOk.status === 200,
    JSON.stringify(legacyOk)
  );

  const tvMatch = await api('GET', '/api/v1/account', { token: tA() });
  record('C15', 'F7 token with matching `tv` accepted', tvMatch.status === 200, JSON.stringify(tvMatch));

  // Bump the account's token version the way the reset flow does, then the
  // old token must die and the new-version token must live.
  dbHandle = new Database(path.join(dataDir, 'wellness.db'));
  dbHandle.prepare('UPDATE users SET token_version = 1 WHERE id = ?').run(seniorA);

  const staleTv = await api('GET', '/api/v1/account', { token: tA() });
  record(
    'C16',
    'F7 stale-`tv` token rejected with enum-safe 401',
    staleTv.status === 401 && staleTv.json?.success === false && staleTv.json?.error === 'Invalid token',
    JSON.stringify(staleTv)
  );

  const bumpedTv = await api('GET', '/api/v1/account', {
    token: signToken({ id: seniorA, email: 'secfix-senior-a@probe.invalid', role: 'senior', tv: 1 }),
  });
  record('C17', 'F7 token with bumped `tv` accepted after version bump', bumpedTv.status === 200, JSON.stringify(bumpedTv));

  const deletedAccountToken = signToken({
    id: 'user-deleted-account-000',
    email: 'dead@probe.invalid',
    role: 'senior',
    tv: 0,
  });
  const deadAcct = await api('GET', '/api/v1/account', { token: deletedAccountToken });
  record(
    'C18',
    'F7 fail-closed for nonexistent/deleted account (same 401 body)',
    deadAcct.status === 401 && deadAcct.json?.error === 'Invalid token',
    JSON.stringify(deadAcct)
  );

  // ---- F2: familyshift route block dead ----------------------------------
  const fsRoute = await api('GET', '/api/v1/familyshift/seniors', { token: tA() });
  record('C19', 'F2 /api/v1/familyshift/* 404s (route block removed)', fsRoute.status === 404, JSON.stringify(fsRoute));

  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  const summary = { passed, failed, total: checks.length, checks };
  fs.writeFileSync(
    path.join(tmpDir, 'probe-summary.json'),
    JSON.stringify(summary, null, 2)
  );
  console.log(`\n${passed}/${checks.length} checks passed${failed ? ` — ${failed} FAILED — dir ${tmpDir}` : ''}`);

  dbHandle?.close();
  stopServer();
  // Keep tmpDir on failure for post-mortem; remove when green.
  if (failed === 0) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error('Probe crashed:', err);
  stopServer();
  process.exit(1);
});
