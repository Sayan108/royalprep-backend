import type { RequestHandler } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import type { Attempt } from "../models/attempt.js";
import { recordStudyQuestion } from "../services/studyActivity.js";

const day = 86_400_000;
const isoDay = (time: number) => new Date(time).toISOString().slice(0, 10);
type RecallProgress = { id: string; selected: number | null; correct: boolean | null; attempts: number; box: number; dueAt: string };
type Recall = { id: string; stem: string; options: string[]; correct: number; explanation: string; topic: string };
const recallSource = z.enum(["recall", "fawzia"]);
const gradeSchema = z.object({ grade: z.number().int().min(0).max(3) }).strict();

export function createStudentActivityController(pool: Pool) {
  const recallProgress: RequestHandler = async (req, res) => {
    const source = recallSource.safeParse(req.params.source);
    if (!source.success) { res.status(422).json({ error: "Choose a recall bank." }); return; }
    const result = await pool.query<RecallProgress>(
      `SELECT question_id AS id,selected,is_correct AS correct,attempts,review_box AS box,due_at AS "dueAt"
       FROM student_recall_progress WHERE owner_email=$1 AND source=$2`,
      [res.locals.student.email, source.data],
    );
    res.json(result.rows.map(row => ({ ...row, dueAt: Number(row.dueAt) })));
  };
  const recallReview: RequestHandler = async (req, res) => {
    const source = recallSource.safeParse(req.params.source);
    if (!source.success) { res.status(422).json({ error: "Choose a recall bank." }); return; }
    const now = Date.now();
    const result = await pool.query<{ content: Recall }>(
      `SELECT q.content FROM handover_recall_questions q JOIN student_recall_progress p ON q.id=p.question_id AND q.source=p.source
       WHERE p.owner_email=$1 AND p.source=$2 AND p.due_at<=$3
       ${res.locals.limitedCourseAccess ? "AND q.id IN (SELECT id FROM handover_recall_questions WHERE source=$2 ORDER BY id LIMIT 10)" : ""}
       ORDER BY p.due_at,q.id LIMIT 20`,
      [res.locals.student.email, source.data, now],
    );
    res.json(result.rows.map(row => row.content));
  };
  const answerRecall: RequestHandler = async (req, res) => {
    const source = recallSource.safeParse(req.params.source);
    const id = z.string().min(1).max(120).safeParse(req.params.id);
    const body = z.object({ selected: z.number().int().min(0).max(4) }).strict().safeParse(req.body);
    if (!source.success || !id.success || !body.success) { res.status(422).json({ error: "Choose an available answer." }); return; }
    const result = await pool.query<{ content: Recall }>(
      "SELECT content FROM handover_recall_questions WHERE source=$1 AND id=$2" +
      (res.locals.limitedCourseAccess ? " AND id IN (SELECT id FROM handover_recall_questions WHERE source=$1 ORDER BY id LIMIT 10)" : ""),
      [source.data, id.data],
    );
    const question = result.rows[0]?.content;
    if (!question || body.data.selected >= question.options.length) { res.status(404).json({ error: "That recall question or option is unavailable." }); return; }
    const now = Date.now(), correct = question.correct === body.data.selected;
    const email = res.locals.student.email as string;
    const saved = await pool.query<RecallProgress>(
      `INSERT INTO student_recall_progress (owner_email,source,question_id,selected,is_correct,attempts,review_box,due_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,$7,$8)
       ON CONFLICT (owner_email,source,question_id) DO UPDATE SET selected=EXCLUDED.selected,is_correct=EXCLUDED.is_correct,
       attempts=student_recall_progress.attempts+1,review_box=EXCLUDED.review_box,due_at=EXCLUDED.due_at,updated_at=EXCLUDED.updated_at
       RETURNING question_id AS id,selected,is_correct AS correct,attempts,review_box AS box,due_at AS "dueAt"`,
      [email, source.data, id.data, body.data.selected, correct, correct ? 1 : 0, correct ? now + day : now, now],
    );
    await recordStudyQuestion(pool, email, source.data, id.data, now);
    res.json({ ...saved.rows[0], dueAt: Number(saved.rows[0].dueAt), answer: question.correct, explanation: question.explanation });
  };
  const gradeRecall: RequestHandler = async (req, res) => {
    const source = recallSource.safeParse(req.params.source);
    const id = z.string().min(1).max(120).safeParse(req.params.id);
    const grade = gradeSchema.safeParse(req.body);
    if (!source.success || !id.success || !grade.success) { res.status(422).json({ error: "Choose a flashcard rating." }); return; }
    const email = res.locals.student.email as string;
    const row = (await pool.query<{ review_box: number; updated_at: string }>("SELECT review_box,updated_at FROM student_recall_progress WHERE owner_email=$1 AND source=$2 AND question_id=$3", [email, source.data, id.data])).rows[0];
    if (!row) { res.status(404).json({ error: "Review this question in the recall bank first." }); return; }
    const rating = grade.data.grade;
    const box = Math.min(5, rating === 0 ? 0 : rating === 1 ? Math.max(1, row.review_box) : row.review_box + rating - 1);
    const now = Date.now();
    const dueAt = now + (box === 0 ? 600_000 : [0, 1, 3, 7, 21, 60][box] * day);
    const updated = await pool.query(
      "UPDATE student_recall_progress SET review_box=$4,due_at=$5,updated_at=$6 WHERE owner_email=$1 AND source=$2 AND question_id=$3 AND updated_at=$7 RETURNING question_id",
      [email, source.data, id.data, box, dueAt, now, row.updated_at],
    );
    if (!updated.rows.length) { res.status(409).json({ error: "This card changed in another session. Reload your deck." }); return; }
    res.json({ id: id.data, box, dueAt });
  };
  const inbox: RequestHandler = async (_req, res) => {
    const result = await pool.query(
      `SELECT n.id,n.title,n.body,n.created_at AS "createdAt",r.notification_id IS NOT NULL AS read
       FROM notifications n LEFT JOIN student_notification_reads r ON r.notification_id=n.id AND r.owner_email=$1
       ORDER BY n.created_at DESC LIMIT 100`, [res.locals.student.email],
    );
    res.json(result.rows);
  };
  const markNotification: RequestHandler = async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    const body = z.object({ read: z.boolean() }).strict().safeParse(req.body);
    if (!id.success || !body.success) { res.status(422).json({ error: "Choose a notification and read state." }); return; }
    const email = res.locals.student.email as string;
    if (body.data.read)
      await pool.query(`INSERT INTO student_notification_reads (owner_email,notification_id)
        SELECT $1,id FROM notifications WHERE id=$2 ON CONFLICT (owner_email,notification_id) DO NOTHING`, [email, id.data]);
    else await pool.query("DELETE FROM student_notification_reads WHERE owner_email=$1 AND notification_id=$2", [email, id.data]);
    res.json(body.data);
  };
  const markInbox: RequestHandler = async (_req, res) => {
    await pool.query(`INSERT INTO student_notification_reads (owner_email,notification_id)
      SELECT $1,id FROM notifications ORDER BY created_at DESC LIMIT 100
      ON CONFLICT (owner_email,notification_id) DO NOTHING`, [res.locals.student.email]);
    res.json({ ok: true });
  };
  const goal: RequestHandler = async (req, res) => {
    const email = res.locals.student.email as string;
    let formatter: Intl.DateTimeFormat;
    try {
      formatter = new Intl.DateTimeFormat("en-CA", { timeZone: typeof req.query.tz === "string" ? req.query.tz : "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" });
    } catch {
      res.status(422).json({ error: "Choose a valid time zone." });
      return;
    }
    function localDay(time: number) {
      const parts = formatter.formatToParts(time);
      const part = (type: string) => parts.find(item => item.type === type)?.value;
      return `${part("year")}-${part("month")}-${part("day")}`;
    }
    const now = Date.now(), from = now - 368 * day, today = localDay(now);
    type Submitted = { time: Date; answers: Record<string, number> };
    const [practice, attempts, quizzes, mocks, events] = await Promise.all([
      pool.query<{ time: string; id: string }>("SELECT answered_at AS time,question_id AS id FROM student_practice_answers WHERE owner_email=$1 AND answered_at>=$2", [email, from]),
      pool.query<{ payload: Attempt }>("SELECT payload FROM custom_attempts WHERE owner_email=$1", [email]),
      pool.query<Submitted>("SELECT submitted_at AS time,answers FROM daily_quiz_attempts WHERE owner_email=$1 AND submitted_at>=$2", [email, new Date(from)]),
      pool.query<Submitted>("SELECT submitted_at AS time,answers FROM daily_mock_results WHERE owner_email=$1 AND submitted_at>=$2", [email, new Date(from)]),
      pool.query<{ date: string; source: string; id: string; total: number; time: Date | null }>("SELECT to_char(event_date, 'YYYY-MM-DD') AS date,source,event_id AS id,total,answered_at AS time FROM student_goal_events WHERE owner_email=$1 AND event_date>=$2", [email, isoDay(from)]),
    ]);
    const totals = new Map<string, number>();
    const bySource: Record<string, number> = {};
    function add(date: string, source: string, count: number) {
      if (!count) return;
      totals.set(date, (totals.get(date) ?? 0) + count);
      if (date === today) bySource[source] = (bySource[source] ?? 0) + count;
    }
    const practiceDates = new Map(practice.rows.map(row => [isoDay(Number(row.time)) + ":" + row.id, Number(row.time)]));
    for (const row of events.rows) {
      const saved = row.source === "practice" ? practiceDates.get(row.date + ":" + row.id) : undefined;
      const time = row.time?.getTime() ?? saved;
      const source = row.source === "practice" ? "Chapter practice" : row.source === "recall" ? "Recalls" : "Fawzia sheet";
      add(time === undefined ? row.date : localDay(time), source, row.total);
      if (row.source === "practice") practiceDates.delete(row.date + ":" + row.id);
    }
    for (const time of practiceDates.values()) add(localDay(time), "Chapter practice", 1);
    for (const { payload } of attempts.rows) if (payload.submittedAt) {
      const source = payload.fingerprint.startsWith("grand:") ? "Grand Mock" : payload.mockId ? "Mocks" : "Custom mocks";
      add(localDay(payload.submittedAt), source, Object.keys(payload.answers).length);
    }
    for (const row of quizzes.rows) add(localDay(row.time.getTime()), "Daily quiz", Object.keys(row.answers).length);
    for (const row of mocks.rows) add(localDay(row.time.getTime()), "Daily Mock", Object.keys(row.answers).length);
    const target = 100, done = totals.get(today) ?? 0;
    const date = Date.parse(today + "T00:00:00Z");
    let streak = 0, offset = done >= target ? 0 : 1;
    while (offset < 366 && (totals.get(isoDay(date - offset * day)) ?? 0) >= target) { streak++; offset++; }
    res.json({ done, target, streak, bySource });
  };
  return { recallProgress, recallReview, answerRecall, gradeRecall, inbox, markNotification, markInbox, goal };
}
