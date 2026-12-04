import type { McpServer } from "@modelcontextprotocol/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { clientForToken } from "./supabase";
import {
  addDays,
  formatDate,
  formatDateTime,
  naira,
  parseLocalDate,
  startOfDayInZone,
  todayInZone,
} from "./format";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

type Teacher = {
  id: string;
  full_name: string | null;
  timezone: string;
  public_slug: string | null;
  is_public: boolean;
  accepts_requests: boolean;
  class_price_ngn: number | null;
};

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const text = (t: string): ToolResult => ({ content: [{ type: "text", text: t }] });
const fail = (t: string): ToolResult => ({ content: [{ type: "text", text: t }], isError: true });

const dateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

/** Context for one tool call: a tutor-scoped DB client and the tutor's row. */
async function forTutor(ctx: unknown): Promise<{ db: SupabaseClient; teacher: Teacher } | ToolResult> {
  const token = (ctx as { http?: { authInfo?: { token?: string } } }).http?.authInfo?.token;
  if (!token) return fail("Not signed in. Reconnect the Vikidemy Teachers connector.");

  const db = clientForToken(token);
  const { data, error } = await db
    .from("teachers")
    .select("id, full_name, timezone, public_slug, is_public, accepts_requests, class_price_ngn")
    .maybeSingle();

  if (error) return fail(`Could not load your account: ${error.message}`);
  if (!data) return fail("This account isn't a Vikidemy Teachers tutor account.");
  return { db, teacher: data as Teacher };
}

const isResult = (x: unknown): x is ToolResult =>
  typeof x === "object" && x !== null && "content" in x;

/**
 * Tutors can't read the `students` table directly (RLS keeps it private to
 * the parent/learner), but every payment stores the student's name for the
 * tutor. Build a student_id -> name map from those.
 */
async function studentNames(db: SupabaseClient, teacherId: string): Promise<Map<string, string>> {
  const { data } = await db
    .from("payments")
    .select("student_id, student_name, created_at")
    .eq("teacher_id", teacherId)
    .not("student_id", "is", null)
    .order("created_at", { ascending: false });

  const names = new Map<string, string>();
  for (const row of data ?? []) {
    if (row.student_id && !names.has(row.student_id)) names.set(row.student_id, row.student_name);
  }
  return names;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/** "1 class credit", "8 class credits": the wording the Vikidemy Teachers app uses everywhere. */
function classCredits(n: number) {
  return `${n} ${n === 1 ? "class credit" : "class credits"}`;
}

export function registerTools(server: McpServer) {
  // 1. Schedule ---------------------------------------------------------------
  server.registerTool(
    "get_my_schedule",
    {
      title: "Get my class schedule",
      description:
        "List the tutor's booked classes for a date range, in the tutor's own timezone. " +
        "Defaults to the next 7 days starting today.",
      inputSchema: z.object({
        from: dateString.optional().describe("First day, YYYY-MM-DD. Defaults to today."),
        days: z.number().int().min(1).max(31).default(7).describe("How many days to include (1-31)."),
        include_cancelled: z.boolean().default(false),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ from, days, include_cancelled }, ctx) => {
      const c = await forTutor(ctx);
      if (isResult(c)) return c;
      const { db, teacher } = c;
      const tz = teacher.timezone;

      const today = todayInZone(tz);
      const start = from ? parseLocalDate(from, tz) : startOfDayInZone(today.y, today.m, today.d, tz);
      const end = addDays(start, days);

      let query = db
        .from("bookings")
        .select("id, student_id, starts_at, ends_at, status, cancelled_by, rescheduled_at")
        .eq("teacher_id", teacher.id)
        .gte("starts_at", start.toISOString())
        .lt("starts_at", end.toISOString())
        .order("starts_at");
      if (!include_cancelled) query = query.eq("status", "booked");

      const { data, error } = await query;
      if (error) return fail(`Could not load bookings: ${error.message}`);
      if (!data?.length) {
        return text(`No ${include_cancelled ? "" : "booked "}classes between ${formatDate(start.toISOString(), tz)} and ${formatDate(addDays(end, -1).toISOString(), tz)}.`);
      }

      const names = await studentNames(db, teacher.id);
      const lines = data.map((b) => {
        const who = names.get(b.student_id) ?? "Student";
        const flags = [
          b.status === "cancelled" ? `cancelled by ${b.cancelled_by ?? "unknown"}` : null,
          b.rescheduled_at ? "rescheduled" : null,
        ].filter(Boolean);
        return `- ${formatDateTime(b.starts_at, tz)}: ${who}${flags.length ? ` (${flags.join(", ")})` : ""} [booking ${b.id}]`;
      });

      return text(`${data.length} class(es), times in ${tz}:\n${lines.join("\n")}`);
    },
  );

  // 2. Students and credits -------------------------------------------------
  server.registerTool(
    "list_my_students",
    {
      title: "List my students and their class credits",
      description:
        "List the tutor's students with class credits bought, used and remaining, plus each " +
        "student's next booked class. Set only_running_low to see students with 1 or fewer class credits left.",
      inputSchema: z.object({
        only_running_low: z.boolean().default(false),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ only_running_low }, ctx) => {
      const c = await forTutor(ctx);
      if (isResult(c)) return c;
      const { db, teacher } = c;

      const [{ data: balances, error }, names, { data: upcoming }] = await Promise.all([
        db.from("credit_balances").select("student_id, credits_purchased, credits_used").eq("teacher_id", teacher.id),
        studentNames(db, teacher.id),
        db
          .from("bookings")
          .select("student_id, starts_at")
          .eq("teacher_id", teacher.id)
          .eq("status", "booked")
          .gte("starts_at", new Date().toISOString())
          .order("starts_at"),
      ]);
      if (error) return fail(`Could not load class credits: ${error.message}`);

      const nextClass = new Map<string, string>();
      for (const b of upcoming ?? []) if (!nextClass.has(b.student_id)) nextClass.set(b.student_id, b.starts_at);

      const rows = (balances ?? [])
        .map((b) => ({
          id: b.student_id as string,
          name: names.get(b.student_id) ?? "Student",
          bought: b.credits_purchased as number,
          used: b.credits_used as number,
          left: (b.credits_purchased as number) - (b.credits_used as number),
        }))
        .filter((r) => !only_running_low || r.left <= 1)
        .sort((a, b) => a.left - b.left);

      if (!rows.length) {
        return text(only_running_low ? "No students are running low on class credits." : "You don't have any students with class credits yet.");
      }

      const lines = rows.map((r) => {
        const next = nextClass.get(r.id);
        return `- ${r.name}: ${classCredits(r.left)} left (${r.used} used of ${r.bought})` +
          (next ? `; next class ${formatDateTime(next, teacher.timezone)}` : "; no class booked");
      });
      return text(`${rows.length} student(s):\n${lines.join("\n")}`);
    },
  );

  // 3. Earnings -------------------------------------------------------------
  server.registerTool(
    "get_earnings",
    {
      title: "Get my earnings",
      description:
        "Sum the tutor's share of successful payments for a date range (after Paystack and Vikidemy fees). " +
        "Defaults to the current calendar month. Live and test-mode payments are reported separately.",
      inputSchema: z.object({
        from: dateString.optional().describe("Start date, YYYY-MM-DD. Defaults to the 1st of this month."),
        to: dateString.optional().describe("End date inclusive, YYYY-MM-DD. Defaults to today."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ from, to }, ctx) => {
      const c = await forTutor(ctx);
      if (isResult(c)) return c;
      const { db, teacher } = c;
      const tz = teacher.timezone;

      const today = todayInZone(tz);
      const start = from ? parseLocalDate(from, tz) : startOfDayInZone(today.y, today.m, 1, tz);
      const endExclusive = addDays(to ? parseLocalDate(to, tz) : startOfDayInZone(today.y, today.m, today.d, tz), 1);
      if (endExclusive <= start) return fail("`to` must be on or after `from`.");

      const { data, error } = await db
        .from("payments")
        .select("student_name, credits, amount_kobo, teacher_share_kobo, paystack_mode, paid_at")
        .eq("teacher_id", teacher.id)
        .eq("status", "success")
        .gte("paid_at", start.toISOString())
        .lt("paid_at", endExclusive.toISOString());
      if (error) return fail(`Could not load payments: ${error.message}`);

      const range = `${formatDate(start.toISOString(), tz)} to ${formatDate(addDays(endExclusive, -1).toISOString(), tz)}`;
      if (!data?.length) return text(`No successful payments from ${range}.`);

      const summarise = (mode: "live" | "test") => {
        const rows = data.filter((p) => p.paystack_mode === mode);
        if (!rows.length) return null;
        const share = rows.reduce((s, p) => s + p.teacher_share_kobo, 0);
        const paid = rows.reduce((s, p) => s + p.amount_kobo, 0);
        const credits = rows.reduce((s, p) => s + p.credits, 0);
        const byStudent = new Map<string, number>();
        for (const p of rows) byStudent.set(p.student_name, (byStudent.get(p.student_name) ?? 0) + p.teacher_share_kobo);
        const top = [...byStudent.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([name, kobo]) => `  - ${name}: ${naira(kobo)}`);
        return [
          `${mode === "live" ? "Live" : "Test mode (not real money)"}: you earned ${naira(share)} from ${rows.length} payment(s) ` +
            `(${credits} class credits; parents paid ${naira(paid)} in total).`,
          ...top,
        ].join("\n");
      };

      return text([`Earnings ${range}:`, summarise("live"), summarise("test")].filter(Boolean).join("\n\n"));
    },
  );

  // 4. Class requests -------------------------------------------------------
  server.registerTool(
    "list_class_requests",
    {
      title: "List class requests",
      description: "List class requests sent to the tutor from their public profile. Defaults to new (unanswered) requests.",
      inputSchema: z.object({
        status: z.enum(["new", "accepted", "declined", "all"]).default("new"),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ status, limit }, ctx) => {
      const c = await forTutor(ctx);
      if (isResult(c)) return c;
      const { db, teacher } = c;

      let query = db
        .from("class_requests")
        .select("id, name, email, subject, level, message, status, created_at")
        .eq("teacher_id", teacher.id)
        .order("created_at", { ascending: false })
        .limit(limit);
      if (status !== "all") query = query.eq("status", status);

      const { data, error } = await query;
      if (error) return fail(`Could not load requests: ${error.message}`);
      if (!data?.length) return text(status === "new" ? "No new class requests." : "No class requests found.");

      const lines = data.map((r) =>
        [
          `- ${r.name} <${r.email}>, ${formatDate(r.created_at, teacher.timezone)}, ${r.status} [request ${r.id}]`,
          r.subject || r.level ? `  Subject/level: ${[r.subject, r.level].filter(Boolean).join(", ")}` : null,
          r.message ? `  Message: ${r.message}` : null,
        ]
          .filter(Boolean)
          .join("\n"),
      );
      return text(lines.join("\n"));
    },
  );

  server.registerTool(
    "respond_to_class_request",
    {
      title: "Accept or decline a class request",
      description:
        "Mark a new class request as accepted or declined. Use the request id from list_class_requests. " +
        "Confirm with the tutor before calling. This only changes the request's status; " +
        "it does not email the requester or create a booking.",
      inputSchema: z.object({
        request_id: z.string().uuid(),
        decision: z.enum(["accepted", "declined"]),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ request_id, decision }, ctx) => {
      const c = await forTutor(ctx);
      if (isResult(c)) return c;
      const { db, teacher } = c;

      const { data, error } = await db
        .from("class_requests")
        .update({ status: decision })
        .eq("id", request_id)
        .eq("teacher_id", teacher.id)
        .eq("status", "new")
        .select("name, email")
        .maybeSingle();
      if (error) return fail(`Could not update the request: ${error.message}`);
      if (!data) return fail("No new request with that id. It may already have been answered.");

      const next =
        decision === "accepted"
          ? ` Next step: reply to ${data.email} with your booking link (get_booking_link).`
          : "";
      return text(`Marked ${data.name}'s request as ${decision}.${next}`);
    },
  );

  // 5. Reviews --------------------------------------------------------------
  server.registerTool(
    "get_my_reviews",
    {
      title: "Get my reviews and feedback",
      description:
        "Ratings, tags and written reviews learners left after classes, with the average rating. " +
        "Tags are private to the tutor; only reviews marked public appear on the profile.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).default(20),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ limit }, ctx) => {
      const c = await forTutor(ctx);
      if (isResult(c)) return c;
      const { db, teacher } = c;

      const { data, error } = await db
        .from("class_feedback")
        .select("rating, tags, review, reviewer_name, is_public, hidden_at, created_at")
        .eq("teacher_id", teacher.id)
        .order("created_at", { ascending: false })
        .limit(limit);
      if (error) return fail(`Could not load feedback: ${error.message}`);
      if (!data?.length) return text("No feedback yet.");

      const avg = data.reduce((s, f) => s + f.rating, 0) / data.length;
      const tagCounts = new Map<string, number>();
      for (const f of data) for (const t of f.tags ?? []) tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
      const tags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} (${n})`);

      const lines = data.map((f) => {
        const vis = f.hidden_at ? "hidden" : f.is_public ? "public" : "private";
        return `- ${"★".repeat(f.rating)}${"☆".repeat(5 - f.rating)} ${formatDate(f.created_at, teacher.timezone)}` +
          `${f.reviewer_name ? `, ${f.reviewer_name}` : ""} (${vis})${f.review ? `: "${f.review}"` : ""}`;
      });

      return text(
        [
          `Average ${avg.toFixed(1)}/5 across the last ${data.length} rating(s).`,
          tags.length ? `Most common tags: ${tags.join(", ")}` : null,
          lines.join("\n"),
        ]
          .filter(Boolean)
          .join("\n"),
      );
    },
  );

  // 6. Booking link ---------------------------------------------------------
  server.registerTool(
    "get_booking_link",
    {
      title: "Get my booking link and prices",
      description:
        "The tutor's public profile link, where parents book and pay through Vikidemy's normal checkout, " +
        "plus the current class price and bundle discounts. Use it when the tutor wants to send a parent a link.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const c = await forTutor(ctx);
      if (isResult(c)) return c;
      const { db, teacher } = c;

      if (!teacher.public_slug || !teacher.is_public) {
        return fail("Your profile isn't public yet. Publish it in Vikidemy Teachers first.");
      }
      const template = process.env.PROFILE_URL_TEMPLATE;
      if (!template) return fail("The connector isn't configured with PROFILE_URL_TEMPLATE.");
      const url = template.replace("{slug}", encodeURIComponent(teacher.public_slug));

      const { data: bundles } = await db
        .from("teacher_bundles")
        .select("credits, discount_percent, enabled")
        .eq("teacher_id", teacher.id)
        .eq("enabled", true)
        .order("credits");

      const price = teacher.class_price_ngn;
      const lines = [`Booking link: ${url}`];
      if (price) {
        lines.push(`Price per class: ${naira(price * 100)} (1 class credit = 1 hour of class)`);
        for (const b of bundles ?? []) {
          const total = Math.round(price * b.credits * (1 - b.discount_percent / 100));
          lines.push(`- ${classCredits(b.credits)}: ${naira(total * 100)}${b.discount_percent ? ` (${b.discount_percent}% off)` : ""}`);
        }
      }
      if (!teacher.accepts_requests) lines.push("Note: your profile is set to not accept new class requests.");
      return text(lines.join("\n"));
    },
  );
}
