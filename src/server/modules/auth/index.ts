// Supabase auth helpers
import { createServerClient, parseCookieHeader } from '@supabase/ssr'
import type { Context } from 'hono'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createSupabaseClient(c: Context<any>) {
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
