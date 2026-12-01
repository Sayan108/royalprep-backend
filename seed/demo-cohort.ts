import "dotenv/config";
import pg from "pg";
import { grandMockWindow } from "../src/controllers/grandMockController.js";
import type { Attempt } from "../src/models/attempt.js";
import type { ChapterContent } from "../src/models/chapter.js";
import type { Question } from "../src/models/question.js";
import { createDailyChallengeRepository } from "../src/repositories/dailyChallengeRepository.js";
import { handoverId } from "../src/services/handoverId.js";
import { recordStudyQuestion } from "../src/services/studyActivity.js";
import { chapterPlacement } from "../src/services/syllabus.js";

const database = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : undefined;
if (!database || !["localhost", "127.0.0.1", "[::1]"].includes(database.hostname))
  throw new Error("Set DATABASE_URL to the local PostgreSQL demo database.");

const pool = new pg.Pool({ connectionString: database.toString() });
const now = Date.now();
const day = 86_400_000;
const demo = "demo.student@royalprep.test";
const subjects = ["Anatomy and physiology", "Surgical principles", "Mixed revision"];
const students = Array.from({ length: 100 }, (_, index) => {
  const number = String(index + 1).padStart(3, "0");
  return { email: `demo.cohort.${number}@royalprep.test`, name: `Demo Student ${number}`, nickname: `Demo ${number}` };
});
const people = [...students, { email: demo, name: "Demo Student", nickname: "Demo Preview" }];
const country = ["IN", "GB", "PK", "AE", "NG", "IE"];

function answers(paper: Question[], seed: number, accuracy: number) {
  return Object.fromEntries(paper.map((question, index) => [
    question.id, (index * 37 + seed * 13) % 100 < accuracy
      ? question.correct : (question.correct + 1 + seed % (question.options.length - 1)) % question.options.length,
  ]));
}

try {
  const { rows: bank } = await pool.query<Question>(
    "SELECT id,version,chapter,stem,options,correct,explanation,published FROM questions WHERE published ORDER BY id",
  );
  const { rows: chapters } = await pool.query<{ id: string; revision: number; content: ChapterContent }>(
    "SELECT d.id,r.revision,r.content FROM chapter_documents d JOIN chapter_revisions r ON r.chapter_id=d.id AND r.revision=d.published_revision ORDER BY d.id",
  );
  const paperOne = bank.filter(question => chapterPlacement(question.chapter)?.paper === 1);
  if (paperOne.length < 180 || chapters.length < 10)
    throw new Error("Apply the handover question and chapter imports before seeding the demo cohort.");
  const byChapter = Map.groupBy(bank, question => question.chapter);
  const banks = [...byChapter.values()].filter(group => group.length >= 15);
  const dailyDate = new Date(now - 21_600_000).toISOString().slice(0, 10);
  const dailyRepository = createDailyChallengeRepository(pool, "local-demo-fixture");
  const daily = await dailyRepository.overview(dailyDate, demo);
  const readDaily = async () => (await pool.query<{ question_ids: string[] }>(
    "SELECT question_ids FROM daily_challenges WHERE challenge_date=$1 AND kind='mock'", [dailyDate],
  )).rows[0];
  let definition = await readDaily();
  if (!definition) {
    const codes = daily.chapters.map(title => chapterPlacement(title)?.code);
    if (codes.length !== 2 || codes.some(code => !code)) throw new Error("The Daily Mock needs two syllabus chapters.");
    await dailyRepository.saveCalendar([{ date: dailyDate, chapters: codes.filter((code): code is string => Boolean(code)) }]);
    definition = await readDaily();
  }
  const questions = new Map(bank.map(question => [question.id, question]));
  const dailyPaper = definition.question_ids.map(id => questions.get(id));
  if (dailyPaper.some(question => question === undefined)) throw new Error("The active Daily Mock has unpublished questions.");

  const grand = grandMockWindow(now);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const initialGrandPaper = paperOne.filter((_, index) => index % Math.floor(paperOne.length / 180) === 0).slice(0, 180);
    await client.query("INSERT INTO grand_mock_events (event_date,questions) VALUES ($1,$2::jsonb) ON CONFLICT DO NOTHING",
      [grand.date, JSON.stringify(initialGrandPaper)]);
    const { rows: [event] } = await client.query<{ questions: Question[] }>(
      "SELECT questions FROM grand_mock_events WHERE event_date=$1", [grand.date],
    );
    async function saveAttempt(owner: string, key: string, details: Omit<Attempt, "id" | "requestId">) {
      const id = handoverId(`demo-attempt:${owner}:${key}`);
      const requestId = handoverId(`demo-request:${owner}:${key}`);
      const attempt = { id, requestId, ...details };
      await client.query(
        `INSERT INTO custom_attempts (id,owner_email,request_id,fingerprint,payload)
         VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT (id) DO NOTHING`,
        [id, owner, requestId, attempt.fingerprint, JSON.stringify(attempt)],
      );
      return id;
    }

    for (const [index, student] of people.entries()) {
      const { email, name, nickname } = student;
      await client.query("INSERT INTO student_accounts (email) VALUES ($1) ON CONFLICT DO NOTHING", [email]);
      await client.query(
        `INSERT INTO student_profiles (email,name,nickname,country,exam_date)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (email) DO NOTHING`,
        [email, name, nickname, country[index % country.length], new Date(now + 120 * day).toISOString().slice(0, 10)],
      );
      for (const order of [0, 1, 2]) {
        const completed = now - (8 - order * 3) * day;
        const paper = Array.from({ length: 24 }, (_, slot) => {
          const set = banks[(index + order * 3 + slot % 6) % banks.length];
          return set[order * 4 + Math.floor(slot / 6)];
        });
        await saveAttempt(email, `baseline-${order}`, {
          fingerprint: `demo-baseline-${order}`, version: 2, status: "submitted", mode: "exam",
          title: subjects[order], createdAt: completed - 20 * 60_000, submittedAt: completed, deadline: completed + 4 * 60_000,
          questions: paper, answers: answers(paper, index + order, 45 + index % 27 + order * 8), flags: [paper[1].id],
        });
      }
      for (let offset = 0; offset < 3; offset++) {
        const chapter = chapters[(index + offset * 5) % chapters.length];
        await client.query(
          `INSERT INTO student_chapter_progress (owner_email,chapter_id,revision,section_id,version,updated_at)
           VALUES ($1,$2,$3,$4,1,$5) ON CONFLICT DO NOTHING`,
          [email, chapter.id, chapter.revision, chapter.content.sections[0].id, new Date(now - offset * day - 60_000)],
        );
      }
      const practiceCount = email === demo ? 42 : 8;
      for (let slot = 0; slot < practiceCount; slot++) {
        const group = banks[(index + slot % 7) % banks.length];
        const question = group[Math.floor(slot / 7) + 2];
        const time = now - (email === demo ? slot * 80_000 : (slot % 3) * day + slot * 80_000);
        const selected = slot % 4 ? question.correct : (question.correct + 1) % question.options.length;
        const insert = await client.query(
          `INSERT INTO student_practice_answers (owner_email,question_id,question_version,chapter,stem,selected_option,correct_option,explanation,answered_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING question_id`,
          [email, question.id, question.version, question.chapter, question.stem, selected, question.correct, question.explanation, time],
        );
        if (insert.rowCount) await recordStudyQuestion(client, email, "practice", question.id, time);
      }
      if (email !== demo) {
        const paper = dailyPaper.filter((question): question is Question => question !== undefined);
        const responses = answers(paper, index, 42 + index % 54);
        const score = paper.filter(question => responses[question.id] === question.correct).length;
        await client.query(
          `INSERT INTO daily_mock_results (owner_email,challenge_date,answers,score,total,started_at,submitted_at)
           VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
          [email, dailyDate, JSON.stringify(responses), score, paper.length,
            new Date(Math.max(daily.opensAt, now - (16 + index % 8) * 60_000)), new Date(now)],
        );
        const completed = Math.min(now, grand.opensAt + (100 + index % 70) * 60_000);
        const id = await saveAttempt(email, `grand-${grand.date}`, {
          fingerprint: `grand:${grand.date}`, version: 2, status: "submitted", mode: "exam", title: "Grand Mock Â· Paper 1",
          createdAt: grand.opensAt, deadline: grand.opensAt + 180 * 60_000, submittedAt: completed,
          questions: event.questions, answers: answers(event.questions, index, 39 + index % 56), flags: [],
        });
        await client.query("INSERT INTO grand_mock_entries (event_date,owner_email,attempt_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [grand.date, email, id]);
      }
    }

    const activePaper = banks.slice(0, 10).flatMap(group => group.slice(0, 2));
    await saveAttempt(demo, `active-${new Date(now).toISOString().slice(0, 10)}`, {
      fingerprint: "demo-active", version: 1, status: "active", mode: "exam", title: "Mixed chapter mock",
      createdAt: now, deadline: now + 20 * 60_000, submittedAt: null,
      questions: activePaper, answers: answers(activePaper.slice(0, 4), 2, 70), flags: [activePaper[3].id],
    });
    await client.query("COMMIT");
    console.log(`Seeded ${students.length} synthetic students plus the preview account, with chapter activity and rankings for ${dailyDate} and ${grand.date}.`);
  } catch (failure) {
    await client.query("ROLLBACK");
    throw failure;
  } finally {
    client.release();
  }
} finally {
  await pool.end();
}
