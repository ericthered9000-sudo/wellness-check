import express from 'express';
import { logger } from '../utils/logger';
import { inviteLimiter } from '../middleware/rateLimit';
import { authMiddleware } from '../middleware/auth';
import { AuthRequest } from '../types/auth';

const router = express.Router();

router.use(authMiddleware);

// Generate 8-character alphanumeric invite code (e.g., HB-X7K9M2P4)
function generateInviteCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // No I, O, 0, 1 to avoid confusion
  let code = '';
  for (let i = 0; i < 8; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return `HB-${code}`;
}

export default (db: any) => {
  // tessa-hb-security-001 (F1): the code-bearing endpoints leaked any senior's
  // active invite code to any authenticated user. Gate both: the requester
  // must be the senior themself or an actively connected family member.
  const authorizedForSenior = (requesterId: string, seniorId: string): boolean =>
    requesterId === seniorId ||
    db.prepare(
      'SELECT 1 FROM family_connections WHERE senior_id = ? AND family_member_id = ? LIMIT 1'
    ).get(seniorId, requesterId) !== undefined;

  // Create invite_codes table if not exists
  db.exec(`
    CREATE TABLE IF NOT EXISTS invite_codes (
      id TEXT PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      senior_id TEXT NOT NULL,
      used INTEGER DEFAULT 0,
      expires_at DATETIME NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (senior_id) REFERENCES users(id)
    );
    
    CREATE INDEX IF NOT EXISTS idx_invite_codes_code ON invite_codes(code);
    CREATE INDEX IF NOT EXISTS idx_invite_codes_senior ON invite_codes(senior_id);
  `);

  // POST /api/invites - Generate new invite code for senior
  router.post('/', (req: AuthRequest, res) => {
    const { seniorId } = req.body;
    
    if (!seniorId) {
      return res.status(400).json({ error: 'seniorId required' });
    }
    
    // tessa-hb-security-001 (F1): ownership gate. The 403 reuses this route's
    // generic 500 body so an unauthorized probe is not an enumeration oracle.
    if (!req.user || !authorizedForSenior(req.user.id, seniorId)) {
      return res.status(403).json({ error: 'Failed to generate invite code' });
    }
    
    const code = generateInviteCode();
    const id = `invite-${seniorId}-${code}`;
    
    // Expires in 7 days
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);
    
    try {
      // Invalidate any existing codes for this senior
      db.prepare('UPDATE invite_codes SET used = 1 WHERE senior_id = ?').run(seniorId);
      
      // Create new code
      const stmt = db.prepare(
        'INSERT INTO invite_codes (id, code, senior_id, used, expires_at) VALUES (?, ?, ?, ?, ?)'
      );
      stmt.run(id, code, seniorId, 0, expiresAt.toISOString());
      
      res.status(201).json({ 
        id, 
        code, 
        seniorId, 
        expiresAt: expiresAt.toISOString() 
      });
    } catch (error: any) {
      logger.error('Failed to create invite code:', error);
      res.status(500).json({ error: 'Failed to generate invite code' });
    }
  });

  // POST /api/invites/redeem - Family member redeems code - with rate limiting
  router.post('/redeem', inviteLimiter, (req, res) => {
    const { code, familyMemberId } = req.body;
    
    if (!code || !familyMemberId) {
      return res.status(400).json({ error: 'Missing required fields: code, familyMemberId' });
    }

    // GAP3 (bob-hb-multihome-001): mirror POST /api/connections (index.ts ~1074) —
    // the authenticated user must be the redeeming family member. Generic error
    // body to keep the response indistinguishable from other redeem failures.
    if ((req as any).user && (req as any).user.id !== familyMemberId) {
      return res.status(403).json({ error: 'Connection failed' });
    }

    try {
      // Find the invite code
      const invite = db.prepare('SELECT * FROM invite_codes WHERE code = ?').get(code) as any;
      
      if (!invite) {
        return res.status(404).json({ error: 'Connection failed' }); // Generic
      }
      
      if (invite.used) {
        return res.status(409).json({ error: 'Connection failed' }); // Generic
      }
      
      if (new Date(invite.expires_at) < new Date()) {
        return res.status(410).json({ error: 'Connection failed' }); // Generic
      }

      // GAP3 (bob-hb-multihome-001): enforce the same per-senior tier cap as
      // POST /api/connections (index.ts ~1082-1111) before consuming the code —
      // a rejected redeem must not burn the invite.
      const subscription = db.prepare(`
        SELECT tier FROM subscriptions WHERE user_id = ? AND status = 'active'
      `).get(invite.senior_id) as any;

      const tier = subscription?.tier || 'free';
      const tierLimits: Record<string, number> = {
        free: 1,
        family: 5,
        premium: 999999 // unlimited
      };

      const maxFamilyMembers = tierLimits[tier] || 1;

      const currentCount = db.prepare(`
        SELECT COUNT(*) as count FROM family_connections WHERE senior_id = ?
      `).get(invite.senior_id) as { count: number };

      if (currentCount.count >= maxFamilyMembers) {
        return res.status(403).json({
          error: 'Subscription limit reached',
          message: `Your ${tier} plan allows ${maxFamilyMembers} family member${maxFamilyMembers === 1 ? '' : 's'}. Upgrade to add more.`,
          current: currentCount.count,
          max: maxFamilyMembers,
          tier: tier
        });
      }

      // Mark code as used
      db.prepare('UPDATE invite_codes SET used = 1 WHERE id = ?').run(invite.id);
      
      // Create family connection
      const seniorId = invite.senior_id;
      const connectionId = `${seniorId}-${familyMemberId}`;
      const stmt = db.prepare(
        'INSERT INTO family_connections (id, senior_id, family_member_id, permission_level, role) VALUES (?, ?, ?, ?, ?)'
      );
      stmt.run(connectionId, seniorId, familyMemberId, 'view', 'viewer');
      
      res.status(201).json({ 
        message: 'Connected successfully',
        seniorId: invite.senior_id,
        familyMemberId 
      });
    } catch (error: any) {
      logger.error('Failed to redeem invite code:', error);
      res.status(500).json({ error: 'Connection failed' });
    }
  });

  // GET /api/invites/:seniorId - Get active invite code for senior
  router.get('/:seniorId', (req: AuthRequest, res) => {
    const { seniorId } = req.params;
    
    // tessa-hb-security-001 (F1): ownership gate. 403 reuses this route's
    // exact 404 body (enum-safe: an unauthorized read looks like "no code").
    if (!req.user || !authorizedForSenior(req.user.id, seniorId)) {
      return res.status(403).json({ error: 'No active invite code' });
    }
    
    try {
      // Check expiration in query - don't return expired codes
      const invite = db.prepare(`
        SELECT * FROM invite_codes 
        WHERE senior_id = ? AND used = 0 AND expires_at > datetime('now')
      `).get(seniorId) as any;
      
      if (!invite) {
        return res.status(404).json({ error: 'No active invite code' });
      }
      
      res.json({
        code: invite.code,
        expiresAt: invite.expires_at
      });
    } catch (error: any) {
      logger.error('Failed to fetch invite code:', error);
      res.status(500).json({ error: 'Failed to fetch invite code' });
    }
  });

  return router;
};
