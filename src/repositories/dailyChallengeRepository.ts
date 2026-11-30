import { createHash, createHmac } from "node:crypto";
import type { Pool } from "pg";
import type { Question } from "../models/question.js";

export class DailyInvalidAnswer extends Error {}
export class DailyUnavailable extends Error {}
export class DailyExpired extends Error {}

type Kind = "quiz" | "mock";
type DailyAttempt = {
  answers: Record<string, number>;
  score: number | null;
  total: number | null;
  submittedAt: Date | null;
  startedAt: Date;
};
const attemptTable = (kind: Kind) =>
  kind === "quiz" ? "daily_quiz_attempts" : "daily_mock_results";
const attemptColumns = 'answers, score, total, submitted_at AS "submittedAt", started_at AS "startedAt"';
const windowEnd = (kind: Kind, date: string) => Date.parse(date + "T00:00:00Z") + 86_400_000 + (kind === "mock" ? 21_600_000 : 0);
const deadlineFor = (kind: Kind, attempt: DailyAttempt, durationMinutes: number, date: string) =>
  Math.min(new Date(attempt.startedAt).getTime() + durationMinutes * 60_000, windowEnd(kind, date));
const scoreAnswers = (questions: Question[], answers: Record<string, number>) =>
  questions.reduce((sum, question) => sum + (answers[question.id] === question.correct ? 1 : 0), 0);

export function createDailyChallengeRepository(pool: Pool, secret: string) {
  async function challenge(kind: Kind, date: string) {
    const read = () => pool.query<{
      question_ids: string[];
      duration_minutes: number;
    }>(
      "SELECT question_ids, duration_minutes FROM daily_challenges WHERE challenge_date=$1 AND kind=$2",
      [date, kind],
    );
    let { rows } = await read();
    if (!rows[0]) {
      const questions = await pool.query<{ id: string }>(
        "SELECT id FROM questions WHERE published=true ORDER BY id",
      );
      if (questions.rows.length < 5)
        throw new DailyUnavailable(
          "At least five published questions are required for daily challenges.",
        );
      const ids = questions.rows.map(({ id }) => ({ id, sort: createHash("sha256").update(`${kind}:${date}:${id}`).digest("hex") }))
        .sort((a, b) => a.sort.localeCompare(b.sort)).slice(0, kind === "quiz" ? 20 : 25).map(item => item.id);
      await pool.query(
        `INSERT INTO daily_challenges (challenge_date, kind, question_ids, duration_minutes) VALUES ($1,$2,$3::jsonb,$4)
         ON CONFLICT (challenge_date,kind) DO NOTHING`,
        [date, kind, JSON.stringify(ids), kind === "quiz" ? Math.max(ids.length, 10) : ids.length],
      );
      ({ rows } = await read());
    }
    return {
      questionIds: rows[0].question_ids,
      durationMinutes: rows[0].duration_minutes,
    };
  }
  async function questions(ids: string[]) {
    const result = await pool.query<Question>(
      `SELECT id,version,chapter,published,stem,options,correct,explanation,source FROM questions
       WHERE published=true AND id IN (${ids.map((_, index) => "$" + (index + 1)).join(",")})`, ids,
    );
    return ids
      .map((id) => result.rows.find((question) => question.id === id))
      .filter((question): question is Question => Boolean(question));
  }
  async function loadAttempt(kind: Kind, date: string, owner: string, start = false) {
    const table = attemptTable(kind);
    if (start) {
      await pool.query(
        `INSERT INTO ${table} (owner_email,challenge_date) VALUES ($1,$2)
         ON CONFLICT (owner_email,challenge_date) DO NOTHING`,
        [owner, date],
      );
    }
    const result = await pool.query<DailyAttempt>(
      `SELECT ${attemptColumns} FROM ${table} WHERE owner_email=$1 AND challenge_date=$2`,
      [owner, date],
    );
    return result.rows[0];
  }
  function resultFor(attempt: DailyAttempt, found: Question[]) {
    if (!attempt.submittedAt) return null;
    return {
      score: attempt.score ?? scoreAnswers(found, attempt.answers),
      total: attempt.total ?? found.length,
    };
  }
  function validate(found: Question[], answers: Record<string, number>) {
    for (const [id, option] of Object.entries(answers)) {
      const question = found.find((value) => value.id === id);
      if (!question || option >= question.options.length) throw new DailyInvalidAnswer();
    }
  }
  return {
    async adminChallenges() {
      const result = await pool.query(
        'SELECT challenge_date AS date, kind, question_ids AS "questionIds", duration_minutes AS "durationMinutes" FROM daily_challenges ORDER BY challenge_date DESC, kind',
      );
      return result.rows;
    },
    async saveChallenge(
      date: string,
      kind: "quiz" | "mock",
      questionIds: string[],
      durationMinutes: number,
    ) {
      await pool.query(
        `INSERT INTO daily_challenges (challenge_date,kind,question_ids,duration_minutes) VALUES ($1,$2,$3::jsonb,$4)
        ON CONFLICT (challenge_date,kind) DO UPDATE SET question_ids=EXCLUDED.question_ids,duration_minutes=EXCLUDED.duration_minutes`,
        [date, kind, JSON.stringify(questionIds), durationMinutes],
      );
    },
    async get(kind: Kind, date: string, owner: string) {
      const item = await challenge(kind, date);
      const found = await questions(item.questionIds);
      if (!found.length) throw new DailyUnavailable("No questions are available for this challenge.");
      let attempt = await loadAttempt(kind, date, owner, true);
      const deadline = deadlineFor(kind, attempt, item.durationMinutes, date);
      if (!attempt.submittedAt && Date.now() >= deadline) {
        const result = await pool.query<DailyAttempt>(`UPDATE ${attemptTable(kind)} SET score=$3,total=$4,submitted_at=$5
          WHERE owner_email=$1 AND challenge_date=$2 AND submitted_at IS NULL RETURNING ${attemptColumns}`,
          [owner, date, scoreAnswers(found, attempt.answers), found.length, new Date(deadline)]);
        attempt = result.rows[0] ?? await loadAttempt(kind, date, owner);
      }
      return {
        date,
        kind,
        durationMinutes: item.durationMinutes,
        deadline,
        serverTime: Date.now(),
        questions: found.map(
          ({ id, version, chapter, stem, options, correct, explanation }) => ({
            id,
            version,
            chapter,
            stem,
            options,
            ...(attempt.submittedAt ? { correct, explanation } : {}),
          }),
        ),
        attempt: {
          answers: attempt.answers,
          submittedAt: attempt.submittedAt,
          result: resultFor(attempt, found),
        },
      };
    },
    async save(kind: Kind, date: string, owner: string, answers: Record<string, number>) {
      const item = await challenge(kind, date);
      const found = await questions(item.questionIds);
      validate(found, answers);
      const attempt = await loadAttempt(kind, date, owner);
      if (!attempt || attempt.submittedAt) throw new DailyExpired("This challenge is unavailable for saving.");
      const deadline = deadlineFor(kind, attempt, item.durationMinutes, date);
      const result = await pool.query(`UPDATE ${attemptTable(kind)} SET answers=$3::jsonb WHERE owner_email=$1 AND challenge_date=$2
        AND submitted_at IS NULL AND now()<$4 RETURNING owner_email`, [owner, date, JSON.stringify(answers), new Date(deadline)]);
      if (!result.rows.length) throw new DailyExpired("The time limit for this challenge has passed.");
    },
    async submit(
      kind: Kind,
      date: string,
      owner: string,
      answers: Record<string, number>,
    ) {
      const item = await challenge(kind, date);
      const found = await questions(item.questionIds);
      if (!found.length) throw new DailyUnavailable("No questions are available for this challenge.");
      const attempt = await loadAttempt(kind, date, owner);
      if (!attempt) throw new DailyExpired("Open the daily challenge before submitting.");
      const existing = resultFor(attempt, found);
      if (existing) return { ...existing, date, kind };
      const deadline = deadlineFor(kind, attempt, item.durationMinutes, date);
      if (Date.now() >= deadline) throw new DailyExpired("The time limit for this challenge has passed.");
      validate(found, answers);
      const result = await pool.query<DailyAttempt>(
        `UPDATE ${attemptTable(kind)} SET answers=$3::jsonb, score=$4, total=$5, submitted_at=now()
         WHERE owner_email=$1 AND challenge_date=$2 AND submitted_at IS NULL AND now() < $6
         RETURNING ${attemptColumns}`,
        [owner, date, JSON.stringify(answers), scoreAnswers(found, answers), found.length, new Date(deadline)],
      );
      const saved = resultFor(result.rows[0] ?? await loadAttempt(kind, date, owner), found);
      if (!saved) throw new DailyExpired("The time limit for this challenge has passed.");
      return { ...saved, date, kind };
    },
    async leaderboard(date: string) {
      const result = await pool.query<{ score: number; owner_email: string }>(
        "SELECT score, owner_email FROM daily_mock_results WHERE challenge_date=$1 AND submitted_at IS NOT NULL ORDER BY score DESC, submitted_at ASC LIMIT 100",
        [date],
      );
      return result.rows.map((row, index) => ({
        rank: index + 1,
        score: row.score,
        student: "Student " + createHmac("sha256", secret)
          .update(`daily-mock:${date}:${row.owner_email}`).digest("hex").slice(0, 8).toUpperCase(),
      }));
    },
  };
}
