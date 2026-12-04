import { metadataCorsOptionsRequestHandler, protectedResourceHandler } from "mcp-handler";
import { AUTH_ISSUER } from "@/lib/supabase";

// RFC 9728 metadata, served at /.well-known/oauth-protected-resource and
// /.well-known/oauth-protected-resource/mcp (clients try either). It tells
// Claude / ChatGPT that Supabase Auth, running as an OAuth 2.1 server,
// issues the tokens for this connector.
export function GET(req: Request) {
  return protectedResourceHandler({ authServerUrls: [AUTH_ISSUER()] })(req);
}

export const OPTIONS = metadataCorsOptionsRequestHandler();
