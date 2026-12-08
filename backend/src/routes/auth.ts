import { Router, Request, Response } from 'express';
import { logger } from '../utils/logger';
import bcrypt from 'bcrypt';
import { z } from 'zod';
import { generateToken, authMiddleware } from '../middleware/auth';
import { authLimiter } from '../middleware/rateLimit';
import { AuthRequest } from '../types/auth';
import * as betterSqlite3 from 'better-sqlite3';
import crypto from 'crypto';

const router = Router();

// Generate 8-character alphanumeric code
function generateInviteCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 8; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

// Strong password validation - 12+ chars with complexity
const passwordSchema = z.string()
  .min(12, 'Password must be at least 12 characters')
  .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
  .regex(/[a-z]/, 'Password must contain at least one lowercase letter')
  .regex(/[0-9]/, 'Password must contain at least one number')
  .regex(/[^A-Za-z0-9]/, 'Password must contain at least one special character');

// Validation schemas
const registerSchema = z.object({
  email: z.string().email('Invalid email format'),
  password: passwordSchema,
  role: z.enum(['senior', 'family']),
  display_name: z.string().optional()
});

const loginSchema = z.object({
  email: z.string().email('Invalid email format'),
  password: z.string().min(1, 'Password is required')
});

export default (db: betterSqlite3.Database) => {
  // Register new user - with rate limiting
  router.post('/register', authLimiter, async (req: Request, res: Response) => {
    try {
      const validation = registerSchema.safeParse(req.body);
      
      if (!validation.success) {
        return res.status(400).json({
          success: false,
          error: 'Invalid input',
          details: validation.error.issues
        });
      }

      const { email, password, role, display_name } = validation.data;

      // Check if user already exists - use generic message to avoid enumeration
      const existingUser = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
      if (existingUser) {
        // SECURITY: Hash password anyway to normalize timing
        await bcrypt.hash(password, 12);
        return res.status(409).json({
          success: false,
          error: 'Registration failed' // Generic to avoid user enumeration
        });
      }

      // Hash password
      const password_hash = await bcrypt.hash(password, 12);

      // Create user
      const userId = `user_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      
      db.prepare(`
        INSERT INTO users (id, email, role, password_hash, display_name)
        VALUES (?, ?, ?, ?, ?)
      `).run(userId, email, role, password_hash, display_name || null);

      // Generate token
      const token = generateToken({ id: userId, email, role });

      // If senior, create senior profile AND generate invite code
      if (role === 'senior') {
        db.prepare(`
          INSERT INTO senior_profiles (user_id)
          VALUES (?)
        `).run(userId);
        
        // Generate invite code for senior
        const inviteCode = `HB-${generateInviteCode()}`;
        const inviteId = `invite-${userId}-${inviteCode}`;
        const expiresAt = new Date();
        expiresAt.setDate(expiresAt.getDate() + 7);
        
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
          )
        `);
        
        db.prepare(`
          INSERT INTO invite_codes (id, code, senior_id, used, expires_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(inviteId, inviteCode, userId, 0, expiresAt.toISOString());
        
        // Set httpOnly cookie - token is NOT returned in response body for security
        res.cookie('auth_token', token, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: process.env.NODE_ENV === 'production' ? 'strict' : 'lax',
          maxAge: 7 * 24 * 60 * 60 * 1000,
          path: '/'
        });
        
        res.status(201).json({
          success: true,
          user: { id: userId, email, role, inviteCode }
        });
      } else {
        // Set httpOnly cookie - token is NOT returned in response body for security
        res.cookie('auth_token', token, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: process.env.NODE_ENV === 'production' ? 'strict' : 'lax',
          maxAge: 7 * 24 * 60 * 60 * 1000,
          path: '/'
        });
        
        res.status(201).json({
          success: true,
          user: { id: userId, email, role }
        });
      }
    } catch (error) {
      logger.error('Registration error:', error);
      res.status(500).json({
        success: false,
        error: 'Registration failed'
      });
    }
  });

  // Login - with rate limiting
  router.post('/login', authLimiter, async (req: Request, res: Response) => {
    try {
      const validation = loginSchema.safeParse(req.body);
      
      if (!validation.success) {
        return res.status(400).json({
          success: false,
          error: 'Invalid input',
          details: validation.error.issues
        });
      }

      const { email, password } = validation.data;

      // Find user (token_version feeds the F7 revocation gate)
      const user = db.prepare(`
        SELECT id, email, role, password_hash, token_version
        FROM users
        WHERE email = ?
      `).get(email) as { id: string; email: string; role: string; password_hash: string; token_version: number } | undefined;

      if (!user) {
        return res.status(401).json({
          success: false,
          error: 'Invalid credentials' // Generic - same as wrong password
        });
      }

      // Verify password - use constant-time comparison
      const validPassword = await bcrypt.compare(password, user.password_hash);
      if (!validPassword) {
        return res.status(401).json({
          success: false,
          error: 'Invalid credentials' // Same message as user not found
        });
      }

      // Generate token and set as httpOnly cookie
      const token = generateToken({ id: user.id, email: user.email, role: user.role as 'senior' | 'family', tokenVersion: user.token_version ?? 0 });

      res.cookie('auth_token', token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: process.env.NODE_ENV === 'production' ? 'strict' : 'lax',
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
        path: '/'
      });

      // If senior, get their invite code
      let inviteCode = null;
      if (user.role === 'senior') {
        const invite = db.prepare(`
          SELECT code FROM invite_codes 
          WHERE senior_id = ? AND used = 0 
          ORDER BY created_at DESC LIMIT 1
        `).get(user.id) as { code: string } | undefined;
        
        if (invite) {
          inviteCode = invite.code;
        } else {
          // Generate new code if none exists
          inviteCode = `HB-${generateInviteCode()}`;
          const inviteId = `invite-${user.id}-${inviteCode}`;
          const expiresAt = new Date();
          expiresAt.setDate(expiresAt.getDate() + 7);
          
          db.prepare(`
            INSERT INTO invite_codes (id, code, senior_id, used, expires_at)
            VALUES (?, ?, ?, ?, ?)
          `).run(inviteId, inviteCode, user.id, 0, expiresAt.toISOString());
        }
      }

      // SECURITY: Token is set as httpOnly cookie only - not returned in response body
      res.json({
        success: true,
        user: { 
          id: user.id, 
          email: user.email, 
          role: user.role,
          ...(inviteCode && { inviteCode })
        }
      });
    } catch (error) {
      logger.error('Login error:', error);
      res.status(500).json({
        success: false,
        error: 'Login failed'
      });
    }
  });

  // Get current user (protected route)
  router.get('/me', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required'
        });
      }

      const user = db.prepare(`
        SELECT id, email, role, created_at
        FROM users
        WHERE id = ?
      `).get(req.user.id);

      if (!user) {
        return res.status(404).json({
          success: false,
          error: 'User not found'
        });
      }

      res.json({ success: true, user });
    } catch (error) {
      logger.error('Get user error:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to get user'
      });
    }
  });

  // Logout - clear httpOnly cookie
  router.post('/logout', (req: AuthRequest, res: Response) => {
    // Clear the httpOnly auth cookie
    res.clearCookie('auth_token', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      path: '/'
    });
    res.json({ success: true, message: 'Logged out successfully' });
  });

  // bob-hb-pwreset-001: self-service password reset (forgot + reset).
  // Enumeration-safe: identical response shape whether or not the address
  // belongs to an account. Tokens are single-use, valid 60 minutes, stored
  // ONLY as sha256 hashes — raw tokens exist in the email, never in the DB.
  const resetRequestSchema = z.object({
    email: z.string().email('Please enter a valid email address'),
  });
  const resetConfirmSchema = z.object({
    token: z.string().min(1, 'Reset code is required'),
    new_password: passwordSchema,
  });

  // Mirror the register route's timing-normalizing hash work: when the real
  // path does little or no hashing, burn the same bcrypt cost so response
  // latency cannot reveal account existence.
  const enumSafeTimingNormalize = async (): Promise<void> => {
    await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 12);
  };

  const mailConfigured = (): boolean =>
    Boolean(
      process.env.SMTP_HOST &&
      process.env.SMTP_PORT &&
      process.env.SMTP_USER &&
      process.env.SMTP_PASS &&
      process.env.MAIL_FROM &&
      process.env.APP_PUBLIC_URL
    );

  const sha256Hex = (value: string): string =>
    crypto.createHash('sha256').update(value).digest('hex');

  // Ask for a reset: mail out a 60-minute single-use code.
  router.post('/forgot', authLimiter, async (req: Request, res: Response) => {
    try {
      const validation = resetRequestSchema.safeParse(req.body);
      if (!validation.success) {
        return res.status(400).json({
          success: false,
          error: 'Invalid input',
          details: validation.error.issues
        });
      }

      const { email } = validation.data;
      const user = db.prepare('SELECT id, email FROM users WHERE email = ?')
        .get(email) as { id: string; email: string } | undefined;

      if (user && mailConfigured()) {
        const rawToken = crypto.randomBytes(32).toString('hex');
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
        const id = `pwreset-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
        db.prepare(`
          INSERT INTO password_reset_tokens (id, email, token_hash, expires_at, used, created_at)
          VALUES (?, ?, ?, ?, 0, ?)
        `).run(id, user.email, sha256Hex(rawToken), expiresAt, new Date().toISOString());

        // The client has no deep-link scheme yet (app.json carries no scheme),
        // so the email carries BOTH the plain-text https link to the
        // backend-hosted web form and the raw code for in-app paste entry.
        const baseUrl = (process.env.APP_PUBLIC_URL || '').replace(/\/+$/, '');
        const resetLink = `${baseUrl}/reset-password.html?token=${rawToken}`;
        const mailBody =
          'Someone requested a password reset for your HomeBeacon account. ' +
          'If this was you, open this link to choose a new password (valid 60 minutes). ' +
          'If you did not request this, ignore this email.\n\n' +
          `${resetLink}\n\n` +
          'Or, in the HomeBeacon app: tap "Forgot Password?", then "I have a reset code", ' +
          'and paste this code:\n' +
          rawToken;

        // Resend HTTPS API instead of SMTP: Railway blocks outbound SMTP
        // ports (25/465/587) on non-Pro plans, so connects hung to nodemailer's
        // 120 s default timeout (bob-hb-maildiag-001, James-approved Option 2).
        // HTTPS rides normal egress; SMTP_PASS already holds the same re_... key
        // the SMTP path used (no separate credential exists).
        const resendApiKey = process.env.SMTP_PASS as string;
        const abortController = new AbortController();
        const abortTimer = setTimeout(() => abortController.abort(), 10000);
        try {
          const resendResponse = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${resendApiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              from: process.env.MAIL_FROM as string,
              to: user.email,
              subject: 'HomeBeacon password reset',
              text: mailBody,
            }),
            signal: abortController.signal,
          });
          if (!resendResponse.ok) {
            const resendError = (await resendResponse.text()).slice(0, 400);
            throw new Error(
              `Resend API send failed (HTTP ${resendResponse.status}): ${resendError}`
            );
          }
          const resendResult = await resendResponse.json() as { id?: string };
          logger.info(`Password reset email sent (resend id: ${resendResult.id ?? 'unknown'})`);
        } finally {
          clearTimeout(abortTimer);
        }
      } else if (user) {
        logger.warn('Password reset requested but mail is not configured; no reset email sent');
        await enumSafeTimingNormalize();
      } else {
        await enumSafeTimingNormalize();
      }

      // Always the same response: no account-existence signal.
      res.json({ ok: true });
    } catch (error) {
      // The prod logger renders non-strings via String() ([object Object] in
      // the 2026-11-30 logs), so stringify here; whitelisting Error name+
      // message keeps the fetch Authorization header out of any log line.
      const errorDetail = (
        error instanceof Error
          ? JSON.stringify({ name: error.name, message: error.message }, null, 0)
          : (JSON.stringify(error, null, 0) ?? String(error))
      ).replace(/Bearer re_[A-Za-z0-9_-]+/gi, 'Bearer ***');
      logger.error(`Password reset request error: ${errorDetail}`);
      // Never 500 this route: a uniform 200 keeps the enumeration guard intact.
      res.json({ ok: true });
    }
  });

  // Confirm a reset: swap the password on that account.
  router.post('/reset', authLimiter, async (req: Request, res: Response) => {
    try {
      const validation = resetConfirmSchema.safeParse(req.body);
      if (!validation.success) {
        return res.status(400).json({
          success: false,
          error: 'Invalid input',
          details: validation.error.issues
        });
      }

      const { token, new_password } = validation.data;
      const tokenRow = db.prepare(`
        SELECT id, email, expires_at, used
        FROM password_reset_tokens
        WHERE token_hash = ?
      `).get(sha256Hex(token)) as { id: string; email: string; expires_at: string; used: number } | undefined;

      const expired = !tokenRow || tokenRow.used !== 0 || new Date(tokenRow.expires_at).getTime() <= Date.now();
      // One generic error body for invalid, used, and expired tokens alike (no oracle).
      if (expired) {
        return res.status(400).json({
          success: false,
          error: 'Invalid or expired reset code'
        });
      }

      const passwordHash = await bcrypt.hash(new_password, 12);
      const update = db.prepare('UPDATE users SET password_hash = ? WHERE email = ?')
        .run(passwordHash, tokenRow!.email);
      if (update.changes === 0) {
        // Account vanished between request and confirm: fail closed, generic shape.
        return res.status(400).json({
          success: false,
          error: 'Invalid or expired reset code'
        });
      }

      db.prepare('UPDATE password_reset_tokens SET used = 1 WHERE id = ?').run(tokenRow!.id);
      // Single-use hygiene: retire any other outstanding tokens for the account.
      db.prepare('UPDATE password_reset_tokens SET used = 1 WHERE email = ? AND used = 0').run(tokenRow!.email);

      // tessa-hb-security-001 (F7): bump the account's token version so EVERY
      // JWT minted before this reset (stolen sessions, other devices, cookies)
      // is rejected at the auth gate. The response message already tells the
      // user to sign in again.
      db.prepare('UPDATE users SET token_version = COALESCE(token_version, 0) + 1 WHERE email = ?').run(tokenRow!.email);

      logger.info('Password reset completed');
      res.json({ success: true, message: 'Password updated. Sign in with your new password.' });
    } catch (error) {
      logger.error('Password reset error:', error);
      res.status(500).json({
        success: false,
        error: 'Password reset failed'
      });
    }
  });

  return router;
};
// redeploy trigger

