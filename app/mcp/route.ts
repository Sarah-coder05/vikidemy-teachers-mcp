import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { registerTools } from "@/lib/tools";
import { verifySupabaseToken } from "@/lib/supabase";

const handler = createMcpHandler(registerTools, {
  serverInfo: { name: "vikidemy-teachers", version: "1.0.0" },
  instructions:
    "Tools for a tutor on Vikidemy Teachers: their class schedule, students and credits, " +
    "earnings, class requests, reviews and booking link. Times are in the tutor's own timezone " +
    "and money is in naira. Ask the tutor before accepting or declining a class request.",
});

// Every request must carry a valid Supabase user token. Without one the
// client gets a 401 pointing at /.well-known/oauth-protected-resource/mcp
// (whose "resource" is this /mcp endpoint, matching the URL clients connect
// to) and starts the OAuth sign-in.
const authHandler = withMcpAuth(handler, verifySupabaseToken, {
  required: true,
  resourceUrl: process.env.PUBLIC_BASE_URL,
  resourceMetadataPath: "/.well-known/oauth-protected-resource/mcp",
});

export { authHandler as GET, authHandler as POST, authHandler as DELETE };
