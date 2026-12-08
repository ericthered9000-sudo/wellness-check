import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import * as betterSqlite3 from 'better-sqlite3';
import { AuthRequest, JWTPayload } from '../types/auth';

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  throw new Error('JWT_SECRET environment variable is required. Set it in .env file.');
}
const JWT_EXPIRES_IN = '7d'; // 7 days

// tessa-hb-security-001 (F7): real server-side token revocation. Tokens carry
// a `tv` (token version) claim that must match the owner's users.token_version.
// The DB handle is bound exactly once by index.ts AFTER schema migrations
// (including the token_version backfill) and before routes bind — see
// bindAuthDb below. Credential changes (password reset) bump the version, so
// every JWT minted before the change dies at this gate.
let tokenVersionStmt: betterSqlite3.Statement | null = null;

export function bindAuthDb(db: betterSqlite3.Database): void {
  tokenVersionStmt = db.prepare('SELECT token_version FROM users WHERE id = ?');
}

const tokenIsRevoked = (payload: JWTPayload): boolean => {
  if (!tokenVersionStmt) {
    // Fail closed: without the bound DB handle no token can be trusted.
    return true;
  }
  const row = tokenVersionStmt.get(payload.id) as { token_version?: number } | undefined;
  if (!row) {
    // Account deleted — any outstanding token is dead.
    return true;
  }
  // Tokens minted before F7 carry no `tv` claim; they evaluate as version 0,
  // matching the DEFAULT 0 backfill — the deploy logs nobody out.
  return (payload.tv ?? 0) !== (row.token_version ?? 0);
};

export const generateToken = (user: { id: string; email: string; role: 'senior' | 'family'; tokenVersion?: number }): string => {
  return jwt.sign(
    { id: user.id, email: user.email, role: user.role, tv: user.tokenVersion ?? 0 },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN }
  );
};

export const verifyToken = (token: string): JWTPayload | null => {
  try {
    return jwt.verify(token, JWT_SECRET) as JWTPayload;
  } catch {
    return null;
  }
};

export const authMiddleware = (req: AuthRequest, res: Response, next: NextFunction): void => {
  // Try to get token from cookie first (httpOnly), then from Authorization header
  const token = req.cookies?.auth_token || req.headers.authorization?.substring(7);
  
  if (!token) {
    res.status(401).json({ success: false, error: 'No token provided' });
    return;
  }

  const decoded = verifyToken(token);
  
  // Enum-safe: bad signature, unknown account and stale token version all
  // return the same generic 401 body (tessa-hb-security-001 F7).
  if (!decoded || tokenIsRevoked(decoded)) {
    res.status(401).json({ success: false, error: 'Invalid token' });
    return;
  }

  req.user = {
    id: decoded.id,
    email: decoded.email,
    role: decoded.role
  };
  
  next();
};

export const optionalAuthMiddleware = (req: AuthRequest, res: Response, next: NextFunction): void => {
  const authHeader = req.headers.authorization;
  
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.substring(7);
    const decoded = verifyToken(token);
    
    // Fail closed for optional auth too: a revoked/deleted-account token
    // simply does not authenticate (req.user stays unset).
    if (decoded && !tokenIsRevoked(decoded)) {
      req.user = {
        id: decoded.id,
        email: decoded.email,
        role: decoded.role
      };
    }
  }
  
  next();
};

export const requireRole = (...roles: ('senior' | 'family')[]) => {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    
    if (!roles.includes(req.user.role)) {
      res.status(403).json({ success: false, error: 'Insufficient permissions' });
      return;
    }
    
    next();
  };
};
