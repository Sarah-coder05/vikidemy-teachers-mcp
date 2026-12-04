/**
 * COPY THIS FILE INTO THE MAIN VIKIDEMY TEACHERS APP (not this connector).
 * Path in that app: app/oauth/consent/page.tsx
 *
 * Supabase Auth (OAuth 2.1 server) sends the tutor here when Claude or
 * ChatGPT asks to connect. The tutor must already be signed in to the app;
 * the page shows who is asking and lets them allow or deny.
 *
 * Replace createClient below with your app's existing server Supabase helper
 * (often `@/lib/supabase/server` or `@/utils/supabase/server`) if you have one.
 */
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createServerClient } from "@supabase/ssr";

const LOGIN_PATH = "/login"; // change to your app's sign-in route

async function createClient() {
  const cookieStore = await cookies();
  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll: () => cookieStore.getAll(),
        setAll: (toSet) => {
          try {
            toSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options));
          } catch {
            // Called from a Server Component; middleware refreshes the session.
          }
        },
      },
    },
  );
}

async function decide(formData: FormData) {
  "use server";
  const authorizationId = String(formData.get("authorization_id") ?? "");
  const approve = formData.get("decision") === "approve";
  const supabase = await createClient();

  const { data, error } = approve
    ? await supabase.auth.oauth.approveAuthorization(authorizationId, { skipBrowserRedirect: true })
    : await supabase.auth.oauth.denyAuthorization(authorizationId, { skipBrowserRedirect: true });

  if (error || !data) throw new Error(error?.message ?? "Could not complete the request");
  redirect(data.redirect_url);
}

export default async function OAuthConsentPage({
  searchParams,
}: {
  searchParams: Promise<{ authorization_id?: string }>;
}) {
  const { authorization_id: authorizationId } = await searchParams;
  if (!authorizationId) return <p>Missing authorization request.</p>;

  const supabase = await createClient();
  const { data: claims } = await supabase.auth.getClaims();
  if (!claims?.claims) {
    const back = `/oauth/consent?authorization_id=${encodeURIComponent(authorizationId)}`;
    redirect(`${LOGIN_PATH}?next=${encodeURIComponent(back)}`);
  }

  const { data, error } = await supabase.auth.oauth.getAuthorizationDetails(authorizationId);
  if (error || !data) return <p>This connection request has expired. Start again from Claude or ChatGPT.</p>;

  // Already approved before: go straight back to the client.
  if (!("authorization_id" in data)) redirect(data.redirect_url);

  // Only tutor accounts can connect.
  const { data: teacher } = await supabase.from("teachers").select("full_name").maybeSingle();
  if (!teacher) return <p>Only Vikidemy Teachers tutor accounts can connect to this app.</p>;

  return (
    <main style={{ maxWidth: 440, margin: "64px auto", padding: "0 16px", fontFamily: "system-ui, sans-serif" }}>
      <h1 style={{ fontSize: 22 }}>Connect {data.client.name} to Vikidemy Teachers?</h1>
      <p>
        Signed in as <strong>{data.user.email}</strong>.
      </p>
      <p>{data.client.name} will be able to:</p>
      <ul>
        <li>See your class schedule, students and their remaining credits</li>
        <li>See your earnings and reviews</li>
        <li>Accept or decline class requests when you ask it to</li>
      </ul>
      <p style={{ fontSize: 14, color: "#555" }}>
        It can&apos;t take payments, change prices or cancel classes. You can disconnect it any time
        from {data.client.name}&apos;s settings.
      </p>
      <form action={decide} style={{ display: "flex", gap: 12, marginTop: 24 }}>
        <input type="hidden" name="authorization_id" value={data.authorization_id} />
        <button name="decision" value="approve" type="submit">Allow</button>
        <button name="decision" value="deny" type="submit">Deny</button>
      </form>
    </main>
  );
}
