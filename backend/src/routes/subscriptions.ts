import { Router, Request, Response } from 'express';
import { google, type androidpublisher_v3 } from 'googleapis';
import { logger } from '../utils/logger';
import { authMiddleware } from '../middleware/auth';
import { AuthRequest } from '../types/auth';
import * as betterSqlite3 from 'better-sqlite3';

const router = Router();

// Lazy-initialized Google Play Android Publisher client (env-injected credentials).
let playPublisher: androidpublisher_v3.Androidpublisher | null = null;

function loadServiceAccountCredentials(): Record<string, unknown> {
  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    try {
      return JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
    } catch (e) {
      throw new Error('Invalid GOOGLE_SERVICE_ACCOUNT_JSON: not valid JSON');
    }
  }

  if (process.env.GOOGLE_SERVICE_ACCOUNT_B64) {
    try {
      const json = Buffer.from(process.env.GOOGLE_SERVICE_ACCOUNT_B64, 'base64').toString('utf8');
      return JSON.parse(json);
    } catch (e) {
      throw new Error('Invalid GOOGLE_SERVICE_ACCOUNT_B64: not valid base64 JSON');
    }
  }

  throw new Error(
    'Google Play service account not configured. Set GOOGLE_SERVICE_ACCOUNT_B64 or GOOGLE_SERVICE_ACCOUNT_JSON.'
  );
}

function getPlayPublisher(): androidpublisher_v3.Androidpublisher {
  if (playPublisher) {
    return playPublisher;
  }

  const credentials = loadServiceAccountCredentials();
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/androidpublisher'],
  });

  playPublisher = google.androidpublisher({ version: 'v3', auth });
  return playPublisher;
}

function isEntitled(purchase: androidpublisher_v3.Schema$SubscriptionPurchase): boolean {
  // v3 purchases.subscriptions.get uses paymentState:
  // 0=pending, 1=payment received (active), 2=free trial, 3=pending deferred.
  const paymentState = purchase.paymentState;
  const autoRenewing = purchase.autoRenewing;
  const expiryTimeMillis = purchase.expiryTimeMillis ? parseInt(purchase.expiryTimeMillis, 10) : 0;

  if (expiryTimeMillis <= Date.now()) {
    return false;
  }

  if (autoRenewing !== true) {
    return false;
  }

  return paymentState === 1 || paymentState === 2;
}

function playStatus(purchase: androidpublisher_v3.Schema$SubscriptionPurchase): 'active' | 'trialing' {
  return purchase.paymentState === 2 ? 'trialing' : 'active';
}

// Subscription tiers configuration. NATIVE GOOGLE PLAY BILLING ONLY —
// tessa-hb-security-001 (F6) removed the Stripe surface (checkout, portal,
// cancel, webhook, /checkout/:sessionId and the Stripe client) per the
// 2026-06 billing policy. Prices are informational cents amounts; purchases
// flow exclusively through the Play Developer API verify endpoint below.
export const TIERS = {
  free: {
    name: 'Free',
    price_monthly: 0,
    price_annual: 0,
    max_seniors: 1,
    max_family_members: 1,
    features: ['basic_wellness', 'daily_score', 'email_support'],
  },
  family: {
    name: 'Family',
    price_monthly: 999, // $9.99 in cents
    price_annual: 9900,  // $99/year in cents
    max_seniors: 2,
    max_family_members: 5,
    features: ['basic_wellness', 'daily_score', 'pattern_detection', 'realtime_alerts', 'priority_support', 'privacy_dashboard'],
  },
  premium: {
    name: 'Premium',
    price_monthly: 1499, // $14.99 in cents
    price_annual: 14900,  // $149/year in cents
    max_seniors: -1, // unlimited
    max_family_members: -1, // unlimited
    features: ['basic_wellness', 'daily_score', 'pattern_detection', 'realtime_alerts', 'priority_support', 'privacy_dashboard', 'health_integration', 'smartwatch_support', 'advanced_analytics', 'custom_alerts'],
  }
};

export default (db: betterSqlite3.Database) => {
  // Get subscription plans
  router.get('/plans', (req: Request, res: Response) => {
    res.json({
      success: true,
      plans: Object.keys(TIERS).map(key => ({
        id: key,
        ...TIERS[key as keyof typeof TIERS],
        price_monthly_display: TIERS[key as keyof typeof TIERS].price_monthly / 100,
        price_annual_display: TIERS[key as keyof typeof TIERS].price_annual / 100,
      }))
    });
  });

  // Verify a Google Play purchase with the Play Developer API.
  // Expected payload: { productId, purchaseToken, packageName? }
  router.post('/verify', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({ success: false, error: 'Authentication required' });
      }

      const { productId, purchaseToken, packageName } = req.body;

      if (!purchaseToken || typeof purchaseToken !== 'string') {
        return res.status(422).json({
          success: false,
          error: 'purchaseToken is required for server-side verification'
        });
      }

      if (!productId || typeof productId !== 'string') {
        return res.status(400).json({ success: false, error: 'productId is required' });
      }

      const rawProductId = productId.toLowerCase();
      let tier: keyof typeof TIERS = 'free';
      let billingCycle: 'monthly' | 'annual' = 'monthly';

      if (rawProductId.includes('premium')) {
        tier = 'premium';
      } else if (rawProductId.includes('family')) {
        tier = 'family';
      }

      if (rawProductId.includes('annual')) {
        billingCycle = 'annual';
      } else if (rawProductId.includes('monthly')) {
        billingCycle = 'monthly';
      }

      const verifiedPackageName = typeof packageName === 'string' && packageName.trim()
        ? packageName.trim()
        : 'com.homebeacon.app';

      const publisher = getPlayPublisher();
      const response = await publisher.purchases.subscriptions.get({
        packageName: verifiedPackageName,
        subscriptionId: productId,
        token: purchaseToken,
      });
      const purchase = response.data;

      if (!isEntitled(purchase)) {
        logger.warn('Google Play purchase not entitled', {
          userId: req.user.id,
          productId,
          packageName: verifiedPackageName,
          paymentState: purchase.paymentState,
          autoRenewing: purchase.autoRenewing,
          expiryTimeMillis: purchase.expiryTimeMillis,
        });
        return res.status(400).json({
          success: false,
          error: 'Purchase is not active or in a valid trial'
        });
      }

      const status = playStatus(purchase);
      const expiryTime = purchase.expiryTimeMillis
        ? new Date(parseInt(purchase.expiryTimeMillis, 10)).toISOString()
        : null;

      const offerInfo = JSON.stringify({
        paymentState: purchase.paymentState,
        autoRenewing: purchase.autoRenewing,
        expiryTimeMillis: purchase.expiryTimeMillis,
        priceCurrencyCode: purchase.priceCurrencyCode,
        priceAmountMicros: purchase.priceAmountMicros,
        countryCode: purchase.countryCode,
        orderId: purchase.orderId,
        startTimeMillis: purchase.startTimeMillis,
      });

      const existingSub = db.prepare(`
        SELECT id FROM subscriptions WHERE user_id = ?
      `).get(req.user.id);

      if (existingSub) {
        db.prepare(`
          UPDATE subscriptions
          SET tier = ?, billing_cycle = ?, status = ?, product_id = ?, purchase_token = ?,
              package_name = ?, current_period_end = ?, verified_at = datetime('now'),
              payment_state = ?, subscription_state = ?, offer_info = ?, updated_at = datetime('now')
          WHERE user_id = ?
        `).run(
          tier,
          billingCycle,
          status,
          productId,
          purchaseToken,
          verifiedPackageName,
          expiryTime,
          purchase.paymentState ?? null,
          null,
          offerInfo,
          req.user.id
        );
      } else {
        const subId = `sub_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        db.prepare(`
          INSERT INTO subscriptions (
            id, user_id, tier, billing_cycle, status, product_id, purchase_token, package_name,
            current_period_end, verified_at, payment_state, subscription_state, offer_info, created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?, datetime('now'))
        `).run(
          subId, req.user.id, tier, billingCycle, status, productId, purchaseToken,
          verifiedPackageName, expiryTime, purchase.paymentState ?? null, null, offerInfo
        );
      }

      logger.info(`Google Play subscription verified for user ${req.user.id}: ${tier} (${billingCycle}) ${status}`, {
        productId,
        packageName: verifiedPackageName,
        paymentState: purchase.paymentState,
      });
      res.json({ success: true, tier, billingCycle });
    } catch (error: any) {
      logger.error('Google Play subscription verification error:', {
        error: error?.message || error,
        stack: error?.stack,
      });
      res.status(500).json({ success: false, error: 'Verification failed' });
    }
  });

  // Get user's current subscription
  router.get('/current', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({ success: false, error: 'Authentication required' });
      }

      const subscription = db.prepare(`
        SELECT * FROM subscriptions WHERE user_id = ? AND status IN ('active', 'trialing')
      `).get(req.user.id) as any;

      if (!subscription) {
        // Return free tier
        return res.json({
          success: true,
          subscription: {
            tier: 'free',
            status: 'active',
            max_seniors: 1,
            max_family_members: 1,
            features: TIERS.free.features
          }
        });
      }

      res.json({
        success: true,
        subscription: {
          id: subscription.id,
          tier: subscription.tier,
          status: subscription.status,
          billing_cycle: subscription.billing_cycle,
          current_period_end: subscription.current_period_end,
          cancel_at_period_end: subscription.cancel_at_period_end,
          max_seniors: TIERS[subscription.tier as keyof typeof TIERS]?.max_seniors || 1,
          max_family_members: TIERS[subscription.tier as keyof typeof TIERS]?.max_family_members || 1,
          features: TIERS[subscription.tier as keyof typeof TIERS]?.features || TIERS.free.features
        }
      });
    } catch (error) {
      logger.error('Get subscription error:', error);
      res.status(500).json({ success: false, error: 'Failed to get subscription' });
    }
  });

  // Check if user can add more seniors
  router.get('/can-add-senior', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({ success: false, error: 'Authentication required' });
      }

      const subscription = db.prepare(`
        SELECT * FROM subscriptions WHERE user_id = ? AND status IN ('active', 'trialing')
      `).get(req.user.id) as any;

      const tier = subscription?.tier || 'free';
      const tierConfig = TIERS[tier as keyof typeof TIERS];

      // Count current seniors for this user
      const seniors = db.prepare(`
        SELECT COUNT(*) as count FROM family_connections WHERE family_member_id = ?
      `).get(req.user.id) as { count: number };

      const canAdd = tierConfig.max_seniors === -1 || seniors.count < tierConfig.max_seniors;

      res.json({
        success: true,
        canAdd,
        current: seniors.count,
        max: tierConfig.max_seniors === -1 ? 'unlimited' : tierConfig.max_seniors
      });
    } catch (error) {
      logger.error('Check senior limit error:', error);
      res.status(500).json({ success: false, error: 'Failed to check limit' });
    }
  });

  // Check if user can add more family members
  router.get('/can-add-family', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({ success: false, error: 'Authentication required' });
      }

      // Get senior profile
      const seniorProfile = db.prepare(`
        SELECT user_id FROM senior_profiles WHERE user_id = ?
      `).get(req.user.id);

      if (!seniorProfile) {
        return res.status(400).json({ success: false, error: 'Only seniors can add family members' });
      }

      const subscription = db.prepare(`
        SELECT * FROM subscriptions WHERE user_id = ? AND status IN ('active', 'trialing')
      `).get(req.user.id) as any;

      const tier = subscription?.tier || 'free';
      const tierConfig = TIERS[tier as keyof typeof TIERS];

      // Count current family members for this senior
      const family = db.prepare(`
        SELECT COUNT(*) as count FROM family_connections WHERE senior_id = ?
      `).get(req.user.id) as { count: number };

      const canAdd = tierConfig.max_family_members === -1 || family.count < tierConfig.max_family_members;

      res.json({
        success: true,
        canAdd,
        current: family.count,
        max: tierConfig.max_family_members === -1 ? 'unlimited' : tierConfig.max_family_members
      });
    } catch (error) {
      logger.error('Check family limit error:', error);
      res.status(500).json({ success: false, error: 'Failed to check limit' });
    }
  });

  return router;
};
