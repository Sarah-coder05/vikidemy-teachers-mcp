import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { AuthInfo } from "@modelcontextprotocol/server";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

export const SUPABASE_URL = () => requireEnv("NEXT_PUBLIC_SUPABASE_URL").replace(/\/$/, "");
const SUPABASE_KEY = () => requireEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY");

/** Issuer of the OAuth tokens: Supabase Auth acting as an OAuth 2.1 server. */
export const AUTH_ISSUER = () => `${SUPABASE_URL()}/auth/v1`;

const noSession = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };

/** Used only to verify tokens. */
function anonClient(): SupabaseClient {
  return createClient(SUPABASE_URL(), SUPABASE_KEY(), { auth: noSession });
}

/**
 * A client that acts as the signed-in tutor. Every query goes through the
 * database's RLS policies, so a tutor can only ever read their own rows.
 */
export function clientForToken(token: string): SupabaseClient {
  return createClient(SUPABASE_URL(), SUPABASE_KEY(), {
    auth: noSession,
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
}

/**
 * Checks the bearer token Claude / ChatGPT sends. Returns undefined for
 * anything that isn't a valid, signed-in Supabase user token; withMcpAuth
 * then answers 401 and the client starts the OAuth flow.
 */
export async function verifySupabaseToken(
  _req: Request,
  bearerToken?: string,
): Promise<AuthInfo | undefined> {
  if (!bearerToken) return undefined;

  const { data, error } = await anonClient().auth.getClaims(bearerToken);
  if (error || !data?.claims) return undefined;

  const claims = data.claims as Record<string, unknown>;
  if (claims.role !== "authenticated" || typeof claims.sub !== "string") return undefined;

  const scope = typeof claims.scope === "string" ? claims.scope : "";
  return {
    token: bearerToken,
    clientId: typeof claims.client_id === "string" ? claims.client_id : "unknown",
    scopes: scope ? scope.split(" ") : [],
    expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
    extra: { userId: claims.sub },
  };
}
