/**
 * Account Management API Routes
 * Handles account deletion, data export, and account settings
 */

import { Router, Response } from 'express';
import { logger } from '../utils/logger';
import { authMiddleware } from '../middleware/auth';
import { AuthRequest } from '../types/auth';
import * as betterSqlite3 from 'better-sqlite3';

const router = Router();

export default (db: betterSqlite3.Database) => {
  /**
   * DELETE /api/account - Permanently delete user account and all data
   * GDPR/CCPA compliance - "Right to be forgotten"
   */
  router.delete('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required'
        });
      }

      const userId = req.user.id;

      // Wrap the ordered-delete sequence in a single transaction: if any
      // statement fails mid-path the whole deletion rolls back, instead of
      // leaving a half-deleted account behind a still-live users row
      // (bob-hb-backlog12-01).
      db.transaction(() => {
      // Delete all user data in correct order (foreign key constraints)
      // 1. Delete activity events
      db.prepare('DELETE FROM activity_events WHERE user_id = ?').run(userId);

      // 2. Delete wellness scores
      db.prepare('DELETE FROM wellness_scores WHERE senior_id = ?').run(userId);

      // 3. Delete medications and related data
      const meds = db.prepare('SELECT id FROM medications WHERE user_id = ?').all(userId) as any[];
      for (const med of meds) {
        db.prepare('DELETE FROM medication_logs WHERE medication_id = ?').run(med.id);
        db.prepare('DELETE FROM medication_reminders WHERE medication_id = ?').run(med.id);
      }
      db.prepare('DELETE FROM medications WHERE user_id = ?').run(userId);

      // 4. Delete doctor visits and reminders
      const visits = db.prepare('SELECT id FROM doctor_visits WHERE user_id = ?').all(userId) as any[];
      for (const visit of visits) {
        db.prepare('DELETE FROM visit_reminders WHERE visit_id = ?').run(visit.id);
      }
      db.prepare('DELETE FROM doctor_visits WHERE user_id = ?').run(userId);

      // 5. Delete family connections (as senior AND as family member)
      db.prepare('DELETE FROM family_connections WHERE senior_id = ? OR family_member_id = ?').run(userId, userId);

      // 6. Delete invite codes
      db.prepare('DELETE FROM invite_codes WHERE senior_id = ?').run(userId);

      // 7. Delete push subscriptions
      db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').run(userId);

      // 7b. Delete FCM device tokens (bob-hb-fcm-001)
      db.prepare('DELETE FROM device_tokens WHERE user_id = ?').run(userId);

      // 8. Delete weekly reports
      db.prepare('DELETE FROM weekly_reports WHERE senior_id = ?').run(userId);

      // 9. Delete senior profile
      db.prepare('DELETE FROM senior_profiles WHERE user_id = ?').run(userId);

      // 9b. Delete alert rows for this user (bob-hb-backlog12-01: the
      // ordered-delete chain never touched `alerts`, so a deleted senior's
      // SOS/pattern/checkin_request rows survived as orphans). alerts.user_id
      // always holds the senior's id (fall/no-movement and checkin_request
      // writes set user_id only; family ids live in data.requestedBy), and
      // senior_id is only ever a senior's id (legacy column, backfilled from
      // user_id), so this OR cannot over-delete a family user's rows.
      db.prepare('DELETE FROM alerts WHERE user_id = ? OR senior_id = ?').run(userId, userId);

      // 10. Finally delete the user
      db.prepare('DELETE FROM users WHERE id = ?').run(userId);
      })(userId);

      res.json({
        success: true,
        message: 'Account and all data permanently deleted'
      });
    } catch (error: any) {
      logger.error('Account deletion error:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to delete account'
      });
    }
  });

  /**
   * PATCH /api/account/profile - Update user display name
   */
  router.patch('/profile', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
      if (!req.user) return res.status(401).json({ error: 'Authentication required' });
      
      const { display_name } = req.body;
      if (display_name === undefined) {
        return res.status(400).json({ error: 'display_name is required' });
      }

      // Validation: length and sanitization
      if (display_name.length > 100) {
        return res.status(400).json({ error: 'Display name too long (max 100 chars)' });
      }

      const sanitizedName = display_name.trim();

      const result = db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(sanitizedName, req.user.id);
      
      if (result.changes === 0) {
        return res.status(404).json({ error: 'User not found' });
      }

      res.json({ success: true, display_name: sanitizedName });
    } catch (error: any) {
      logger.error('Profile update error:', error);
      res.status(500).json({ error: 'Failed to update profile' });
    }
  });

  /**
   * GET /api/account - Get current user account info
   */
  router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required'
        });
      }

      const user = db.prepare(`
        SELECT id, email, role, display_name, created_at
        FROM users
        WHERE id = ?
      `).get(req.user.id);

      if (!user) {
        return res.status(404).json({
          success: false,
          error: 'User not found'
        });
      }

      // Get stats
      const activityCount = db.prepare('SELECT COUNT(*) as count FROM activity_events WHERE user_id = ?').get(req.user.id) as { count: number };
      const connectionCount = db.prepare('SELECT COUNT(*) as count FROM family_connections WHERE senior_id = ? OR family_member_id = ?').all(req.user.id, req.user.id).length;

      res.json({
        success: true,
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          displayName: user.display_name,
          createdAt: user.created_at
        },
        stats: {
          activityCount: activityCount.count,
          connectionCount
        }
      });
    } catch (error: any) {
      logger.error('Get account error:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to get account info'
      });
    }
  });

  return router;
};
