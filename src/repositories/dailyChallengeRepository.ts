import { createHash, createHmac } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { Question } from "../models/question.js";
import { chapterPlacement, syllabus } from "../services/syllabus.js";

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
  flags?: string[];
};
const attemptTable = (kind: Kind) =>
  kind === "quiz" ? "daily_quiz_attempts" : "daily_mock_results";
const attemptColumns = (kind: Kind) =>
  'answers, score, total, submitted_at AS "submittedAt", started_at AS "startedAt"' + (kind === "mock" ? ", flags" : "");
const windowEnd = (kind: Kind, date: string) => Date.parse(date + "T00:00:00Z") + 86_400_000 + (kind === "mock" ? 21_600_000 : 0);
const deadlineFor = (kind: Kind, attempt: DailyAttempt, durationMinutes: number, date: string) =>
  Math.min(new Date(attempt.startedAt).getTime() + durationMinutes * 60_000, windowEnd(kind, date));
const scoreAnswers = (questions: Question[], answers: Record<string, number>) =>
  questions.reduce((sum, question) => sum + (answers[question.id] === question.correct ? 1 : 0), 0);
const choose = (ids: string[], seed: string) => ids.map(id => ({
  id, order: createHash("sha256").update(`${seed}:${id}`).digest("hex"),
})).sort((a, b) => a.order.localeCompare(b.order)).map(item => item.id);
const chapterTitles = new Map<string, string>(syllabus.flatMap(group => Array.from(group.chapters)));
type DailyDefinition = { question_ids: string[]; duration_minutes: number; chapter_codes: string[] };

export function createDailyChallengeRepository(pool: Pool, secret: string) {
  async function readDefinition(kind: Kind, date: string, client: Pool | PoolClient = pool, lock = false) {
    const result = await client.query<DailyDefinition>(
      `SELECT question_ids, duration_minutes, chapter_codes FROM daily_challenges WHERE challenge_date=$1 AND kind=$2${lock ? " FOR UPDATE" : ""}`,
      [date, kind],
    );
    return result.rows[0];
  }
  const publishedBank = () => pool.query<{ id: string; chapter: string }>("SELECT id,chapter FROM questions WHERE published=true ORDER BY id");
  async function buildMock(date: string, requested?: string[], published = publishedBank()) {
    const bank = await published;
    const grouped = new Map<string, string[]>();
    for (const { id, chapter } of bank.rows) {
      const code = chapterPlacement(chapter)?.code;
      if (!code) continue;
      const group = grouped.get(code) ?? [];
      group.push(id);
      grouped.set(code, group);
    }
    const chapters = requested ?? (() => {
      const codes = [...chapterTitles.keys()].filter(code => (grouped.get(code)?.length ?? 0) >= 13);
      const index = Math.floor(Date.parse(date + "T00:00:00Z") / 86_400_000) % (codes.length || 1);
      return Array.from(new Set([codes[index], codes[(index + 1) % codes.length]].filter(Boolean)));
    })();
    const [a, b] = chapters.map(code => choose(grouped.get(code) ?? [], date));
    if (!requested && grouped.size === 0 && bank.rows.length >= 5) {
      const ids = choose(bank.rows.map(row => row.id), `mock:${date}`).slice(0, 25);
      return { question_ids: ids, duration_minutes: ids.length, chapter_codes: [] };
    }
    if (!a?.length || !b?.length || a.length + b.length < 25) {
      throw new DailyUnavailable("A Daily Mock needs 25 published questions across two different syllabus chapters.");
    }
    const ab = Math.max(25 - b.length, Math.min(13, a.length));
    return {
      question_ids: choose([...a.slice(0, ab), ...b.slice(0, 25 - ab)], date),
      duration_minutes: 25,
      chapter_codes: chapters,
    };
  }
  async function transaction<T>(action: (client: PoolClient) => Promise<T>) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await action(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }
  async function lockDefinition(date: string, item: DailyDefinition, client: PoolClient) {
    await client.query(
      `INSERT INTO daily_challenges (challenge_date,kind,question_ids,duration_minutes,chapter_codes)
       VALUES ($1,'mock',$2::jsonb,$3,$4::jsonb) ON CONFLICT (challenge_date,kind) DO NOTHING`,
      [date, JSON.stringify(item.question_ids), item.duration_minutes, JSON.stringify(item.chapter_codes)],
    );
    return readDefinition("mock", date, client, true);
  }
  async function challenge(kind: Kind, date: string) {
    let row = await readDefinition(kind, date);
    if (!row && kind === "mock") {
      const item = await buildMock(date);
      row = await transaction(client => lockDefinition(date, item, client));
    } else if (!row) {
      const questions = await pool.query<{ id: string }>(
        "SELECT id FROM questions WHERE published=true ORDER BY id",
      );
      if (questions.rows.length < 5)
        throw new DailyUnavailable(
          "At least five published questions are required for daily challenges.",
        );
      const ids = choose(questions.rows.map(({ id }) => id), `${kind}:${date}`).slice(0, 20);
      await pool.query(
        `INSERT INTO daily_challenges (challenge_date, kind, question_ids, duration_minutes) VALUES ($1,$2,$3::jsonb,$4)
         ON CONFLICT (challenge_date,kind) DO NOTHING`,
        [date, kind, JSON.stringify(ids), Math.max(ids.length, 10)],
      );
      row = await readDefinition(kind, date);
    }
    return {
      questionIds: row.question_ids,
      durationMinutes: row.duration_minutes,
    };
  }
  async function questions(ids: string[], client: Pool | PoolClient = pool) {
    if (!ids.length) return [];
    const result = await client.query<Question>(
      `SELECT id,version,chapter,published,stem,options,correct,explanation,source FROM questions
       WHERE published=true AND id IN (${ids.map((_, index) => "$" + (index + 1)).join(",")})`, ids,
    );
    return ids
      .map((id) => result.rows.find((question) => question.id === id))
      .filter((question): question is Question => Boolean(question));
  }
  async function loadAttempt(kind: Kind, date: string, owner: string, start = false, client: Pool | PoolClient = pool) {
    const table = attemptTable(kind);
    if (start) {
      await client.query(
        `INSERT INTO ${table} (owner_email,challenge_date) VALUES ($1,$2)
         ON CONFLICT (owner_email,challenge_date) DO NOTHING`,
        [owner, date],
      );
    }
    const result = await client.query<DailyAttempt>(
      `SELECT ${attemptColumns(kind)} FROM ${table} WHERE owner_email=$1 AND challenge_date=$2`,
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
    async overview(date: string, owner: string) {
      const item = await readDefinition("mock", date) ?? await buildMock(date);
      const attempt = await loadAttempt("mock", date, owner);
      const found = await questions(item.question_ids);
      const now = Date.now();
      const expires = attempt && deadlineFor("mock", attempt, item.duration_minutes, date);
      const completed = Boolean(attempt?.submittedAt || (expires !== undefined && now >= expires));
      const codes = item.chapter_codes;
      const score = completed && attempt ? attempt.score ?? scoreAnswers(found, attempt.answers) : null;
      let percentile: number | null = null;
      if (attempt?.submittedAt && score !== null) {
        const result = await pool.query<{ score: number }>(
          "SELECT score FROM daily_mock_results WHERE challenge_date=$1 AND submitted_at IS NOT NULL AND owner_email<>$2",
          [date, owner],
        );
        percentile = result.rows.length
          ? Math.round(result.rows.filter(row => row.score <= score).length / result.rows.length * 100) : 100;
      }
      return {
        date, opensAt: windowEnd("mock", date) - 86_400_000, closesAt: windowEnd("mock", date), serverTime: now,
        chapters: codes.length ? codes.map(code => chapterTitles.get(code) ?? code) : [...new Set(found.map(q => q.chapter))],
        count: found.length, minutes: item.duration_minutes,
        status: completed ? "completed" : attempt ? "active" : "ready",
        score, percentile,
      };
    },
    async calendar(from: string, through: string) {
      const result = await pool.query<{ date: string; chapters: string[] }>(
        `SELECT to_char(challenge_date, 'YYYY-MM-DD') AS date, chapter_codes AS chapters FROM daily_challenges
         WHERE kind='mock' AND challenge_date BETWEEN $1 AND $2 ORDER BY challenge_date`, [from, through],
      );
      const started = await pool.query<{ date: string }>(
        "SELECT DISTINCT to_char(challenge_date, 'YYYY-MM-DD') AS date FROM daily_mock_results WHERE challenge_date BETWEEN $1 AND $2", [from, through],
      );
      const rows = new Map(result.rows.map(row => [row.date, row.chapters]));
      const locked = new Set(started.rows.map(row => row.date));
      return Array.from({ length: 14 }, (_, i) => {
        const date = new Date(Date.parse(from + "T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10);
        return { date, chapters: rows.get(date) ?? [], scheduled: rows.has(date), locked: locked.has(date) };
      });
    },
    async saveCalendar(days: { date: string; chapters: string[] }[]) {
      const bank = publishedBank();
      const rows = await Promise.all(days.map(async entry => ({ ...entry, item: await buildMock(entry.date, entry.chapters, bank) })));
      await transaction(async client => {
        for (const { date, item } of rows.sort((a, b) => a.date.localeCompare(b.date))) {
          await lockDefinition(date, item, client);
          const active = await client.query("SELECT 1 FROM daily_mock_results WHERE challenge_date=$1 LIMIT 1", [date]);
          if (active.rows.length) throw new DailyExpired("A Daily Mock cannot change after a student has started it.");
          await client.query(`UPDATE daily_challenges SET question_ids=$2::jsonb,duration_minutes=$3,chapter_codes=$4::jsonb
             WHERE challenge_date=$1 AND kind='mock'`,
          [date, JSON.stringify(item.question_ids), item.duration_minutes, JSON.stringify(item.chapter_codes)]);
        }
      });
    },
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
      if (kind === "mock") {
        const found = await questions(questionIds);
        if (found.length !== questionIds.length) throw new DailyInvalidAnswer("Choose distinct, published question IDs.");
        const row = { question_ids: questionIds, duration_minutes: questionIds.length, chapter_codes: [] };
        await transaction(async client => {
          await lockDefinition(date, row, client);
          const active = await client.query("SELECT 1 FROM daily_mock_results WHERE challenge_date=$1 LIMIT 1", [date]);
          if (active.rows.length) throw new DailyExpired("A Daily Mock cannot change after a student has started it.");
          await client.query("UPDATE daily_challenges SET question_ids=$2::jsonb,duration_minutes=$3,chapter_codes='[]'::jsonb WHERE challenge_date=$1 AND kind='mock'",
            [date, JSON.stringify(questionIds), questionIds.length]);
        });
        return;
      }
      await pool.query(
        `INSERT INTO daily_challenges (challenge_date,kind,question_ids,duration_minutes) VALUES ($1,$2,$3::jsonb,$4)
        ON CONFLICT (challenge_date,kind) DO UPDATE SET question_ids=EXCLUDED.question_ids,duration_minutes=EXCLUDED.duration_minutes`,
        [date, kind, JSON.stringify(questionIds), durationMinutes],
      );
    },
    async get(kind: Kind, date: string, owner: string, canStart = true) {
      if (!canStart && !await loadAttempt(kind, date, owner)) throw new DailyUnavailable("No attempt was started for that date.");
      const item = await challenge(kind, date);
      let durationMinutes = item.durationMinutes;
      let attempt: DailyAttempt;
      let found: Question[];
      if (kind === "mock") {
        const start = await transaction(async client => {
          const current = await readDefinition(kind, date, client, true);
          const found = await questions(current.question_ids, client);
          if (!found.length) throw new DailyUnavailable("No questions are available for this challenge.");
          return { current, attempt: await loadAttempt(kind, date, owner, canStart, client), found };
        });
        durationMinutes = start.current.duration_minutes;
        attempt = start.attempt;
        found = start.found;
      } else {
        found = await questions(item.questionIds);
        attempt = await loadAttempt(kind, date, owner, true);
      }
      if (!found.length) throw new DailyUnavailable("No questions are available for this challenge.");
      const deadline = deadlineFor(kind, attempt, durationMinutes, date);
      if (!attempt.submittedAt && Date.now() >= deadline) {
        const result = await pool.query<DailyAttempt>(`UPDATE ${attemptTable(kind)} SET score=$3,total=$4,submitted_at=$5
          WHERE owner_email=$1 AND challenge_date=$2 AND submitted_at IS NULL RETURNING ${attemptColumns(kind)}`,
          [owner, date, scoreAnswers(found, attempt.answers), found.length, new Date(deadline)]);
        attempt = result.rows[0] ?? await loadAttempt(kind, date, owner);
      }
      return {
        date,
        kind,
        durationMinutes,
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
          ...(kind === "mock" ? { flags: attempt.flags ?? [] } : {}),
          submittedAt: attempt.submittedAt,
          result: resultFor(attempt, found),
        },
      };
    },
    async save(kind: Kind, date: string, owner: string, answers: Record<string, number>, flags?: string[]) {
      const attempt = await loadAttempt(kind, date, owner);
      if (!attempt || attempt.submittedAt) throw new DailyExpired("This challenge is unavailable for saving.");
      const item = await challenge(kind, date);
      const found = await questions(item.questionIds);
      validate(found, answers);
      if (flags?.some(id => !found.some(question => question.id === id))) throw new DailyInvalidAnswer();
      const deadline = deadlineFor(kind, attempt, item.durationMinutes, date);
      const saveFlags = kind === "mock" && flags !== undefined;
      const result = await pool.query(`UPDATE ${attemptTable(kind)} SET answers=$3::jsonb${saveFlags ? ", flags=$5::jsonb" : ""} WHERE owner_email=$1 AND challenge_date=$2
        AND submitted_at IS NULL AND now()<$4 RETURNING owner_email`,
      [owner, date, JSON.stringify(answers), new Date(deadline), ...(saveFlags ? [JSON.stringify(flags)] : [])]);
      if (!result.rows.length) throw new DailyExpired("The time limit for this challenge has passed.");
    },
    async submit(
      kind: Kind,
      date: string,
      owner: string,
      answers: Record<string, number>,
    ) {
      const attempt = await loadAttempt(kind, date, owner);
      if (!attempt) throw new DailyExpired("Open the daily challenge before submitting.");
      const item = await challenge(kind, date);
      const found = await questions(item.questionIds);
      if (!found.length) throw new DailyUnavailable("No questions are available for this challenge.");
      const existing = resultFor(attempt, found);
      if (existing) return { ...existing, date, kind };
      const deadline = deadlineFor(kind, attempt, item.durationMinutes, date);
      if (Date.now() >= deadline) throw new DailyExpired("The time limit for this challenge has passed.");
      validate(found, answers);
      const result = await pool.query<DailyAttempt>(
        `UPDATE ${attemptTable(kind)} SET answers=$3::jsonb, score=$4, total=$5, submitted_at=now()
         WHERE owner_email=$1 AND challenge_date=$2 AND submitted_at IS NULL AND now() < $6
         RETURNING ${attemptColumns(kind)}`,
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
