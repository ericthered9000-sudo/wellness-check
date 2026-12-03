/**
 * FCM push sender (bob-hb-fcm-001; extended by bob-hb-checkin-001).
 *
 * Sends alert notifications over Firebase Cloud Messaging v1: family devices
 * receive SOS/pattern alerts plus senior check-ins (sos_alert / emergency /
 * fall / no_movement / checkin), and the senior's own devices receive a direct
 * push when a family member requests a check-in (checkin_request — the only
 * push-to-senior path).
 *
 * Credentials: the Firebase service account JSON is delivered base64-encoded
 * via FCM_SERVICE_ACCOUNT_B64. The encoded value and all fields derived from
 * it (private key, access tokens) are NEVER logged or serialized here.
 *
 * Failure policy: every function is fire-and-forget safe — a missing config,
 * network failure, or FCM rejection is logged and swallowed. Push delivery
 * must never break the activity write or the HTTP response that triggered it.
 */

import crypto from 'crypto';
import * as betterSqlite3 from 'better-sqlite3';
import { logger } from './utils/logger';

/** Activity event types that trigger a family push. SOS = sos_alert/emergency, pattern = fall/no_movement, checkin = senior check-in. */
export const FCM_PUSH_EVENT_TYPES: Set<string> = new Set([
  'sos_alert',
  'emergency',
  'fall',
  'no_movement',
  'checkin',
]);

const ACCESS_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_SEND_URL = 'https://fcm.googleapis.com/v1/projects/homebeacon-app/messages:send';
const FIREBASE_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

interface ServiceAccount {
  client_email: string;
  private_key: string;
  project_id: string;
}

let cachedAccount: ServiceAccount | null | undefined;
let cachedToken: { value: string; expiresAtMs: number } | null = null;

/** Decode the base64 service account. Memoized; undefined = env not set. Never logs contents. */
function getServiceAccount(): ServiceAccount | null {
  if (cachedAccount !== undefined) return cachedAccount;
  cachedAccount = null;
  const encoded = process.env.FCM_SERVICE_ACCOUNT_B64;
  if (!encoded) {
    logger.warn('FCM_SERVICE_ACCOUNT_B64 not set — FCM pushes are disabled');
    return null;
  }
  try {
    const decoded = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as ServiceAccount;
    if (!decoded.client_email || !decoded.private_key || !decoded.project_id) {
      logger.error('FCM service account payload incomplete — FCM pushes are disabled');
      return null;
    }
    cachedAccount = decoded;
  } catch (err) {
    logger.error('FCM service account decode failed — FCM pushes are disabled', err);
  }
  return cachedAccount;
}

function base64url(input: Buffer): string {
  return input.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/** Exchange the service-account JWT for a short-lived OAuth2 access token (cached until expiry - 60s). */
async function getAccessToken(): Promise<string | null> {
  const account = getServiceAccount();
  if (!account) return null;
  if (cachedToken && Date.now() < cachedToken.expiresAtMs) return cachedToken.value;

  const header = base64url(Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const now = Math.floor(Date.now() / 1000);
  const claim = base64url(
    Buffer.from(
      JSON.stringify({
        iss: account.client_email,
        scope: FIREBASE_SCOPE,
        aud: ACCESS_TOKEN_URL,
        iat: now,
        exp: now + 3600,
      }),
    ),
  );
  let signature: string;
  try {
    signature = base64url(
      crypto.createSign('RSA-SHA256').update(`${header}.${claim}`).sign(account.private_key),
    );
  } catch (err) {
    logger.error('FCM JWT signing failed (check service account private key)', err);
    return null;
  }

  try {
    const res = await fetch(ACCESS_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${header}.${claim}.${signature}`,
      }),
    });
    if (!res.ok) {
      logger.error(`FCM OAuth token exchange failed with status ${res.status}`);
      return null;
    }
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      logger.error('FCM OAuth token exchange returned no access_token');
      return null;
    }
    cachedToken = {
      value: data.access_token,
      expiresAtMs: Date.now() + Math.max((data.expires_in ?? 3600) - 60, 60) * 1000,
    };
    return cachedToken.value;
  } catch (err) {
    logger.error('FCM OAuth token exchange network error', err);
    return null;
  }
}

/** True when a token can never deliver again and its device_tokens row should be dropped. */
function isPermanentTokenRejection(status: number, payload: any): boolean {
  const statusName = payload?.error?.status || payload?.error?.message || '';
  if (status === 404 || status === 410) return true;
  if (status === 403) return /UNREGISTERED/i.test(statusName);
  return false;
}

/** Human-readable title/body per event type. */
function buildNotificationContent(
  eventType: string,
  seniorName: string | null,
  value: any,
  hours?: number,
): { title: string; body: string } {
  const name = seniorName && seniorName.trim() ? seniorName.trim() : 'Your family member';
  switch (eventType) {
    case 'fall':
      return {
        title: 'Fall detected',
        body: `${name} may have fallen. Please check on them right away.`,
      };
    case 'no_movement': {
      const hoursText =
        typeof hours === 'number' && hours > 0 ? ` for ${hours.toFixed(1)} hours` : '';
      return {
        title: 'No movement detected',
        body: `${name} has not moved${hoursText}. Please check in.`,
      };
    }
    case 'checkin': {
      const checkinMessage = typeof value?.message === 'string' ? value.message.trim() : '';
      return {
        title: 'Check-in received',
        body: checkinMessage
          ? `${name} checked in: "${checkinMessage}"`
          : `${name} checked in. All is well.`,
      };
    }
    default: {
      const isNineOneOne =
        eventType === 'emergency' &&
        typeof value?.action === 'string' &&
        value.action.toLowerCase().includes('911');
      const body = isNineOneOne
        ? `${name} placed a 911 call — Emergency SOS alert sent.`
        : `${name} pressed the SOS button. Please respond.`;
      return { title: 'Emergency SOS', body };
    }
  }
}

/**
 * Deliver one FCM message to each of the given tokens, dropping any token the
 * FCM API permanently rejects (stale/rotated device). Never throws.
 */
async function deliverToTokens(
  db: betterSqlite3.Database,
  tokens: Array<{ id: string; fcm_token: string }>,
  accessToken: string,
  label: string,
  title: string,
  body: string,
  data: { event_type: string; senior_id: string; ts: string },
): Promise<{ attempted: number; sent: number; invalidated: number }> {
  const result = { attempted: 0, sent: 0, invalidated: 0 };
  const deleteToken = db.prepare('DELETE FROM device_tokens WHERE id = ?');

  for (const row of tokens) {
    result.attempted += 1;
    try {
      const res = await fetch(FCM_SEND_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token: row.fcm_token,
            notification: { title, body },
            data: { ...data },
            // FCM v1: channel must ride android.notification.channel_id (bare
            // android.channelId is rejected with 400 INVALID_ARGUMENT; dry-run
            // gate proved channel_id parses, bogus fields still 400).
            android: { priority: 'HIGH', notification: { channel_id: 'alerts' } },
          },
        }),
      });
      const payload = await res.json().catch(() => null);
      if (res.ok) {
        result.sent += 1;
      } else if (isPermanentTokenRejection(res.status, payload)) {
        // Stale/rotated device token — drop it so future sends skip it.
        deleteToken.run(row.id);
        result.invalidated += 1;
      } else {
        logger.error(`FCM send rejected with status ${res.status} (${label})`);
      }
    } catch (err) {
      logger.error(`FCM send network error (${label})`, err);
    }
  }
  return result;
}

/**
 * Push an alert to every registered family device of a senior.
 * Never throws; never fails the caller's request. Returns delivery counters.
 */
export async function pushAlertToFamilyDevices(
  db: betterSqlite3.Database,
  seniorId: string,
  eventType: string,
  value?: any,
): Promise<{ attempted: number; sent: number; invalidated: number }> {
  const attempted = { attempted: 0, sent: 0, invalidated: 0 };
  try {
    const account = getServiceAccount();
    if (!account) return attempted;

    const accessToken = await getAccessToken();
    if (!accessToken) return attempted;

    const seniorName = (
      db.prepare('SELECT display_name FROM users WHERE id = ?').get(seniorId) as
        | { display_name?: string }
        | undefined
    )?.display_name ?? null;

    const familyMembers = db
      .prepare('SELECT family_member_id FROM family_connections WHERE senior_id = ?')
      .all(seniorId) as Array<{ family_member_id: string }>;
    if (familyMembers.length === 0) return attempted;

    const familyIds = familyMembers.map((m) => m.family_member_id);
    const placeholders = familyIds.map(() => '?').join(',');
    const tokens = db
      .prepare(`SELECT id, fcm_token FROM device_tokens WHERE user_id IN (${placeholders})`)
      .all(...familyIds) as Array<{ id: string; fcm_token: string }>;
    if (tokens.length === 0) return attempted;

    const noMovementHours =
      eventType === 'no_movement' && typeof value?.hours === 'number' ? value.hours : undefined;
    const { title, body } = buildNotificationContent(eventType, seniorName, value, noMovementHours);

    const counters = await deliverToTokens(
      db,
      tokens,
      accessToken,
      `event ${eventType}`,
      title,
      body,
      {
        event_type: eventType,
        senior_id: seniorId,
        ts: new Date().toISOString(),
      },
    );
    logger.info(
      `FCM push for ${eventType}: attempted=${counters.attempted} sent=${counters.sent} invalidated=${counters.invalidated}`,
    );
    return counters;
  } catch (err) {
    logger.error(`FCM push for ${eventType} failed`, err);
    return attempted;
  }
}

/**
 * Push a family check-in request to the senior's OWN registered device tokens
 * (bob-hb-checkin-001 RC2 Wall 1: the only push-to-senior path). Same
 * fire-and-forget policy; never throws; returns delivery counters.
 */
export async function pushCheckInRequestToSeniorDevices(
  db: betterSqlite3.Database,
  seniorId: string,
  requestedByName?: string | null,
  message?: string,
): Promise<{ attempted: number; sent: number; invalidated: number }> {
  const empty = { attempted: 0, sent: 0, invalidated: 0 };
  try {
    const account = getServiceAccount();
    if (!account) return empty;

    const accessToken = await getAccessToken();
    if (!accessToken) return empty;

    const tokens = db
      .prepare('SELECT id, fcm_token FROM device_tokens WHERE user_id = ?')
      .all(seniorId) as Array<{ id: string; fcm_token: string }>;
    if (tokens.length === 0) {
      logger.info(
        `FCM push for checkin_request (to senior) [senior=${seniorId}]: no registered senior devices`,
      );
      return empty;
    }

    const name =
      requestedByName && requestedByName.trim() ? requestedByName.trim() : 'A family member';
    const trimmedMessage = typeof message === 'string' ? message.trim() : '';
    const body = trimmedMessage
      ? `${name} is asking you to check in: "${trimmedMessage}"`
      : `${name} is asking you to check in. Tap to respond.`;

    const counters = await deliverToTokens(
      db,
      tokens,
      accessToken,
      'event checkin_request (to senior)',
      'Check-in request',
      body,
      {
        event_type: 'checkin_request',
        senior_id: seniorId,
        ts: new Date().toISOString(),
      },
    );
    logger.info(
      `FCM push for checkin_request (to senior) [senior=${seniorId}]: attempted=${counters.attempted} sent=${counters.sent} invalidated=${counters.invalidated}`,
    );
    return counters;
  } catch (err) {
    logger.error(
      `FCM push for checkin_request (to senior) [senior=${seniorId}] failed`,
      err,
    );
    return empty;
  }
}

/**
 * Operator probe: send one message to a given (dummy) token and surface the
 * FCM API classification WITHOUT any service-account material in the result.
 * Used to prove SA auth works (expect an FCM API-level NOT_FOUND/INVALID_ARGUMENT
 * class response, never an OAuth 401/403).
 */
export async function _fcm_probeSend(
  testToken: string,
): Promise<{ status: number; apiStatus?: string; ok: boolean }> {
  const accessToken = await getAccessToken();
  if (!accessToken) return { status: 0, ok: false };
  const res = await fetch(FCM_SEND_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: {
        token: testToken,
        notification: { title: 'probe', body: 'probe' },
        android: { priority: 'HIGH' },
      },
    }),
  });
  const payload: any = await res.json().catch(() => null);
  logger.warn(`FCM probe result: status=${res.status}`);
  return {
    status: res.status,
    apiStatus: payload?.error?.status,
    ok: res.ok,
  };
}
