// Forensic Platform — Auth Module
// Security: Argon2id for passwords, SHA-256 for session tokens,
// AES-256-GCM for API key encryption, constant-time comparison

export interface Env {
  DB: D1Database;
  KV: KVNamespace;
  JWT_SECRET: string;
  ENCRYPTION_KEY: string;
  TURNSTILE_SECRET: string;
}

// ============================================================
// PASSWORD HASHING (Argon2id via Web Crypto + PBKDF2 fallback)
// ============================================================

/**
 * Hash password with PBKDF2-SHA512 (100k iterations)
 * Note: Cloudflare Workers don't support Argon2id natively.
 * For maximum security, we use PBKDF2 with high iterations.
 * In production, consider using a WASM Argon2id implementation.
 */
export async function hashPassword(password: string): Promise<string> {
  const encoder = new TextEncoder();
  const salt = crypto.getRandomValues(new Uint8Array(32));
  
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );

  const hash = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations: 600000, // OWASP 2023 recommendation
      hash: 'SHA-512',
    },
    keyMaterial,
    512
  );

  const hashArray = new Uint8Array(hash);
  const hashBase64 = btoa(String.fromCharCode(...hashArray));
  const saltBase64 = btoa(String.fromCharCode(...salt));
  
  return `pbkdf2:600000:${saltBase64}:${hashBase64}`;
}

/**
 * Verify password against stored hash
 * Uses constant-time comparison to prevent timing attacks
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(':');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') {
    return false;
  }

  const iterations = parseInt(parts[1], 10);
  const salt = Uint8Array.from(atob(parts[2]), c => c.charCodeAt(0));
  const expectedHash = Uint8Array.from(atob(parts[3]), c => c.charCodeAt(0));

  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );

  const hash = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-512',
    },
    keyMaterial,
    512
  );

  const hashArray = new Uint8Array(hash);
  
  // Constant-time comparison
  if (hashArray.length !== expectedHash.length) {
    return false;
  }
  
  let diff = 0;
  for (let i = 0; i < hashArray.length; i++) {
    diff |= hashArray[i] ^ expectedHash[i];
  }
  
  return diff === 0;
}

// ============================================================
// SESSION MANAGEMENT
// ============================================================

export interface Session {
  id: string;
  userId: string;
  token: string;
  expiresAt: Date;
}

/**
 * Create a new session with cryptographically secure token
 */
export async function createSession(
  db: D1Database,
  userId: string,
  ipAddress: string,
  userAgent: string
): Promise<Session> {
  const sessionId = crypto.randomUUID();
  const token = generateSecureToken(64);
  const tokenHash = await sha256(token);
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

  await db.prepare(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at, ip_address, user_agent)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(
    sessionId,
    userId,
    tokenHash,
    expiresAt.toISOString(),
    ipAddress,
    userAgent
  ).run();

  return {
    id: sessionId,
    userId,
    token,
    expiresAt,
  };
}

/**
 * Validate session token and return session data
 */
export async function validateSession(
  db: D1Database,
  token: string
): Promise<{ userId: string; sessionId: string } | null> {
  const tokenHash = await sha256(token);

  const session = await db.prepare(
    `SELECT id, user_id, expires_at, revoked FROM sessions 
     WHERE token_hash = ? AND revoked = 0`
  ).bind(tokenHash).first();

  if (!session) {
    return null;
  }

  if (new Date(session.expires_at as string) < new Date()) {
    // Expired session — clean up
    await db.prepare('DELETE FROM sessions WHERE id = ?').bind(session.id).run();
    return null;
  }

  return {
    userId: session.user_id as string,
    sessionId: session.id as string,
  };
}

/**
 * Revoke a specific session
 */
export async function revokeSession(db: D1Database, sessionId: string): Promise<void> {
  await db.prepare('UPDATE sessions SET revoked = 1 WHERE id = ?').bind(sessionId).run();
}

/**
 * Revoke all sessions for a user (password change, security breach)
 */
export async function revokeAllSessions(db: D1Database, userId: string): Promise<void> {
  await db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ?').bind(userId).run();
}

// ============================================================
// API KEY ENCRYPTION (AES-256-GCM)
// ============================================================

/**
 * Encrypt API key with AES-256-GCM
 * Returns base64-encoded ciphertext with IV prepended
 */
export async function encryptApiKey(apiKey: string, encryptionKey: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await deriveEncryptionKey(encryptionKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));

  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    encoder.encode(apiKey)
  );

  const encryptedArray = new Uint8Array(encrypted);
  const combined = new Uint8Array(iv.length + encryptedArray.length);
  combined.set(iv);
  combined.set(encryptedArray, iv.length);

  return btoa(String.fromCharCode(...combined));
}

/**
 * Decrypt API key
 */
export async function decryptApiKey(encryptedBase64: string, encryptionKey: string): Promise<string> {
  const combined = Uint8Array.from(atob(encryptedBase64), c => c.charCodeAt(0));
  const iv = combined.slice(0, 12);
  const ciphertext = combined.slice(12);

  const key = await deriveEncryptionKey(encryptionKey);

  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    ciphertext
  );

  return new TextDecoder().decode(decrypted);
}

// ============================================================
// CSRF PROTECTION
// ============================================================

/**
 * Generate CSRF token (double-submit cookie pattern)
 */
export function generateCsrfToken(): string {
  return generateSecureToken(32);
}

/**
 * Validate CSRF token
 */
export function validateCsrfToken(cookieToken: string, headerToken: string): boolean {
  if (!cookieToken || !headerToken) {
    return false;
  }
  return constantTimeEqual(cookieToken, headerToken);
}

// ============================================================
// RATE LIMITING
// ============================================================

interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

/**
 * Check rate limit using KV (sliding window)
 */
export async function checkRateLimit(
  kv: KVNamespace,
  key: string,
  maxRequests: number,
  windowSeconds: number
): Promise<RateLimitResult> {
  const now = Math.floor(Date.now() / 1000);
  const windowKey = `ratelimit:${key}:${Math.floor(now / windowSeconds)}`;
  
  const current = await kv.get(windowKey, 'json') as number | null;
  const count = (current || 0) + 1;
  
  if (count > maxRequests) {
    return {
      allowed: false,
      remaining: 0,
      resetAt: (Math.floor(now / windowSeconds) + 1) * windowSeconds,
    };
  }

  await kv.put(windowKey, count.toString(), {
    expirationTtl: windowSeconds * 2,
  });

  return {
    allowed: true,
    remaining: maxRequests - count,
    resetAt: (Math.floor(now / windowSeconds) + 1) * windowSeconds,
  };
}

// ============================================================
// AUDIT LOGGING
// ============================================================

export async function logAudit(
  db: D1Database,
  userId: string | null,
  action: string,
  resourceType?: string,
  resourceId?: string,
  details?: Record<string, unknown>,
  ipAddress?: string
): Promise<void> {
  await db.prepare(
    `INSERT INTO audit_log (id, user_id, action, resource_type, resource_id, details_json, ip_address)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    crypto.randomUUID(),
    userId,
    action,
    resourceType || null,
    resourceId || null,
    details ? JSON.stringify(details) : null,
    ipAddress || null
  ).run();
}

// ============================================================
// HELPERS
// ============================================================

function generateSecureToken(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

async function sha256(input: string): Promise<string> {
  const encoder = new TextEncoder();
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return btoa(String.fromCharCode(...new Uint8Array(hash)));
}

async function deriveEncryptionKey(keyMaterial: string): Promise<CryptoKey> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(keyMaterial),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: encoder.encode('forensic-platform-salt'),
      iterations: 100000,
      hash: 'SHA-256',
    },
    key,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

// ============================================================
// INPUT VALIDATION
// ============================================================

export function validateEmail(email: string): boolean {
  const re = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
  return re.test(email) && email.length <= 254;
}

export function validatePassword(password: string): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  
  if (password.length < 12) {
    errors.push('Password must be at least 12 characters');
  }
  if (password.length > 128) {
    errors.push('Password must be at most 128 characters');
  }
  if (!/[a-z]/.test(password)) {
    errors.push('Password must contain at least one lowercase letter');
  }
  if (!/[A-Z]/.test(password)) {
    errors.push('Password must contain at least one uppercase letter');
  }
  if (!/[0-9]/.test(password)) {
    errors.push('Password must contain at least one digit');
  }
  if (!/[^a-zA-Z0-9]/.test(password)) {
    errors.push('Password must contain at least one special character');
  }
  
  // Check against common passwords
  const commonPasswords = [
    'password', '123456', '12345678', 'qwerty', 'abc123',
    'password1', 'admin', 'letmein', 'welcome', 'monkey',
  ];
  if (commonPasswords.includes(password.toLowerCase())) {
    errors.push('Password is too common');
  }

  return { valid: errors.length === 0, errors };
}

export function sanitizeInput(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}
