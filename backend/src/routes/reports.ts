/**
 * Weekly Reports API Routes
 */

import express, { Response } from 'express';
import * as betterSqlite3 from 'better-sqlite3';
import { logger } from '../utils/logger';
import { getWeeklyReport, getWeeklyReports, generateWeeklyReport } from '../reports';
import { authMiddleware } from '../middleware/auth';
import { AuthRequest } from '../types/auth';

// train-bob-hb-train1-001 (F3): the router is now a factory receiving the
// shared db (mounted as reportsRouter(db) in index.ts) — it previously relied
// on the reports service opening its own connection, which broke on deployed
// volumes. Every weekly-report route enforces ownership: a requester may read
// a senior's reports only if they ARE the senior or hold a family connection
// to them; anyone else gets a structured 403 instead of senior data.
export default (db: betterSqlite3.Database) => {
  const router = express.Router();

  router.use(authMiddleware);

  const canAccess = (req: AuthRequest, seniorId: string): boolean => {
    const requesterId = req.user?.id;
    if (!requesterId) return false;
    if (requesterId === seniorId) return true;
    const connection = db.prepare(
      'SELECT 1 AS present FROM family_connections WHERE senior_id = ? AND family_member_id = ? LIMIT 1'
    ).get(seniorId, requesterId) as { present?: number } | undefined;
    return connection !== undefined;
  };

  const deny = (res: Response) =>
    res.status(403).json({ error: "Access denied: not authorized for this senior's reports" });

  // ==================== Weekly Reports ====================

  /**
   * Get a weekly report for a senior
   * GET /api/reports/weekly/:userId
   */
  router.get('/weekly/:userId', (req: AuthRequest, res: Response) => {
    const seniorId = req.params.userId;
    if (!canAccess(req, seniorId)) return deny(res);
    const weekStart = req.query.weekStart as string;

    try {
      let report;
      if (weekStart) {
        report = getWeeklyReport(seniorId, weekStart);
      } else {
        // Get the most recent report for this week
        const reportList = getWeeklyReports(seniorId, 1);
        if (reportList.length > 0) {
          report = reportList[0];
        } else {
          // Generate a new report if none exists
          report = generateWeeklyReport(seniorId);
        }
      }

      res.json(report);
    } catch (error: any) {
      logger.error('Failed to get weekly report:', error);
      res.status(500).json({ error: 'Failed to get weekly report' });
    }
  });

  /**
   * Get all weekly reports for a senior (default: last 8 weeks)
   * GET /api/reports/weekly/:userId/all
   */
  router.get('/weekly/:userId/all', (req: AuthRequest, res: Response) => {
    const seniorId = req.params.userId;
    if (!canAccess(req, seniorId)) return deny(res);
    const weeks = parseInt(req.query.weeks as string) || 8;

    try {
      const reports = getWeeklyReports(seniorId, weeks);
      res.json(reports);
    } catch (error: any) {
      logger.error('Failed to get weekly reports:', error);
      res.status(500).json({ error: 'Failed to get weekly reports' });
    }
  });

  /**
   * Generate/refresh a weekly report
   * POST /api/reports/weekly/:userId/generate
   */
  router.post('/weekly/:userId/generate', (req: AuthRequest, res: Response) => {
    const seniorId = req.params.userId;
    if (!canAccess(req, seniorId)) return deny(res);
    const weekStart = req.body.weekStart as string;

    try {
      const report = generateWeeklyReport(seniorId, weekStart);
      res.status(201).json(report);
    } catch (error: any) {
      logger.error('Failed to generate weekly report:', error);
      res.status(500).json({ error: 'Failed to generate weekly report' });
    }
  });

  return router;
};
