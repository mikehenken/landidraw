import type { Context, Next } from 'hono'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { createServerClient, parseCookieHeader } from '@supabase/ssr'
import { apiTokens, mcpOAuthTokens, users } from '../db/schema'

export type AuthMethod = 'session' | 'api-token' | 'mcp-oauth'

/**
 * Hash a token string using SHA-256.
 * Used for both storing and looking up tokens.
 */
export async function hashToken(token: string): Promise<string> {
  const encoded = new TextEncoder().encode(token)
  const hash = await crypto.subtle.digest('SHA-256', encoded)
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * Generate a new API token with fd_ prefix.
 * Returns { raw, hash, prefix } — raw is shown once, hash is stored.
 */
export async function generateToken(): Promise<{ raw: string; hash: string; prefix: string }> {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  const base64url = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '')
  const raw = `fd_${base64url}`
  const hash = await hashToken(raw)
  const prefix = raw.slice(0, 12) + '...'
  return { raw, hash, prefix }
}

// Create Supabase client with cookie handling
function createSupabaseClient(c: Context) {
  return createServerClient(
    c.env.SUPABASE_URL,
    c.env.SUPABASE_ANON_KEY,
    {
      cookies: {
        getAll() {
          return parseCookieHeader(c.req.header('cookie') ?? '')
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value, options }) => {
            const cookieStr = `${name}=${value}; Path=${options?.path ?? '/'}; ${options?.httpOnly ? 'HttpOnly; ' : ''}${options?.secure ? 'Secure; ' : ''}${options?.sameSite ? `SameSite=${options.sameSite}; ` : ''}${options?.maxAge ? `Max-Age=${options.maxAge}` : ''}`.trimEnd()
            c.header('Set-Cookie', cookieStr, { append: true })
          })
        },
      },
    }
  )
}

/**
 * Dual-auth middleware: supports Bearer token OR session cookie.
 * Sets c.var.user and c.var.authMethod on success.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function authMiddleware() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return async (c: Context<any>, next: Next) => {
    const authHeader = c.req.header('Authorization')

    // Try Bearer token first
    if (authHeader?.startsWith('Bearer ')) {
      const rawToken = authHeader.slice(7)
      const db = drizzle(c.env.DB)

      if (rawToken.startsWith('fd_')) {
        const hash = await hashToken(rawToken)

        const [tokenRecord] = await db
          .select()
          .from(apiTokens)
          .where(eq(apiTokens.token, hash))
          .limit(1)

        if (!tokenRecord) {
          return c.json({ error: 'Invalid API token' }, 401)
        }

        // Check expiry
        if (tokenRecord.expiresAt && new Date(tokenRecord.expiresAt) < new Date()) {
          return c.json({ error: 'API token expired' }, 401)
        }

        // Look up user
        const [user] = await db
          .select({ id: users.id, name: users.name, email: users.email })
          .from(users)
          .where(eq(users.id, tokenRecord.userId))
          .limit(1)

        if (!user) {
          return c.json({ error: 'Token user not found' }, 401)
        }

        c.set('user', user)
        c.set('authMethod', 'api-token' as AuthMethod)

        // Fire-and-forget: update lastUsedAt
        c.executionCtx.waitUntil(
          db
            .update(apiTokens)
            .set({ lastUsedAt: new Date().toISOString() })
            .where(eq(apiTokens.id, tokenRecord.id))
        )

        return next()
      }

      // Non-fd_ Bearer token → check MCP OAuth tokens
      const tokenHash = await hashToken(rawToken)
      const [oauthToken] = await db
        .select()
        .from(mcpOAuthTokens)
        .where(eq(mcpOAuthTokens.token, tokenHash))
        .limit(1)

      if (oauthToken) {
        // Check expiry
        if (oauthToken.expiresAt < Math.floor(Date.now() / 1000)) {
          return c.json({ error: 'OAuth token expired' }, 401)
        }

        // Look up user
        const [user] = await db
          .select({ id: users.id, name: users.name, email: users.email })
          .from(users)
          .where(eq(users.id, oauthToken.userId))
          .limit(1)

        if (!user) {
          return c.json({ error: 'Token user not found' }, 401)
        }

        c.set('user', user)
        c.set('authMethod', 'mcp-oauth' as AuthMethod)
        return next()
      }

      // Unknown Bearer token
      return c.json({ error: 'Invalid token' }, 401)
    }

    // Fall back to Supabase session cookie
    const supabase = createSupabaseClient(c)
    const { data: { session }, error } = await supabase.auth.getSession()

    if (error || !session?.user) {
      return c.json({ error: 'Unauthorized' }, 401)
    }

    // Get or create user in our database
    const db = drizzle(c.env.DB)
    const [existingUser] = await db
      .select({ id: users.id, name: users.name, email: users.email })
      .from(users)
      .where(eq(users.email, session.user.email!))
      .limit(1)

    if (existingUser) {
      c.set('user', existingUser)
    } else {
      // Auto-create user if not exists
      const [newUser] = await db
        .insert(users)
        .values({
          email: session.user.email!,
          name: session.user.user_metadata?.full_name ?? session.user.user_metadata?.name ?? session.user.email!.split('@')[0],
        })
        .returning({ id: users.id, name: users.name, email: users.email })

      c.set('user', newUser)
    }

    c.set('authMethod', 'session' as AuthMethod)
    return next()
  }
}

/**
 * Session-only auth middleware — for routes that should not accept API tokens
 * (e.g., token management routes, to prevent token self-management).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function sessionOnlyMiddleware() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return async (c: Context<any>, next: Next) => {
    const supabase = createSupabaseClient(c)
    const { data: { session }, error } = await supabase.auth.getSession()

    if (error || !session?.user) {
      return c.json({ error: 'Unauthorized — session required' }, 401)
    }

    // Get or create user in our database
    const db = drizzle(c.env.DB)
    const [existingUser] = await db
      .select({ id: users.id, name: users.name, email: users.email })
      .from(users)
      .where(eq(users.email, session.user.email!))
      .limit(1)

    if (existingUser) {
      c.set('user', existingUser)
    } else {
      // Auto-create user if not exists
      const [newUser] = await db
        .insert(users)
        .values({
          email: session.user.email!,
          name: session.user.user_metadata?.full_name ?? session.user.user_metadata?.name ?? session.user.email!.split('@')[0],
        })
        .returning({ id: users.id, name: users.name, email: users.email })

      c.set('user', newUser)
    }

    c.set('authMethod', 'session' as AuthMethod)
    return next()
  }
}
