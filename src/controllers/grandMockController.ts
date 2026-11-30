import { createHash, randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import type { Pool } from "pg";
import { attemptView, type Attempt } from "../models/attempt.js";
import type { Question } from "../models/question.js";
import { handoverId } from "../services/handoverId.js";
import { chapterPlacement } from "../services/syllabus.js";

const day = 86_400_000;
const week = day * 7;
export function grandMockWindow(now = Date.now()) {
  const date = new Date(now);
  let opensAt = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - date.getUTCDay(), 6);
  if (opensAt > now) opensAt -= week;
  return { date: new Date(opensAt).toISOString().slice(0, 10), opensAt, closesAt: opensAt + day, nextOpensAt: opensAt + week };
}

export function createGrandMockController(pool: Pool) {
  const info: RequestHandler = async (_req, res) => {
    const schedule = grandMockWindow();
    const email = res.locals.student?.email;
    const result = email ? await pool.query<{ attempt_id: string }>(
      "SELECT attempt_id FROM grand_mock_entries WHERE event_date=$1 AND owner_email=$2", [schedule.date, email],
    ) : undefined;
    res.json({ ...schedule, count: 180, minutes: 180, attemptId: result?.rows[0]?.attempt_id ?? null, serverTime: Date.now() });
  };
  const start: RequestHandler = async (_req, res) => {
    const now = Date.now();
    const schedule = grandMockWindow(now);
    const email = res.locals.student.email as string;
    const saved = await pool.query<{ payload: Attempt }>(
      "SELECT a.payload FROM grand_mock_entries e JOIN custom_attempts a ON a.id=e.attempt_id WHERE e.event_date=$1 AND e.owner_email=$2",
      [schedule.date, email],
    );
    if (saved.rows[0]) { res.json(attemptView(saved.rows[0].payload, now)); return; }
    if (now >= schedule.closesAt) { res.status(409).json({ error: "The ranked Grand Mock window is closed." }); return; }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      let paper = (await client.query<{ questions: Question[] }>("SELECT questions FROM grand_mock_events WHERE event_date=$1", [schedule.date])).rows[0];
      if (!paper) {
        const bank = await client.query<Question & { chapterCode: string | null }>(
          `SELECT q.id,q.version,q.chapter,q.stem,q.options,q.correct,q.explanation,q.published,s.content->>'chapter' AS "chapterCode"
           FROM questions q LEFT JOIN handover_question_sources s ON s.question_id=q.id WHERE q.published=true ORDER BY q.id`,
        );
        const paperOne = bank.rows.flatMap(({ chapterCode, ...question }) => {
          const placement = chapterPlacement(question.chapter) ?? chapterPlacement(question.chapter, chapterCode ?? undefined);
          return placement?.paper === 1 ? [question] : [];
        });
        if (paperOne.length < 180) {
          await client.query("ROLLBACK");
          res.status(503).json({ error: "A full Paper 1 bank is needed to open the Grand Mock." });
          return;
        }
        const ranked = paperOne.map(question => ({ question, order: createHash("sha256").update(schedule.date + question.id).digest("hex") }));
        const questions = ranked.sort((a, b) => a.order.localeCompare(b.order)).slice(0, 180).map(item => item.question);
        await client.query("INSERT INTO grand_mock_events (event_date,questions) VALUES ($1,$2::jsonb) ON CONFLICT (event_date) DO NOTHING", [schedule.date, JSON.stringify(questions)]);
        paper = (await client.query<{ questions: Question[] }>("SELECT questions FROM grand_mock_events WHERE event_date=$1", [schedule.date])).rows[0];
      }
      const attempt: Attempt = {
        id: randomUUID(), requestId: handoverId(`grand:${schedule.date}:${email}`), fingerprint: "grand:" + schedule.date,
        version: 1, status: "active", createdAt: now, deadline: Math.min(now + 180 * 60_000, schedule.closesAt),
        submittedAt: null, questions: paper.questions, answers: {}, flags: [],
      };
      await client.query(
        `INSERT INTO custom_attempts (id,owner_email,request_id,fingerprint,payload) VALUES ($1,$2,$3,$4,$5::jsonb)
         ON CONFLICT (owner_email,request_id) DO NOTHING`, [attempt.id, email, attempt.requestId, attempt.fingerprint, JSON.stringify(attempt)],
      );
      const current = (await client.query<{ payload: Attempt }>("SELECT payload FROM custom_attempts WHERE owner_email=$1 AND request_id=$2", [email, attempt.requestId])).rows[0].payload;
      await client.query("INSERT INTO grand_mock_entries (event_date,owner_email,attempt_id) VALUES ($1,$2,$3) ON CONFLICT (event_date,owner_email) DO NOTHING", [schedule.date, email, current.id]);
      await client.query("COMMIT");
      res.json(attemptView(current, now));
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  };
  const leaderboard: RequestHandler = async (_req, res) => {
    const schedule = grandMockWindow();
    const now = Date.now();
    const rows = await pool.query<{ payload: Attempt; name: string | null; nickname: string | null; show_real_name: boolean | null; country: string | null; email: string }>(
      `SELECT a.payload,e.owner_email AS email,p.name,p.nickname,p.show_real_name,p.country FROM grand_mock_entries e
       JOIN custom_attempts a ON a.id=e.attempt_id LEFT JOIN student_profiles p ON p.email=e.owner_email
       JOIN student_accounts u ON u.email=e.owner_email WHERE e.event_date=$1 AND u.deleted_at IS NULL`,
      [schedule.date],
    );
    const ranked = rows.rows.filter(row => row.payload.status === "submitted" || (row.payload.deadline !== null && row.payload.deadline <= now)).map(row => ({
      student: row.show_real_name && row.name ? row.name : row.nickname || `Surgeon ${handoverId("rank:" + row.payload.requestId).slice(0, 6).toUpperCase()}`,
      country: row.country,
      isMe: res.locals.student?.email === row.email,
      score: row.payload.questions.filter(question => row.payload.answers[question.id] === question.correct).length,
      seconds: Math.max(0, Math.round(((row.payload.submittedAt ?? row.payload.deadline ?? now) - row.payload.createdAt) / 1000)),
    })).sort((a, b) => b.score - a.score || a.seconds - b.seconds);
    let previousRank = 0;
    const board = ranked.map((entry, index) => {
      const previous = ranked[index - 1];
      if (!previous || previous.score !== entry.score || previous.seconds !== entry.seconds) previousRank = index + 1;
      return { rank: previousRank, ...entry };
    });
    const me = board.find(row => row.isMe);
    res.json({ candidates: board.length, rows: board.slice(0, 100), me: me ?? null, percentile: me ? Math.round((board.length - me.rank) / Math.max(1, board.length - 1) * 100) || (board.length === 1 ? 100 : 0) : null });
  };
  const calendar: RequestHandler = async (_req, res) => {
    const now = Date.now();
    const current = grandMockWindow(now);
    const first = now < current.closesAt ? current.opensAt : current.nextOpensAt;
    const events = Array.from({ length: 4 }, (_, index) => grandMockWindow(first + index * week));
    const result = await pool.query<{ date: string; count: string }>(
      "SELECT to_char(event_date, 'YYYY-MM-DD') AS date, count(*) AS count FROM grand_mock_entries WHERE event_date BETWEEN $1 AND $2 GROUP BY event_date",
      [events[0].date, events[events.length - 1].date],
    );
    const entries = new Map(result.rows.map(row => [row.date, Number(row.count)]));
    res.json(events.map(event => ({ ...event, count: 180, entries: entries.get(event.date) ?? 0 })));
  };
  return { info, start, leaderboard, calendar };
}
