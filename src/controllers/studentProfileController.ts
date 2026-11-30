import { createHmac } from "node:crypto";
import type { RequestHandler } from "express";
import type { Pool } from "pg";
import { z } from "zod";

const preferences = z.object({
  name: z.string().trim().max(80),
  nickname: z.string().trim().min(3).max(32).regex(/^[\p{L}\p{N} _-]+$/u),
  country: z.string().regex(/^[A-Z]{2}$/),
  examDate: z.string().date().nullable(),
  showRealName: z.boolean(),
  marketingOptIn: z.boolean(),
  checklist: z.array(z.number().int().min(0).max(5)).max(6),
}).strict();
const defaults = { name: "", country: "IN", examDate: null, showRealName: false, marketingOptIn: false, checklist: [] };

export function createStudentProfileController(pool: Pool, secret: string) {
  const codeFor = (email: string) => createHmac("sha256", secret).update("referral:" + email).digest("hex").slice(0, 16);
  async function profile(email: string) {
    const result = await pool.query<z.infer<typeof preferences> & { planId: string; planExpiresAt: Date | null }>(
      `SELECT name, nickname, country, exam_date::text AS "examDate", show_real_name AS "showRealName",
          marketing_opt_in AS "marketingOptIn", checklist, plan_id AS "planId", plan_expires_at AS "planExpiresAt"
        FROM student_profiles WHERE email=$1`,
      [email],
    );
    const row = result.rows[0] ?? { ...defaults, nickname: "", planId: "free", planExpiresAt: null };
    const nickname = row.nickname || "Surgeon " + codeFor(email).slice(0, 6).toUpperCase();
    const active = row.planExpiresAt && new Date(row.planExpiresAt).getTime() > Date.now();
    return { ...row, email, nickname, planId: active ? row.planId : "free", planExpiresAt: active ? row.planExpiresAt : null };
  }
  const get: RequestHandler = async (_req, res) => res.json(await profile(res.locals.student.email));
  const update: RequestHandler = async (req, res) => {
    const patch = preferences.partial().safeParse(req.body);
    if (!patch.success || !Object.keys(patch.data).length) {
      res.status(422).json({ error: "Provide valid profile fields." });
      return;
    }
    const email = res.locals.student.email as string;
    await pool.query("INSERT INTO student_profiles (email) VALUES ($1) ON CONFLICT (email) DO NOTHING", [email]);
    const columns = { name: "name", nickname: "nickname", country: "country", examDate: "exam_date", showRealName: "show_real_name", marketingOptIn: "marketing_opt_in", checklist: "checklist" } as const;
    const keys = Object.keys(patch.data) as (keyof typeof columns)[];
    const values = keys.map(key => key === "checklist" ? JSON.stringify(patch.data[key]) : patch.data[key]);
    await pool.query(
      `UPDATE student_profiles SET ${keys.map((key, i) => `${columns[key]}=$${i + 2}${key === "checklist" ? "::jsonb" : ""}`).join(",")} WHERE email=$1`,
      [email, ...values],
    );
    res.json(await profile(email));
  };
  const devices: RequestHandler = async (_req, res) => {
    const rows = await pool.query<{ id: string | null; label: string; lastSeen: Date; current: boolean }>(
      `SELECT device_id AS id, device_label AS label, last_seen AS "lastSeen", token=$2 AS current
       FROM student_sessions WHERE email=$1 AND revoked_at IS NULL AND expires_at>now() ORDER BY last_seen DESC`,
      [res.locals.student.email, res.locals.studentToken],
    );
    res.json(rows.rows);
  };
  const revokeDevice: RequestHandler = async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) { res.status(422).json({ error: "Choose a device." }); return; }
    const result = await pool.query(
      "UPDATE student_sessions SET revoked_at=now() WHERE email=$1 AND device_id=$2 AND token<>$3 AND revoked_at IS NULL RETURNING device_id",
      [res.locals.student.email, id.data, res.locals.studentToken],
    );
    if (!result.rows.length) { res.status(404).json({ error: "That device is unavailable." }); return; }
    res.json({ ok: true });
  };
  const referral: RequestHandler = async (_req, res) => {
    const email = res.locals.student.email as string;
    const code = codeFor(email);
    await pool.query(
      "INSERT INTO student_profiles (email,referral_code) VALUES ($1,$2) ON CONFLICT (email) DO UPDATE SET referral_code=EXCLUDED.referral_code",
      [email, code],
    );
    const result = await pool.query<{ total: string }>("SELECT count(*) AS total FROM student_profiles WHERE referred_by=$1", [email]);
    res.json({ code, signups: Number(result.rows[0].total) });
  };
  const exportData: RequestHandler = async (_req, res) => {
    const email = res.locals.student.email as string;
    const queries = {
      studyPlan: "SELECT version, plan FROM student_study_plans WHERE owner_email=$1",
      practice: "SELECT question_id, selected_option, answered_at FROM student_practice_answers WHERE owner_email=$1",
      bookmarks: "SELECT question_id, saved_at FROM student_question_bookmarks WHERE owner_email=$1",
      readingProgress: "SELECT chapter_id, updated_at, revision, section_id FROM student_chapter_progress WHERE owner_email=$1",
      recallProgress: "SELECT source, question_id, selected, attempts, due_at FROM student_recall_progress WHERE owner_email=$1",
      mocks: "SELECT id, payload->'answers' AS answers, payload->>'status' AS status FROM custom_attempts WHERE owner_email=$1",
    };
    const data = await Promise.all(Object.entries(queries).map(async ([key, sql]) => [key, (await pool.query(sql, [email])).rows]));
    res.json({ profile: await profile(email), ...Object.fromEntries(data) });
  };
  return { get, update, devices, revokeDevice, referral, exportData };
}
