/**
 * Wellness Score API Routes
 * Provides wellness score calculation and factors analysis
 */

import { Router, Response } from 'express';
import { logger } from '../utils/logger';
import { authMiddleware } from '../middleware/auth';
import { AuthRequest } from '../types/auth';
import { analyzeWellness, recordDailyScore, localDayModifierForSenior } from '../pattern';
import { checkPermission } from '../permissions';
import { sendSuccess, sendError, sendUnauthorized, sendForbidden } from '../utils/response';
import * as betterSqlite3 from 'better-sqlite3';

const router = Router();

export default (db: betterSqlite3.Database) => {
  /**
   * Get wellness score for a user
   * GET /api/wellness/:userId
   * 
   * Returns daily wellness score based on:
   * - Check-in consistency
   * - Medication adherence
   * - Activity patterns
   * - Social connections
   */
  router.get('/:userId', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
      if (!req.user) {
        return sendUnauthorized(res, 'Authentication required');
      }

      // Verify user is requesting their own data or has permission
      if (req.user.id !== req.params.userId) {
        // Check family connection permission
        const connection = db.prepare(`
          SELECT * FROM family_connections 
          WHERE senior_id = ? AND family_member_id = ?
        `).get(req.params.userId, req.user.id);
        
        if (!connection) {
          return sendForbidden(res, 'Access denied');
        }
      }

      // Calculate and record daily score
      const score = recordDailyScore(db, req.params.userId);
      const factors = analyzeWellness(db, req.params.userId);

      sendSuccess(res, {
        score,
        factors,
        date: new Date().toISOString()
      });
    } catch (error: any) {
      logger.error('Wellness fetch error', error);
      sendError(res, 'Failed to fetch wellness score', 'WELLNESS_FETCH_ERROR');
    }
  });

  /**
   * Get wellness history for a user
   * GET /api/wellness/:userId/history?days=7
   */
  router.get('/:userId/history', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({ 
          success: false, 
          error: { message: 'Authentication required', code: 'AUTH_REQUIRED' } 
        });
      }

      const days = parseInt(req.query.days as string) || 7;
      const startDate = new Date();
      startDate.setDate(startDate.getDate() - days);

      // bob-hb-trackingfix-001: bucket by the SENIOR's local day, not server
      // UTC, so a 6pm Central check-in lands on Mom's calendar day. The
      // modifier is generated internally (sign + digits) — never user input.
      const localMod = localDayModifierForSenior(db, req.params.userId);
      const dateExpr = localMod ? `DATE(timestamp, '${localMod}')` : 'DATE(timestamp)';
      const history = db.prepare(`
        SELECT
          ${dateExpr} as date,
          COUNT(*) as activity_count,
          SUM(CASE WHEN type = 'checkin' THEN 1 ELSE 0 END) as check_ins
        FROM activity_events
        WHERE user_id = ? AND timestamp >= ?
        GROUP BY ${dateExpr}
        ORDER BY date DESC
      `).all(req.params.userId, startDate.toISOString()) as Array<{ date: string; activity_count: number; check_ins: number }>;

      // bob-hb-legacyfix-001: history scores are the REAL stored wellness_scores
      // values per senior-local day — no synthetic check_in*30 + activity*10
      // formula. Days without a stored row report score:null (same semantics
      // as the v1 GET after bob-hb-trackingfix-001); stored score rows for
      // days without activity still appear (counts 0). Scores pass through
      // verbatim — no clamping, no fabrication.
      const scoreCutoffDate = new Date(startDate.getTime() - 2 * 24 * 60 * 60 * 1000)
        .toISOString().split('T')[0];
      const scoreRows = db.prepare(
        'SELECT date, score FROM wellness_scores WHERE senior_id = ? AND date >= ?'
      ).all(req.params.userId, scoreCutoffDate) as Array<{ date: string; score: number }>;
      const scoreByDay = new Map(scoreRows.map((row) => [row.date, row.score]));

      const activityByDay = new Map<string, { activityCount: number; checkIns: number }>();
      for (const row of history) {
        activityByDay.set(row.date, { activityCount: row.activity_count, checkIns: row.check_ins });
      }
      // Merge stored-score-only days into one set of calendar days.
      const mergedDays = new Set(activityByDay.keys());
      for (const row of scoreRows) {
        if (!mergedDays.has(row.date)) {
          activityByDay.set(row.date, { activityCount: 0, checkIns: 0 });
        }
      }

      res.json({
        success: true,
        data: {
          history: Array.from(activityByDay.entries())
            .map(([date, counts]) => ({
              date,
              activityCount: counts.activityCount,
              checkIns: counts.checkIns,
              score: scoreByDay.has(date) ? (scoreByDay.get(date) as number) : null
            }))
            .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
        }
      });
    } catch (error: any) {
      logger.error('Wellness history error', error);
      res.status(500).json({ 
        success: false, 
        error: { message: 'Failed to fetch wellness history', code: 'WELLNESS_HISTORY_ERROR' } 
      });
    }
  });

  return router;
};
