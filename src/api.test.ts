import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import request from "supertest";
import { newDb } from "pg-mem";
import { createApp } from "./app.js";
import {
  migrateLegacyReports,
  migrateLegacySets,
} from "./services/legacyMigration.js";
import { consoleVerificationEmail } from "./services/verificationEmail.js";
import { insertHandoverQuestions, prepareHandoverQuestions } from "./services/handoverQuestions.js";
import { parseQuestionCsv } from "./services/csvImport.js";
import { insertHandoverFlashcards, prepareHandoverFlashcards } from "./services/handoverFlashcards.js";
import { insertHandoverChapters, prepareHandoverChapters } from "./services/handoverChapters.js";
import { insertHandoverLearning, prepareHandoverLearning } from "./services/handoverLearning.js";
import { prepareHandoverOrientation, stageHandoverOrientation } from "./services/handoverOrientation.js";

const question = {
  chapter: "Anatomy",
  published: true,
  stem: "Pick the right answer",
  options: ["A", "B", "C", "D"],
  correct: 1,
  explanation: "B is correct.",
  source: "Original",
};
const adminEmail = "admin@example.com";
const verificationEmail = {
  generateCode: () => "123456",
  sendCode: async () => {},
};

test("handover question preparation preserves options and rejects inconsistent catalogs", () => {
  const chapters = [{ code: "P1-AN-01", title: "Upper limb" }];
  const original = {
    id: "P1-AN-01-001",
    chapter: "P1-AN-01",
    stem: question.stem,
    options: ["A", "B", "C", "D", "E"],
    correct: 4,
    explanation: question.explanation,
    topic: "Example",
  };
  const [prepared] = prepareHandoverQuestions(chapters, [original]);
  assert.equal(prepared.question.chapter, "Upper limb");
  assert.equal(prepared.question.correct, 4);
  assert.equal(prepared.source.topic, "Example");
  assert.throws(() => prepareHandoverQuestions(chapters, [original, original]), /Duplicate/);
  assert.throws(() => prepareHandoverQuestions(chapters, [{ ...original, chapter: "missing" }]), /Unknown chapter/);
});

test("CSV accepts an optional fifth option and requires a valid correct answer", () => {
  const header = "chapter,published,stem,option_a,option_b,option_c,option_d,option_e,correct,explanation";
  const csv = `${header}\nAnatomy,true,Pick the answer,A,B,C,D,E,E,Explanation`;
  assert.equal(parseQuestionCsv(csv)[0].correct, 4);
  assert.throws(() => parseQuestionCsv(`${header}\nAnatomy,true,Pick the answer,A,B,C,D,,E,Explanation`));
});

type ApiConfig = Omit<Parameters<typeof createApp>[0], "postgres">;

async function createTestApi(t: TestContext, config: ApiConfig) {
  const db = newDb();
  db.public.registerFunction({
    name: "jsonb_typeof",
    args: ["jsonb"],
    returns: "text",
    implementation: (value) => (Array.isArray(value) ? "array" : typeof value),
  });
  db.public.registerFunction({
    name: "jsonb_array_length",
    args: ["jsonb"],
    returns: "integer",
    implementation: (value) => value.length,
  });
  db.public.registerFunction({
    name: "md5", args: ["text"], returns: "text",
    implementation: (value) => createHash("md5").update(value).digest("hex"),
  });
  db.public.registerFunction({
    name: "to_char", args: ["date", "text"], returns: "text",
    implementation: (value: Date, format: string) => {
      assert.equal(format, "YYYY-MM-DD");
      return value.toISOString().slice(0, 10);
    },
  });
  for (const migration of [
    "001_questions.sql",
    "002_hero.sql",
    "003_study_plans.sql",
    "004_custom_attempts.sql",
    "005_flashcards.sql",
    "006_student_accounts.sql",
    "007_chapters.sql",
    "008_student_soft_deletion.sql",
    "009_chapter_publications.sql",
    "010_practice_answers.sql",
    "011_orientation_guides.sql",
    "012_learning_products.sql",
    "013_sessions_notifications.sql",
    "014_five_option_questions.sql",
    "015_handover_question_sources.sql",
    "016_handover_learning_content.sql",
    "017_student_question_bookmarks.sql",
    "018_daily_challenge_progress.sql",
    "019_student_handover_features.sql",
    "020_student_billing.sql",
    "021_mock_blueprints_and_calendar.sql",
    "023_goal_event_time.sql",
  ]) {
    let sql = await readFile(
      new URL(`../migrations/${migration}`, import.meta.url),
      "utf8",
    );
    if (migration === "001_questions.sql") {
      sql = sql
        .replace("options jsonb NOT NULL CHECK", "options jsonb NOT NULL CONSTRAINT questions_options_check CHECK")
        .replace("correct integer NOT NULL CHECK", "correct integer NOT NULL CONSTRAINT questions_correct_check CHECK");
    }
    if (migration === "010_practice_answers.sql") {
      sql = sql
        .replace("selected_option integer NOT NULL CHECK", "selected_option integer NOT NULL CONSTRAINT student_practice_answers_selected_option_check CHECK")
        .replace("correct_option integer NOT NULL CHECK", "correct_option integer NOT NULL CONSTRAINT student_practice_answers_correct_option_check CHECK");
    }
    db.public.none(sql);
  }
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();
  t.after(async () => {
    await pool.end();
  });
  const makeApi = (overrides: Partial<ApiConfig> = {}) =>
    request(
      createApp({ verificationEmail, ...config, ...overrides, postgres: pool }),
    );
  return { api: makeApi(), makeApi, pool };
}

async function loginAdmin(api: ReturnType<typeof request>) {
  const otp = await api
    .post("/api/admin/otp/request")
    .send({ password: "test-password-long" });
  return api
    .post("/api/admin/login")
    .send({ challenge: otp.body.challenge, code: "123456" });
}

async function signInStudent(
  api: ReturnType<typeof request>,
  email = "student@example.com",
) {
  const requested = await api.post("/api/auth/otp/request").send({ email });
  assert.equal(requested.status, 200);
  const verified = await api
    .post("/api/auth/otp/verify")
    .send({ email, code: "123456" });
  assert.equal(verified.status, 200);
  return { Authorization: "Bearer " + verified.body.token };
}

test("daily goal groups answered questions by source and local day", async (t) => {
  const { api, pool } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    dummyOtpEnabled: true,
  });
  const route = "/api/student/goal";
  const student = await signInStudent(api);
  const other = await signInStudent(api, "other@example.com");
  const today = new Date().toISOString().slice(0, 10);
  await pool.query(
    "INSERT INTO daily_quiz_attempts (owner_email, challenge_date, answers, total, submitted_at) VALUES ($1,$2,$3::jsonb,10,now())",
    ["student@example.com", today, JSON.stringify({ one: 0, two: 1 })],
  );
  assert.deepEqual((await api.get(route).set(student).expect(200)).body, { done: 2, target: 100, streak: 0, bySource: { "Daily quiz": 2 } });
  assert.deepEqual((await api.get(route).set(other).expect(200)).body, { done: 0, target: 100, streak: 0, bySource: {} });
});

test("practice bookmarks and accuracy are private and saved questions omit answers", async (t) => {
  const { api, pool } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    dummyOtpEnabled: true,
  });
  await pool.query(
    "INSERT INTO questions (id,version,chapter,published,stem,options,correct,explanation) VALUES ('visible',1,'Anatomy',true,'Example question',$1::jsonb,1,'Explanation'), ('draft',1,'Anatomy',false,'Draft question',$1::jsonb,1,'Draft explanation')",
    [JSON.stringify(question.options)],
  );
  const student = await signInStudent(api);
  const other = await signInStudent(api, "other@example.com");
  const path = "/api/practice/bookmarks";
  assert.equal((await api.get(path)).status, 401);
  assert.equal((await api.put(path + "/draft").set(student).send({ saved: true })).status, 404);
  for (let retry = 0; retry < 2; retry++) {
    assert.equal((await api.put(path + "/visible").set(student).send({ saved: true })).status, 200);
  }
  assert.deepEqual((await api.get(path).set(student)).body, [
    { id: "visible", version: 1, chapter: "Anatomy", stem: "Example question", options: question.options },
  ]);
  assert.deepEqual((await api.get(path).set(other)).body, []);
  assert.equal((await api.post("/api/practice/questions/visible/answer").set(student).send({ version: 1, option: 1 })).status, 200);
  const performance = "/api/student/practice-performance";
  assert.deepEqual((await api.get(performance).set(student)).body, [{ chapter: "Anatomy", questions: 1, correct: 1 }]);
  assert.deepEqual((await api.get(performance).set(other)).body, []);
  await pool.query("UPDATE questions SET published=false WHERE id='visible'");
  assert.deepEqual((await api.get(path).set(student)).body, []);
  assert.equal((await api.put(path + "/visible").set(student).send({ saved: false })).status, 200);
});

test("daily challenges keep the same deadline and first submitted score across visits", async (t) => {
  const { api, pool } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    dummyOtpEnabled: true,
  });
  const student = await signInStudent(api, "q@example.com");
  assert.equal((await api.get("/api/student/daily-quiz").set(student)).status, 404);
  const answers: Record<string, number> = {};
  for (let i = 0; i < 5; i++) {
    const id = `daily-${i}`;
    await pool.query(
      "INSERT INTO questions (id,version,chapter,published,stem,options,correct,explanation) VALUES ($1,1,'Anatomy',true,'Daily question',$2::jsonb,1,'Explanation')",
      [id, JSON.stringify(question.options)],
    );
    answers[id] = 1;
  }
  for (const mode of ["quiz", "mock"]) {
    const path = "/api/student/daily-" + mode;
    const first = await api.get(path).set(student);
    assert.equal(first.status, 200);
    assert.ok(first.body.deadline > first.body.serverTime);
    assert.equal(first.body.questions[0].correct, undefined);
    assert.equal((await api.get(path).set(student)).body.deadline, first.body.deadline);
    const submitted = await api.post(path + "/submit").set(student).send({ answers });
    assert.equal(submitted.status, 200);
    assert.equal(submitted.body.score, 5);
    assert.deepEqual((await api.get(path).set(student)).body.attempt.result, { score: 5, total: 5 });
    assert.equal((await api.post(path + "/submit").set(student).send({ answers: {} })).body.score, 5);
  }
  const leaderboard = await api.get("/api/public/daily-mock/leaderboard");
  assert.equal(leaderboard.status, 200);
  assert.match(leaderboard.body[0].student, /^Student [A-F0-9]{8}$/);
  assert.equal(leaderboard.body[0].score, 5);
  const other = await signInStudent(api, "other@example.com");
  assert.equal((await api.get("/api/student/daily-quiz").set(other)).status, 200);
  await pool.query("UPDATE daily_quiz_attempts SET started_at=$1 WHERE owner_email=$2", [
    new Date(Date.now() - 3_600_000), "other@example.com",
  ]);
  assert.equal((await api.post("/api/student/daily-quiz/submit").set(other).send({ answers })).status, 409);
});

test("handover mocks use one syllabus for scheduling, mock modes and published blueprints", async (t) => {
  const { api, pool } = await createTestApi(t, {
    adminPassword: "test-password-long", adminEmail,
    secret: "secret".repeat(10), dummyOtpEnabled: true, chapterNotesEnabled: true,
  });
  const admin = { Authorization: "Bearer " + (await loginAdmin(api)).body.token };
  const student = await signInStudent(api);
  const bank = [
    { chapter: "Upper Limb and Breast", count: 200 },
    { chapter: "General Physiology and ABG", count: 15 },
    { chapter: "Colorectal Surgery", count: 15 },
  ];
  const sample = bank.flatMap(({ chapter, count }, group) => Array.from({ length: count }, (_, i) => [`sample-${group}-${i}`, chapter]));
  await pool.query(
    `INSERT INTO questions (id,version,chapter,published,stem,options,correct,explanation) VALUES
      ${sample.map((_, i) => `($${i * 2 + 2},1,$${i * 2 + 3},true,'Sample question',$1::jsonb,1,'Sample explanation')`).join(",")}`,
    [JSON.stringify(question.options), ...sample.flat()],
  );
  const syllabus = (await api.get("/api/admin/chapter-syllabus").set(admin)).body;
  assert.equal(syllabus.length, 43);
  assert.deepEqual(syllabus.filter((chapter: { paper: number; group: string }) => chapter.paper === 2 && chapter.group === "gi")
    .map((chapter: { code: string }) => chapter.code), ["P2-01A", "P2-01B", "P2-01C"]);
  const catalog = (await api.get("/api/public/chapters")).body;
  assert.deepEqual(catalog.map((chapter: { group: string }) => chapter.group), ["anatomy", "physiology", "gi"]);

  const schedule = "/api/admin/mocks/daily-calendar";
  const calendar = await api.get(schedule).set(admin);
  assert.equal(calendar.status, 200);
  assert.equal(calendar.body.length, 14);
  const date = calendar.body[0].date;
  await api.put(schedule).set(admin).send({ days: [{ date, chapters: ["P1-PH-01", "P2-01B"] }] }).expect(200);
  const overview = await api.get("/api/student/daily-mock/overview").set(student).expect(200);
  assert.equal(overview.body.status, "ready");
  assert.deepEqual(overview.body.chapters, ["General Physiology and ABG", "Colorectal Surgery"]);
  assert.equal((await pool.query("SELECT 1 FROM daily_mock_results")).rows.length, 0);
  const daily = await api.get("/api/student/daily-mock").set(student).expect(200);
  assert.equal(daily.body.questions.length, 25);
  assert.equal(daily.body.questions[0].correct, undefined);
  await api.put(schedule).set(admin).send({ days: [{ date, chapters: ["P1-AN-01", "P2-01B"] }] }).expect(409);

  const attempts = "/api/student/attempts";
  const tutor = await api.post(attempts).set(student).send({
    requestId: randomUUID(), chapters: ["P1-AN-01"], count: 1, mode: "tutor",
  }).expect(201);
  assert.equal(tutor.body.deadline, null);
  const tutorQuestion = tutor.body.questions[0];
  assert.equal(tutorQuestion.correct, undefined);
  const answered = await api.put(`${attempts}/${tutor.body.id}/answers/${tutorQuestion.id}`)
    .set(student).send({ expectedVersion: 1, option: 0 }).expect(200);
  assert.equal(answered.body.questions[0].correct, 1);
  const inventory = await api.get("/api/student/mock-inventory").set(student).expect(200);
  assert.equal(inventory.body.chapters[0].incorrect, 1);

  const exam = await api.post(attempts).set(student).send({
    requestId: randomUUID(), chapters: ["P2-01B"], count: 2, mode: "exam", durationMinutes: 180,
  }).expect(201);
  assert.equal(exam.body.deadline - exam.body.createdAt, 120_000);

  const draft = await api.post("/api/admin/mocks").set(admin).send({
    title: "Handover Paper 1", mix: { anatomy: 180 }, calculator: false, ranked: true,
  }).expect(201);
  const preset = { requestId: randomUUID(), preset: draft.body.id };
  await api.post(attempts).set(student).send(preset).expect(404);
  await api.post(`/api/admin/mocks/${draft.body.id}/publish`).set(admin).expect(200);
  const full = await api.post(attempts).set(student).send(preset).expect(201);
  assert.equal(full.body.calculator, false);
  assert.equal(full.body.ranked, true);
  assert.equal(full.body.questions.length, 180);
  assert.ok(full.body.questions.every((item: { chapter: string; correct?: number }) => item.chapter === bank[0].chapter && item.correct === undefined));
  const resume = await api.post(attempts).set(student).send({ ...preset, requestId: randomUUID() }).expect(200);
  assert.equal(resume.body.id, full.body.id);
  await api.post(`${attempts}/${full.body.id}/submit`).set(student).send({ expectedVersion: 1 }).expect(200);
  const board = await api.get(`/api/student/mock-catalog/${draft.body.id}/leaderboard`).set(student).expect(200);
  assert.equal(board.body[0].rank, 1);
  assert.equal(board.body[0].isMe, true);
});

test("handover chapter import preserves documents and refuses changed records", async (t) => {
  const { api, pool } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    dummyOtpEnabled: true,
    chapterNotesEnabled: true,
    paidAccessEnabled: true,
  });
  const source = [{ code: "P1-01", title: "Test chapter", slug: "test", paper: 1, subject: "Anatomy", status: "published", toc: [{ title: "Section", previouslyAsked: true }], summary: "Summary", freeSample: true, revisePack: true, mcqCount: 1 }];
  const html = "<html><body><h1>Full notes</h1></body></html>";
  const docs = new Map([["P1-01", html]]);
  const chapters = prepareHandoverChapters(source, docs);
  assert.throws(() => prepareHandoverChapters(source, new Map()), /Missing chapter document/);
  assert.throws(() => prepareHandoverChapters(source, new Map([["P1-01", "<script>unsafe()</script>"]])), /active HTML/);
  const client = await pool.connect();
  try {
    assert.equal(await insertHandoverChapters(client, chapters), 1);
    assert.equal(await insertHandoverChapters(client, chapters), 0);
    const auth = await signInStudent(api);
    const locked = prepareHandoverChapters([{ ...source[0], code: "P1-02", slug: "locked", freeSample: false }], new Map([["P1-02", html]]));
    assert.equal(await insertHandoverChapters(client, locked), 1);
    const { body: summaries } = await api.get("/api/student/chapters").set(auth).expect(200);
    assert.deepEqual(summaries.find((item: { id: string }) => item.id === chapters[0].id).sectionTitles, ["Section"]);
    assert.equal(summaries.find((item: { id: string }) => item.id === locked[0].id).canRead, false);
    await api.get(`/api/student/chapters/${locked[0].id}`).set(auth).expect(402);
    await api.put(`/api/student/chapters/${locked[0].id}/progress`).set(auth)
      .send({ expectedVersion: 0, revision: 1, sectionId: locked[0].content.sections[0].id }).expect(402);
    const response = await api.get(`/api/student/chapters/${chapters[0].id}`).set(auth);
    assert.equal(response.status, 200);
    assert.equal(response.body.content.documentHtml, html);
    assert.equal(response.body.content.catalog.toc[0].previouslyAsked, true);
    await client.query("UPDATE chapter_documents SET current_revision=2 WHERE id=$1", [chapters[0].id]);
    await assert.rejects(insertHandoverChapters(client, chapters), /differs from the handover/);
  } finally {
    client.release();
  }
});

test("handover revision packs and separate recall banks import and serve safely", async (t) => {
  const { api, pool } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    adminEmail,
    dummyOtpEnabled: true,
  });
  const chapters = [{ code: "P1", title: "Test chapter" }];
  const pack = { chapterCode: "P1", title: "Test chapter", htmlFilename: "P1-revise.html", html: '<html><body><script src="P1-recall-oneliners.js"></script></body></html>', scriptFilename: "P1-recall-oneliners.js", script: 'document.body.dataset.loaded="yes";' };
  const recall = { id: "shared-id", chapter: "P1", source: "recall", sitting: "bank", stem: "Question", options: ["A", "B", "C", "D", "E"], correct: 4, explanation: "Answer", topic: "Topic", number: 1, why: ["", "", "", "", ""], pearl: "", trick: "", keyCheck: "", alsoIn: [], extraMetadata: "retained" };
  const data = { sittings: [{ key: "2025-01", name: "January", n: 1, expected: 2, held: true }], items: [recall, ...Array.from({ length: 20 }, (_, i) => ({ ...recall, id: `recall-${i}` })), { ...recall, id: "fawzia-1", source: "fawzia", sitting: "" }] };
  const prepared = prepareHandoverLearning(chapters, data, [pack]);
  assert.throws(() => prepareHandoverLearning(chapters, data, [{ ...pack, html: pack.html + "<script>alert(1)</script>" }]), /Unsafe/);
  assert.throws(() => prepareHandoverLearning(chapters, { ...data, items: [recall, recall] }, [pack]), /Duplicate/);
  const client = await pool.connect();
  try {
    await client.query("INSERT INTO questions (id,version,chapter,published,stem,options,correct,explanation,source) VALUES ($1,1,'Anatomy',true,'Regular',$2::jsonb,0,'Answer','Original')", ["shared-id", JSON.stringify(["A", "B", "C", "D"])]);
    assert.deepEqual(await insertHandoverLearning(client, prepared), { packsInserted: 1, questionsInserted: 22 });
    assert.deepEqual(await insertHandoverLearning(client, prepared), { packsInserted: 0, questionsInserted: 0 });
    assert.equal((await api.get("/api/student/handover/revision-packs")).status, 401);
    assert.equal((await api.get("/api/admin/handover/revision-packs")).status, 401);
    const admin = { Authorization: "Bearer " + (await loginAdmin(api)).body.token };
    const adminPacks = await api.get("/api/admin/handover/revision-packs").set(admin);
    assert.equal(adminPacks.status, 200);
    assert.equal(adminPacks.body[0].chapterCode, "P1");
    const adminRecalls = await api.get("/api/admin/handover/recalls?source=fawzia").set(admin);
    assert.equal(adminRecalls.status, 200);
    assert.equal(adminRecalls.body.total, 1);
    const auth = await signInStudent(api);
    const document = await api.get("/api/student/handover/revision-packs/P1").set(auth);
    assert.equal(document.status, 200);
    assert.match(document.body.documentHtml, /script-src 'sha256-/);
    assert.match(document.body.documentHtml, /document\.body\.dataset\.loaded/);
    assert.doesNotMatch(document.body.documentHtml, /src="P1-recall-oneliners\.js"/);
    const catalog = await api.get("/api/student/handover/recall-catalog?source=recall").set(auth);
    assert.equal(catalog.status, 200);
    assert.equal(catalog.body.chapters[0].code, "P1");
    assert.equal(catalog.body.sittings[0].key, "2025-01");
    const first = await api.get("/api/student/handover/recalls?source=recall&chapter=P1").set(auth);
    assert.equal(first.status, 200);
    assert.equal(first.body.total, 21);
    assert.equal(first.body.items.length, 20);
    const second = await api.get("/api/student/handover/recalls?source=recall&offset=20").set(auth);
    assert.equal(second.body.items.length, 1);
    assert.equal(second.body.items[0].extraMetadata, "retained");
    const fawzia = await api.get("/api/student/handover/recalls?source=fawzia").set(auth);
    assert.equal(fawzia.body.total, 1);
    assert.equal(fawzia.body.items[0].source, "fawzia");
    assert.equal((await api.get("/api/student/handover/recalls?source=unknown").set(auth)).status, 422);
    await client.query("UPDATE handover_revision_packs SET title='Edited' WHERE chapter_code='P1'");
    await assert.rejects(insertHandoverLearning(client, prepared), /differs/);
  } finally {
    client.release();
  }
});

test("handover orientation is staged without replacing the live guide or non-seed drafts", async (t) => {
  const { pool } = await createTestApi(t, { adminPassword: "test-password-long", secret: "secret".repeat(10) });
  const client = await pool.connect();
  try {
    await client.query("INSERT INTO orientation_guide_revisions (revision,content) VALUES (1,$1::jsonb)", [JSON.stringify({ title: "Seed" })]);
    await client.query("UPDATE orientation_guide_state SET current_revision=1,draft_revision=1,published_revision=1 WHERE singleton=true");
    await client.query("INSERT INTO orientation_guide_audit_events (id,action,revision,actor) VALUES ('seed-orientation-guide-publish-001','publish',1,'seed')");
    const guide = prepareHandoverOrientation("<html><body>Complete guide</body></html>");
    assert.throws(() => prepareHandoverOrientation("<script>bad()</script>"), /active HTML/);
    assert.equal(await stageHandoverOrientation(client, guide), true);
    assert.equal(await stageHandoverOrientation(client, guide), false);
    const state = await client.query("SELECT current_revision,draft_revision,published_revision FROM orientation_guide_state");
    assert.deepEqual(state.rows[0], { current_revision: 2, draft_revision: 2, published_revision: 1 });
    await client.query("INSERT INTO orientation_guide_revisions (revision,content) VALUES (3,$1::jsonb)", [JSON.stringify({ title: "Edited" })]);
    await client.query("UPDATE orientation_guide_state SET current_revision=3,draft_revision=3 WHERE singleton=true");
    await assert.rejects(stageHandoverOrientation(client, guide), /non-seed changes/);
  } finally {
    client.release();
  }
});

test("handover import keeps existing questions and source data on repeat", async (t) => {
  const { pool } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
  });
  const chapters = [{ code: "P1", title: "Test chapter" }];
  const source = { id: "handover-1", chapter: "P1", stem: question.stem, options: ["A", "B", "C", "D", "E"], correct: 4, explanation: question.explanation, topic: "Test" };
  const prepared = prepareHandoverQuestions(chapters, [source]);
  const client = await pool.connect();
  try {
    assert.equal(await insertHandoverQuestions(client, prepared), 1);
    await client.query("UPDATE questions SET stem=$1 WHERE id=$2", ["Edited by admin", source.id]);
    assert.equal(await insertHandoverQuestions(client, prepared), 0);
    const stored = await client.query("SELECT stem FROM questions WHERE id=$1", [source.id]);
    const original = await client.query("SELECT content FROM handover_question_sources WHERE question_id=$1", [source.id]);
    assert.equal(stored.rows[0].stem, "Edited by admin");
    assert.equal(original.rows[0].content.topic, "Test");
  } finally {
    client.release();
  }
});

test("handover flashcards import into published decks without overwriting edits", async (t) => {
  const { api, pool } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
  });
  const chapters = [{ code: "P1", title: "Test chapter" }];
  const cards = [{ card_id: "card-1", chapter_code: "P1", front: "Question", back: "Answer" }];
  const decks = prepareHandoverFlashcards(chapters, cards);
  assert.throws(() => prepareHandoverFlashcards(chapters, [cards[0], cards[0]]), /Duplicate/);
  assert.throws(() => prepareHandoverFlashcards(chapters, [{ ...cards[0], chapter_code: "missing" }]), /Unknown chapter/);
  const client = await pool.connect();
  try {
    assert.deepEqual(await insertHandoverFlashcards(client, decks), { insertedDecks: 1, insertedCards: 1 });
    assert.deepEqual(await insertHandoverFlashcards(client, decks), { insertedDecks: 0, insertedCards: 0 });
    const response = await api.get("/api/public/flashcard-decks");
    assert.equal(response.body[0].title, "Test chapter");
    assert.equal(response.body[0].cards[0].back, "Answer");
    await client.query("UPDATE shared_flashcards SET front=$1 WHERE id=$2", ["Edited by admin", decks[0].cards[0].id]);
    await assert.rejects(insertHandoverFlashcards(client, decks), /differs from the handover/);
    const stored = await client.query("SELECT front FROM shared_flashcards WHERE id=$1", [decks[0].cards[0].id]);
    assert.equal(stored.rows[0].front, "Edited by admin");
  } finally {
    client.release();
  }
});

test("health checks PostgreSQL and identifies it as the application database", async (t) => {
  const { api } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    adminEmail,
    dummyOtpEnabled: true,
  });
  assert.deepEqual((await api.get("/api/health")).body, {
    ok: true,
    storage: "postgresql",
  });
});

test("orientation guide drafts publish publicly and reject stale edits", async (t) => {
  const { api } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    adminEmail,
    dummyOtpEnabled: true,
  });
  assert.equal((await api.get("/api/public/orientation-guide")).status, 404);
  const login = await loginAdmin(api);
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const auth = { Authorization: "Bearer " + login.body.token };
  const content = {
    title: "How to prepare",
    intro: "A practical starting point.",
    sections: [
      { id: randomUUID(), title: "Start here", body: "Review the syllabus." },
    ],
  };
  const saved = await api
    .put("/api/admin/content/orientation-guide/draft")
    .set(auth)
    .send({ expectedRevision: 0, content });
  assert.equal(saved.status, 200);
  assert.equal(
    (
      await api
        .post("/api/admin/content/orientation-guide/publish")
        .set(auth)
        .send({ expectedRevision: 1 })
    ).status,
    200,
  );
  assert.equal(
    (await api.get("/api/public/orientation-guide")).body.content.title,
    content.title,
  );
  assert.equal(
    (
      await api
        .put("/api/admin/content/orientation-guide/draft")
        .set(auth)
        .send({ expectedRevision: 0, content })
    ).status,
    409,
  );
  const document = { ...content, documentHtml: `<html><body>${"a".repeat(160000)}</body></html>` };
  assert.equal((await api.put("/api/admin/content/orientation-guide/draft").set(auth).send({ expectedRevision: 1, content: document })).status, 200);
  assert.equal((await api.put("/api/admin/content/orientation-guide/draft").set(auth).send({ expectedRevision: 2, content: { ...content, documentHtml: "<script>unsafe()</script>" } })).status, 422);
});

test("daily challenges and learning resources persist student progress", async (t) => {
  const { api, pool } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    adminEmail,
    dummyOtpEnabled: true,
  });
  for (let index = 1; index <= 5; index++) {
    await pool.query(
      `INSERT INTO questions (id, version, chapter, published, stem, options, correct, explanation, source)
       VALUES ($1,1,'Daily',true,$2,$3::jsonb,0,'Correct','test')`,
      [
        `daily-test-${index}`,
        `Daily question ${index}`,
        JSON.stringify(["Correct", "Wrong", "Wrong", "Wrong"]),
      ],
    );
  }
  await pool.query(`INSERT INTO learning_resources (id, kind, title, summary, body, published)
    VALUES ('aaaaaaaa-1111-4111-8111-111111111111','revision-pack','Test pack','Summary','Body',true)`);
  assert.equal(
    (await api.get("/api/public/learning-resources")).body.length,
    1,
  );
  const student = await signInStudent(api);
  const daily = await api.get("/api/student/daily-quiz").set(student);
  assert.equal(daily.status, 200);
  const answers = Object.fromEntries(
    daily.body.questions.map((question: { id: string }) => [question.id, 0]),
  );
  assert.equal((await api.post("/api/student/daily-quiz/submit").set(student).send({ answers: { [daily.body.questions[0].id]: 4 } })).status, 422);
  const submitted = await api
    .post("/api/student/daily-quiz/submit")
    .set(student)
    .send({ answers });
  assert.equal(
    submitted.body.score,
    5,
    JSON.stringify({ daily: daily.body, submitted: submitted.body, answers }),
  );
  assert.equal(
    (
      await api
        .put(
          "/api/student/saved-resources/aaaaaaaa-1111-4111-8111-111111111111",
        )
        .set(student)
        .send({ saved: true })
    ).body.saved,
    true,
  );
  assert.equal(
    (await api.get("/api/student/saved-resources").set(student)).body.length,
    1,
  );
});

test("chapter publication migration records only the known live revision", async () => {
  const db = newDb();
  for (const migration of ["006_student_accounts.sql", "007_chapters.sql"]) {
    db.public.none(
      await readFile(
        new URL(`../migrations/${migration}`, import.meta.url),
        "utf8",
      ),
    );
  }
  db.public.none(
    "INSERT INTO chapter_documents (id, current_revision, draft_revision, published_revision) VALUES ('chapter', 2, 2, 1)",
  );
  db.public.none(
    `INSERT INTO chapter_revisions (chapter_id, revision, content) VALUES ('chapter', 1, '{}'), ('chapter', 2, '{}')`,
  );
  db.public.none(
    await readFile(
      new URL("../migrations/009_chapter_publications.sql", import.meta.url),
      "utf8",
    ),
  );
  const rows = db.public.many(
    "SELECT revision, published_at FROM chapter_publications",
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].revision, 1);
  assert.equal(rows[0].published_at, null);
});

test("soft deletion retains records and denies all sessions and subsequent sign-in", async (t) => {
  const { api, makeApi, pool } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    dummyOtpEnabled: true,
  });
  const student = await signInStudent(api);
  const anotherProcess = makeApi();
  const otherSession = await signInStudent(anotherProcess);
  const other = await signInStudent(api, "other@example.com");
  await anotherProcess
    .post("/api/auth/otp/request")
    .send({ email: "student@example.com" });
  const card = await api
    .post("/api/student/flashcards")
    .set(student)
    .send({ chapter: "Anatomy", front: "Question", back: "Answer" });
  assert.equal(card.status, 201);
  assert.equal(
    (await api.post("/api/auth/delete").send({ confirmation: "DELETE" }))
      .status,
    401,
  );
  assert.equal(
    (
      await api
        .post("/api/auth/delete")
        .set(student)
        .send({ confirmation: "delete" })
    ).status,
    422,
  );
  assert.equal(
    (
      await api
        .post("/api/auth/delete")
        .set(student)
        .send({ confirmation: "DELETE" })
    ).status,
    200,
  );
  assert.equal((await api.get("/api/auth/session").set(student)).status, 401);
  assert.equal(
    (await anotherProcess.get("/api/auth/session").set(otherSession)).status,
    401,
  );
  assert.equal(
    (
      await anotherProcess
        .post("/api/auth/otp/verify")
        .send({ email: "student@example.com", code: "123456" })
    ).status,
    403,
  );
  assert.equal(
    (await api.get("/api/student/flashcards").set(other)).status,
    200,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT * FROM student_flashcards WHERE owner_email = $1",
        ["student@example.com"],
      )
    ).rows.length,
    1,
  );
  assert.notEqual(
    (
      await pool.query(
        "SELECT deleted_at FROM student_accounts WHERE email = $1",
        ["student@example.com"],
      )
    ).rows[0].deleted_at,
    null,
  );
  await api
    .post("/api/auth/otp/request")
    .send({ email: "student@example.com" });
  assert.equal(
    (
      await api
        .post("/api/auth/otp/verify")
        .send({ email: "student@example.com", code: "123456" })
    ).status,
    403,
  );
});

test("chapter drafts stay private and reading progress is owned and versioned", async (t) => {
  const { api, makeApi } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    adminEmail,
    dummyOtpEnabled: true,
    chapterNotesEnabled: true,
  });
  const admin = {
    Authorization: "Bearer " + (await loginAdmin(api)).body.token,
  };
  const student = await signInStudent(api);
  const disabled = makeApi({ chapterNotesEnabled: false });
  const disabledStudent = await signInStudent(disabled, "disabled@example.com");
  assert.equal(
    (await disabled.get("/api/student/chapters").set(disabledStudent)).status,
    503,
  );
  const other = await signInStudent(api, "other@example.com");
  const sectionId = randomUUID();
  const content = {
    title: "Anatomy",
    practiceChapter: "Anatomy",
    sections: [
      { id: sectionId, title: "Introduction", body: "Approved content." },
    ],
  };
  assert.equal((await api.post("/api/admin/chapters").set(admin).send({ ...content, documentHtml: "<iframe src='https://example.test'></iframe>" })).status, 422);
  assert.equal(
    (await api.post("/api/admin/chapters").send(content)).status,
    401,
  );
  assert.equal(
    (
      await api
        .post("/api/admin/chapters")
        .set(admin)
        .send({
          ...content,
          sections: [content.sections[0], content.sections[0]],
        })
    ).status,
    422,
  );
  const created = await api
    .post("/api/admin/chapters")
    .set(admin)
    .send(content);
  assert.equal(created.status, 201);
  const id = created.body.id as string;
  assert.deepEqual(
    (await api.get("/api/student/chapters").set(student)).body,
    [],
  );
  assert.equal(
    (await api.get(`/api/student/chapters/${id}`).set(student)).status,
    404,
  );
  assert.equal(
    (
      await api
        .post(`/api/admin/chapters/${id}/publish`)
        .set(admin)
        .send({ expectedRevision: 1 })
    ).status,
    200,
  );
  assert.equal((await api.get("/api/student/chapters")).status, 401);
  assert.equal(
    (await api.get("/api/student/chapters").set(student)).body[0].title,
    "Anatomy",
  );
  const progress = { expectedVersion: 0, revision: 1, sectionId };
  assert.equal(
    (
      await api
        .put(`/api/student/chapters/${id}/progress`)
        .set(student)
        .send(progress)
    ).body.version,
    1,
  );
  assert.ok(
    (await api.get("/api/student/chapters").set(student)).body[0].lastReadAt,
  );
  assert.equal(
    (await api.get("/api/student/chapters").set(other)).body[0].lastReadAt,
    null,
  );
  assert.equal(
    (
      await api
        .put(`/api/student/chapters/${id}/progress`)
        .set(student)
        .send(progress)
    ).status,
    409,
  );
  assert.equal(
    (await api.get(`/api/student/chapters/${id}`).set(other)).body.progress,
    null,
  );
  assert.equal(
    (
      await api
        .put(`/api/student/chapters/${id}/progress`)
        .set(other)
        .send({ ...progress, sectionId: randomUUID() })
    ).status,
    404,
  );
  const updated = { ...content, title: "Revised anatomy" };
  assert.equal(
    (
      await api
        .put(`/api/admin/chapters/${id}/draft`)
        .set(admin)
        .send({ expectedRevision: 1, content: updated })
    ).body.revision,
    2,
  );
  assert.equal(
    (
      await api
        .put(`/api/admin/chapters/${id}/draft`)
        .set(admin)
        .send({ expectedRevision: 1, content })
    ).status,
    409,
  );
  assert.equal(
    (await api.get(`/api/student/chapters/${id}`).set(student)).body.content
      .title,
    "Anatomy",
  );
  assert.equal(
    (
      await api
        .post(`/api/admin/chapters/${id}/publish`)
        .set(admin)
        .send({ expectedRevision: 2 })
    ).status,
    200,
  );
  assert.equal(
    (
      await api
        .put(`/api/student/chapters/${id}/progress`)
        .set(student)
        .send({ ...progress, expectedVersion: 1 })
    ).status,
    409,
  );
  assert.equal(
    (
      await api
        .put(`/api/student/chapters/${id}/progress`)
        .set(student)
        .send({ ...progress, expectedVersion: 1, revision: 2 })
    ).body.version,
    2,
  );
  assert.equal(
    (
      await api
        .put(`/api/admin/chapters/${id}/draft`)
        .set(admin)
        .send({
          expectedRevision: 2,
          content: { ...content, title: "Unpublished draft" },
        })
    ).body.revision,
    3,
  );
  const restorePath = `/api/admin/chapters/${id}/restore`;
  assert.equal(
    (
      await api
        .post(restorePath)
        .send({ expectedRevision: 3, sourceRevision: 1 })
    ).status,
    401,
  );
  assert.equal(
    (
      await api
        .post(restorePath)
        .set(admin)
        .send({ expectedRevision: 3, sourceRevision: 3 })
    ).status,
    404,
  );
  assert.equal(
    (
      await api
        .post(restorePath)
        .set(admin)
        .send({ expectedRevision: 2, sourceRevision: 1 })
    ).status,
    409,
  );
  assert.equal(
    (
      await api
        .post(restorePath)
        .set(admin)
        .send({ expectedRevision: 3, sourceRevision: 1 })
    ).body.revision,
    4,
  );
  assert.equal(
    (await api.get(`/api/student/chapters/${id}`).set(student)).body.content
      .title,
    "Anatomy",
  );
  const history = (await api.get(`/api/admin/chapters/${id}`).set(admin)).body
    .history;
  assert.deepEqual(
    history.map((entry: { revision: number }) => entry.revision),
    [4, 2, 1],
  );
  assert.equal(history[0].sourceRevision, 1);
});

test("five-option questions support practice and mocks without accepting unavailable answers", async (t) => {
  const { api } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    adminEmail,
    dummyOtpEnabled: true,
  });
  const admin = { Authorization: "Bearer " + (await loginAdmin(api)).body.token };
  const student = await signInStudent(api);
  const five = await api.post("/api/admin/questions").set(admin).send({
    ...question, chapter: "Five options", options: ["A", "B", "C", "D", "E"], correct: 4,
  });
  assert.equal(five.status, 201);
  assert.equal((await api.post(`/api/practice/questions/${five.body.id}/answer`).set(student).send({ version: 1, option: 4 })).body.isCorrect, true);
  const four = await api.post("/api/admin/questions").set(admin).send(question);
  assert.equal((await api.post(`/api/practice/questions/${four.body.id}/answer`).set(student).send({ version: 1, option: 4 })).status, 422);
  assert.equal((await api.post("/api/admin/questions").set(admin).send({ ...question, correct: 4 })).status, 422);
  const start = await api.post("/api/student/attempts").set(student).send({ requestId: randomUUID(), chapters: ["Five options"], count: 1, durationMinutes: 5 });
  const path = `/api/student/attempts/${start.body.id}/answers/${five.body.id}`;
  assert.equal((await api.put(path).set(student).send({ expectedVersion: 1, option: 4 })).body.answers[five.body.id], 4);
  const fourStart = await api.post("/api/student/attempts").set(student).send({ requestId: randomUUID(), chapters: ["Anatomy"], count: 1, durationMinutes: 5 });
  assert.equal((await api.put(`/api/student/attempts/${fourStart.body.id}/answers/${four.body.id}`).set(student).send({ expectedVersion: 1, option: 4 })).status, 422);
});

test("custom mocks freeze questions, protect ownership, score once and enforce deadlines", async (t) => {
  const { api } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    adminEmail,
    dummyOtpEnabled: true,
  });
  const admin = {
    Authorization: "Bearer " + (await loginAdmin(api)).body.token,
  };
  const student = await signInStudent(api);
  const other = await signInStudent(api, "other@example.com");
  const created = (
    await api.post("/api/admin/questions").set(admin).send(question)
  ).body;
  await api
    .post("/api/admin/questions")
    .set(admin)
    .send({ ...question, chapter: "Other", stem: "Another question" });
  const input = {
    requestId: randomUUID(),
    chapters: ["Anatomy"],
    count: 1,
    durationMinutes: 5,
  };
  assert.equal(
    (await api.post("/api/student/attempts").send(input)).status,
    401,
  );
  assert.equal(
    (
      await api
        .post("/api/student/attempts")
        .set(student)
        .send({ ...input, count: 2 })
    ).status,
    422,
  );
  const start = await api
    .post("/api/student/attempts")
    .set(student)
    .send(input);
  assert.equal(start.status, 201);
  assert.equal(start.body.questions[0].correct, undefined);
  assert.equal(start.body.questions[0].explanation, undefined);
  assert.equal(
    (await api.post("/api/student/attempts").set(student).send(input)).body.id,
    start.body.id,
  );
  assert.equal(
    (
      await api
        .post("/api/student/attempts")
        .set(student)
        .send({ ...input, durationMinutes: 6 })
    ).status,
    409,
  );
  const path = `/api/student/attempts/${start.body.id}`;
  assert.equal((await api.get(path).set(other)).status, 404);
  const answerPath = `${path}/answers/${created.id}`;
  assert.equal(
    (
      await api
        .put(answerPath)
        .set(other)
        .send({ expectedVersion: 1, option: 1 })
    ).status,
    404,
  );
  const answered = await api
    .put(answerPath)
    .set(student)
    .send({ expectedVersion: 1, option: 1 });
  assert.equal(answered.body.version, 2);
  assert.equal(
    (
      await api
        .put(answerPath)
        .set(student)
        .send({ expectedVersion: 1, option: 0 })
    ).status,
    409,
  );
  const flagged = await api
    .put(`${path}/flags/${created.id}`)
    .set(student)
    .send({ expectedVersion: 2, flagged: true });
  assert.deepEqual(flagged.body.flags, [created.id]);
  await api
    .put(`/api/admin/questions/${created.id}`)
    .set(admin)
    .send({ ...created, correct: 0, explanation: "Changed later." });
  const submitted = await api
    .post(`${path}/submit`)
    .set(student)
    .send({ expectedVersion: 3 });
  assert.equal(submitted.body.score, 1);
  assert.equal(submitted.body.questions[0].explanation, "B is correct.");
  assert.deepEqual(
    (await api.post(`${path}/submit`).set(student).send({ expectedVersion: 3 }))
      .body.score,
    1,
  );
  assert.equal(
    (
      await api
        .put(answerPath)
        .set(student)
        .send({ expectedVersion: 4, option: 0 })
    ).status,
    409,
  );
  const expiring = await api
    .post("/api/student/attempts")
    .set(student)
    .send({ ...input, requestId: randomUUID(), durationMinutes: 1 });
  const realNow = Date.now;
  Date.now = () => realNow() + 61_000;
  try {
    assert.equal(
      (
        await api
          .put(
            `/api/student/attempts/${expiring.body.id}/answers/${created.id}`,
          )
          .set(student)
          .send({ expectedVersion: 1, option: 1 })
      ).status,
      409,
    );
    const expired = await api
      .get(`/api/student/attempts/${expiring.body.id}`)
      .set(student);
    assert.equal(expired.body.status, "submitted");
    assert.equal(expired.body.score, 0);
  } finally {
    Date.now = realNow;
  }
});

test("mistakes show owned incorrect mock answers and clear when answered correctly later", async (t) => {
  const { api } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    adminEmail,
    dummyOtpEnabled: true,
  });
  const admin = {
    Authorization: "Bearer " + (await loginAdmin(api)).body.token,
  };
  const student = await signInStudent(api);
  const other = await signInStudent(api, "other@example.com");
  const created = (
    await api.post("/api/admin/questions").set(admin).send(question)
  ).body;
  const take = async (option: number) => {
    const started = (
      await api
        .post("/api/student/attempts")
        .set(student)
        .send({
          requestId: randomUUID(),
          chapters: ["Anatomy"],
          count: 1,
          durationMinutes: 5,
        })
    ).body;
    await api
      .put(`/api/student/attempts/${started.id}/answers/${created.id}`)
      .set(student)
      .send({ expectedVersion: 1, option });
    await api
      .post(`/api/student/attempts/${started.id}/submit`)
      .set(student)
      .send({ expectedVersion: 2 });
  };
  await take(0);
  assert.equal(
    (await api.get("/api/student/mistakes").set(student)).body[0].questionId,
    created.id,
  );
  assert.equal(
    (await api.get("/api/student/mistakes").set(other)).body.length,
    0,
  );
  await take(1);
  assert.equal(
    (await api.get("/api/student/mistakes").set(student)).body.length,
    0,
  );
});

test("practice answers persist per student and update mistakes without accepting stale questions", async (t) => {
  const { api, makeApi } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    adminEmail,
    dummyOtpEnabled: true,
  });
  const admin = {
    Authorization: "Bearer " + (await loginAdmin(api)).body.token,
  };
  const student = await signInStudent(api);
  const other = await signInStudent(api, "other@example.com");
  const created = (
    await api.post("/api/admin/questions").set(admin).send(question)
  ).body;
  const path = `/api/practice/questions/${created.id}/answer`;
  assert.equal((await api.get("/api/practice/answers")).status, 401);
  assert.deepEqual(
    (await api.get("/api/practice/answers").set(other)).body,
    [],
  );
  assert.equal(
    (await api.post(path).set(student).send({ version: 1, option: 0 })).body
      .isCorrect,
    false,
  );
  const answer = (await api.get("/api/practice/answers").set(student)).body[0];
  assert.equal(answer.questionId, created.id);
  assert.equal(answer.questionVersion, 1);
  assert.equal(answer.selected, 0);
  assert.equal(answer.isCorrect, false);
  assert.equal(
    (await api.get("/api/student/mistakes").set(student)).body[0].attemptId,
    null,
  );
  assert.deepEqual(
    (await api.get("/api/student/mistakes").set(other)).body,
    [],
  );
  const restarted = makeApi();
  const newSession = await signInStudent(restarted);
  assert.equal(
    (await restarted.get("/api/practice/answers").set(newSession)).body[0]
      .selected,
    0,
  );
  assert.equal(
    (await api.post(path).set(student).send({ version: 1, option: 1 })).body
      .isCorrect,
    true,
  );
  assert.deepEqual(
    (await api.get("/api/student/mistakes").set(student)).body,
    [],
  );
  await api
    .put(`/api/admin/questions/${created.id}`)
    .set(admin)
    .send({ ...created, explanation: "Revised explanation." });
  assert.equal(
    (await api.post(path).set(student).send({ version: 1, option: 0 })).status,
    409,
  );
  assert.equal(
    (await api.get("/api/practice/answers").set(student)).body[0]
      .questionVersion,
    1,
  );
  assert.equal(
    (await api.post(path).set(student).send({ version: 2, option: 0 })).body
      .isCorrect,
    false,
  );
  assert.equal(
    (await api.get("/api/practice/answers").set(student)).body[0].explanation,
    "Revised explanation.",
  );
});

test("mistakes merge practice and mock answers in time order", async (t) => {
  const { api } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    adminEmail,
    dummyOtpEnabled: true,
  });
  const admin = {
    Authorization: "Bearer " + (await loginAdmin(api)).body.token,
  };
  const student = await signInStudent(api);
  const created = (
    await api.post("/api/admin/questions").set(admin).send(question)
  ).body;
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const takeIncorrectMock = async () => {
      const start = (
        await api
          .post("/api/student/attempts")
          .set(student)
          .send({
            requestId: randomUUID(),
            chapters: ["Anatomy"],
            count: 1,
            durationMinutes: 5,
          })
      ).body;
      await api
        .put(`/api/student/attempts/${start.id}/answers/${created.id}`)
        .set(student)
        .send({ expectedVersion: 1, option: 0 });
      assert.equal(
        (
          await api
            .post(`/api/student/attempts/${start.id}/submit`)
            .set(student)
            .send({ expectedVersion: 2 })
        ).status,
        200,
      );
    };
    await takeIncorrectMock();
    now += 1000;
    await api
      .post(`/api/practice/questions/${created.id}/answer`)
      .set(student)
      .send({ version: 1, option: 1 });
    assert.deepEqual(
      (await api.get("/api/student/mistakes").set(student)).body,
      [],
    );
    now += 1000;
    await takeIncorrectMock();
    assert.equal(
      (await api.get("/api/student/mistakes").set(student)).body.length,
      1,
    );
    await api
      .post(`/api/practice/questions/${created.id}/answer`)
      .set(student)
      .send({ version: 1, option: 1 });
    assert.equal(
      (await api.get("/api/student/mistakes").set(student)).body.length,
      1,
    );
    now += 1000;
    await api
      .post(`/api/practice/questions/${created.id}/answer`)
      .set(student)
      .send({ version: 1, option: 1 });
    assert.deepEqual(
      (await api.get("/api/student/mistakes").set(student)).body,
      [],
    );
  } finally {
    Date.now = realNow;
  }
});

test("personal flashcard reviews are owned, versioned and idempotent", async (t) => {
  const { api } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    dummyOtpEnabled: true,
  });
  const student = await signInStudent(api);
  const other = await signInStudent(api, "other@example.com");
  assert.equal((await api.get("/api/student/flashcards")).status, 401);
  const created = await api
    .post("/api/student/flashcards")
    .set(student)
    .send({ chapter: "Anatomy", front: "Question", back: "Answer" });
  assert.equal(created.status, 201);
  assert.deepEqual(
    (await api.get("/api/student/flashcards").set(other)).body.cards,
    [],
  );
  const path = `/api/student/flashcards/${created.body.id}`;
  const eventId = randomUUID();
  const reviewed = await api
    .post(path + "/review")
    .set(student)
    .send({ eventId, expectedVersion: 1, rating: "good" });
  assert.equal(reviewed.body.version, 2);
  assert.equal(reviewed.body.intervalDays, 3);
  assert.equal(
    (
      await api
        .post(path + "/review")
        .set(student)
        .send({ eventId, expectedVersion: 1, rating: "good" })
    ).body.version,
    2,
  );
  assert.equal(
    (
      await api
        .post(path + "/review")
        .set(student)
        .send({ eventId, expectedVersion: 1, rating: "easy" })
    ).status,
    409,
  );
  assert.equal(
    (
      await api
        .post(path + "/review")
        .set(student)
        .send({ eventId: randomUUID(), expectedVersion: 1, rating: "again" })
    ).status,
    409,
  );
  assert.equal(
    (
      await api
        .post(path + "/review")
        .set(other)
        .send({ eventId: randomUUID(), expectedVersion: 1, rating: "good" })
    ).status,
    404,
  );
  assert.equal(
    (await api.delete(path).set(student).send({ expectedVersion: 1 })).status,
    409,
  );
  assert.equal(
    (await api.delete(path).set(student).send({ expectedVersion: 2 })).status,
    200,
  );
  assert.equal(
    (await api.get("/api/student/flashcards").set(student)).body.cards.length,
    0,
  );
});

test("study plans enforce ownership, validation and optimistic edits", async (t) => {
  const { api } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    dummyOtpEnabled: true,
  });
  const student = await signInStudent(api);
  const other = await signInStudent(api, "other@example.com");
  const plan = {
    targetDate: "2027-06-01",
    daysPerWeek: 4,
    hoursPerWeek: 10,
    tasks: [
      {
        id: "550e8400-e29b-41d4-a716-446655440000",
        chapter: "Anatomy",
        title: "Review anatomy",
        dueDate: "2027-05-01",
        done: false,
      },
    ],
  };
  assert.equal((await api.get("/api/student/study-plan")).status, 401);
  assert.deepEqual(
    (await api.get("/api/student/study-plan").set(student)).body,
    { version: 0, plan: null },
  );
  assert.equal(
    (
      await api
        .put("/api/student/study-plan")
        .set(student)
        .send({
          expectedVersion: 0,
          plan: { ...plan, targetDate: "2027-02-31" },
        })
    ).status,
    422,
  );
  assert.equal(
    (
      await api
        .put("/api/student/study-plan")
        .set(student)
        .send({ expectedVersion: 0, plan })
    ).body.version,
    1,
  );
  assert.deepEqual((await api.get("/api/student/study-plan").set(other)).body, {
    version: 0,
    plan: null,
  });
  assert.equal(
    (
      await api
        .put("/api/student/study-plan")
        .set(student)
        .send({ expectedVersion: 0, plan })
    ).status,
    409,
  );
  const updated = { ...plan, tasks: [{ ...plan.tasks[0], done: true }] };
  assert.equal(
    (
      await api
        .put("/api/student/study-plan")
        .set(student)
        .send({ expectedVersion: 1, plan: updated })
    ).body.version,
    2,
  );
  assert.equal(
    (await api.get("/api/student/study-plan").set(student)).body.plan.tasks[0]
      .done,
    true,
  );
  const chosenDays = { ...updated, studyDays: [1, 2, 3, 4] };
  assert.equal(
    (
      await api
        .put("/api/student/study-plan")
        .set(student)
        .send({
          expectedVersion: 2,
          plan: { ...chosenDays, studyDays: [1, 1, 3, 4] },
        })
    ).status,
    422,
  );
  assert.equal(
    (
      await api
        .put("/api/student/study-plan")
        .set(student)
        .send({
          expectedVersion: 2,
          plan: { ...chosenDays, studyDays: [1, 2] },
        })
    ).status,
    422,
  );
  assert.equal(
    (
      await api
        .put("/api/student/study-plan")
        .set(student)
        .send({ expectedVersion: 2, plan: chosenDays })
    ).status,
    200,
  );
  assert.deepEqual(
    (await api.get("/api/student/study-plan").set(student)).body.plan.studyDays,
    [1, 2, 3, 4],
  );
});

test("standalone questions support editing, practice, reports and version conflicts", async (t) => {
  const { api } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    adminEmail,
    dummyOtpEnabled: true,
  });
  const student = await signInStudent(api);
  assert.equal(
    (await api.post("/api/admin/questions").send(question)).status,
    401,
  );
  const login = await loginAdmin(api);
  const auth = { Authorization: "Bearer " + login.body.token };
  const created = await api
    .post("/api/admin/questions")
    .set(auth)
    .send(question);
  assert.equal(created.status, 201);
  await api
    .post("/api/admin/questions")
    .set(auth)
    .send({ ...question, stem: "A draft question", published: false });
  const list = await api.get("/api/practice/questions").set(student);
  assert.equal(list.body.length, 1);
  assert.deepEqual((await api.get("/api/public/catalog-summary")).body, {
    questionCount: 1,
    chapterCount: 1,
  });
  assert.deepEqual((await api.get("/api/public/chapters")).body, [
    { name: "Anatomy", questionCount: 1 },
  ]);
  assert.equal(
    (
      await api
        .get("/api/practice/questions")
        .set(student)
        .query({ chapter: "Other" })
    ).body.length,
    0,
  );
  assert.equal(
    (
      await api
        .get("/api/practice/questions")
        .set(student)
        .query({ chapter: "Anatomy" })
    ).body.length,
    1,
  );
  assert.equal(
    (
      await api
        .get("/api/practice/questions")
        .set(student)
        .query({ chapter: "" })
    ).status,
    422,
  );
  assert.equal(list.body[0].id, created.body.id);
  assert.equal(list.body[0].correct, undefined);
  assert.equal(list.body[0].explanation, undefined);
  const path = "/api/practice/questions/" + created.body.id;
  assert.equal(
    (
      await api
        .post(path + "/answer")
        .set(student)
        .send({ version: 2, option: 1 })
    ).status,
    409,
  );
  assert.deepEqual(
    (
      await api
        .post(path + "/answer")
        .set(student)
        .send({ version: 1, option: 0 })
    ).body,
    { correct: 1, explanation: "B is correct.", isCorrect: false },
  );
  assert.equal(
    (
      await api
        .post(path + "/reports")
        .set(student)
        .send({ version: 1, message: "Please review" })
    ).status,
    201,
  );
  assert.equal((await api.get("/api/admin/question-reports")).status, 401);
  const reports = await api.get("/api/admin/question-reports").set(auth);
  assert.equal(reports.body[0].questionId, created.body.id);
  assert.equal(reports.body[0].questionVersion, 1);
  assert.equal(reports.body[0].questionStem, question.stem);
  const updated = await api
    .put("/api/admin/questions/" + created.body.id)
    .set(auth)
    .send({ ...created.body, stem: "Updated question", published: false });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.version, 2);
  assert.equal(
    (
      await api
        .put("/api/admin/questions/" + created.body.id)
        .set(auth)
        .send(created.body)
    ).status,
    409,
  );
  assert.equal(
    (
      await api
        .post(path + "/answer")
        .set(student)
        .send({ version: 2, option: 1 })
    ).status,
    404,
  );
  assert.equal(
    (await api.get("/api/practice/questions").set(student)).body.length,
    0,
  );
  assert.equal((await api.get("/api/sets")).status, 404);
  assert.equal((await api.get("/api/admin/sets").set(auth)).status, 404);
});

test("CSV import accepts individual questions and rejects invalid rows before writing", async (t) => {
  const { api } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    adminEmail,
    dummyOtpEnabled: true,
  });
  const login = await loginAdmin(api);
  const auth = { Authorization: "Bearer " + login.body.token };
  const header =
    "chapter,published,stem,option_a,option_b,option_c,option_d,correct,explanation,source";
  const row =
    'Anatomy,true,"A question, with a comma",A,B,C,D,B,Explanation,Book';
  const invalid = "Anatomy,true,Invalid question,A,A,C,D,B,Explanation,Book";
  assert.equal(
    (
      await api
        .post("/api/admin/questions/import")
        .send({ csv: [header, row].join("\n") })
    ).status,
    401,
  );
  assert.equal(
    (
      await api
        .post("/api/admin/questions/import")
        .set(auth)
        .send({ csv: [header, row, invalid].join("\n") })
    ).status,
    422,
  );
  assert.equal(
    (await api.get("/api/admin/questions").set(auth)).body.length,
    0,
  );
  const imported = await api
    .post("/api/admin/questions/import")
    .set(auth)
    .send({ csv: [header, row].join("\n") });
  assert.equal(imported.status, 201);
  assert.equal(imported.body.count, 1);
  const all = await api.get("/api/admin/questions").set(auth);
  assert.equal(all.body[0].stem, "A question, with a comma");
  assert.equal(all.body[0].correct, 1);
  assert.equal(all.body[0].source, "Book");
});

test("public chapter catalog and filtered practice include only published questions", async (t) => {
  const { api } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    adminEmail,
    dummyOtpEnabled: true,
  });
  const student = await signInStudent(api);
  const login = await loginAdmin(api);
  const auth = { Authorization: "Bearer " + login.body.token };
  await api.post("/api/admin/questions").set(auth).send(question);
  await api
    .post("/api/admin/questions")
    .set(auth)
    .send({ ...question, chapter: "Surgery & care", stem: "Another question" });
  await api
    .post("/api/admin/questions")
    .set(auth)
    .send({ ...question, chapter: "Draft only", published: false });
  assert.deepEqual((await api.get("/api/public/chapters")).body, [
    { name: "Anatomy", questionCount: 1 },
    { name: "Surgery & care", questionCount: 1 },
  ]);
  const filtered = await api
    .get("/api/practice/questions")
    .set(student)
    .query({ chapter: "Surgery & care" });
  assert.equal(filtered.body.length, 1);
  assert.equal(filtered.body[0].stem, "Another question");
  assert.equal(filtered.body[0].correct, undefined);
  assert.equal(
    (
      await api
        .get("/api/practice/questions")
        .set(student)
        .query({ chapter: "Draft only" })
    ).body.length,
    0,
  );
});

test("legacy questions and reports retain stable identity and report context", () => {
  const [migrated] = migrateLegacySets([
    {
      id: "legacy-id",
      title: "MRCS Mock 1: Applied Anatomy",
      version: 3,
      published: true,
      questions: [question],
    },
  ]);
  assert.equal(migrated.id, "legacy-id-0");
  assert.equal(migrated.chapter, "Applied Anatomy");
  assert.equal(migrated.version, 3);
  assert.equal(migrated.correct, question.correct);
  const [report] = migrateLegacyReports(
    [
      {
        id: "report-id",
        setId: "legacy-id",
        questionIndex: 0,
        setVersion: 2,
        questionStem: "Original stem",
        message: "Review",
        createdAt: 123,
      },
    ],
    new Set([migrated.id]),
  );
  assert.equal(report.questionId, migrated.id);
  assert.equal(report.questionVersion, 2);
  assert.equal(report.questionStem, "Original stem");
  assert.throws(() =>
    migrateLegacyReports(
      [
        {
          id: "report-id",
          setId: "missing",
          questionIndex: 0,
          setVersion: 1,
          questionStem: "Original",
          message: "Review",
          createdAt: 123,
        },
      ],
      new Set(),
    ),
  );
});

test("student OTP verifies only the issued code and is single-use", async (t) => {
  const { api, pool } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    adminEmail,
    dummyOtpEnabled: true,
  });
  assert.equal(
    (
      await api
        .post("/api/auth/otp/verify")
        .send({ email: "student@example.com", code: "000000" })
    ).status,
    401,
  );
  const requested = await api
    .post("/api/auth/otp/request")
    .send({ email: " Student@Example.com " });
  assert.equal(requested.status, 200);
  assert.equal(requested.body.demoOtp, undefined);
  assert.equal(requested.headers["cache-control"], "no-store");

  assert.equal(
    (
      await api
        .post("/api/auth/otp/verify")
        .send({ email: "other@example.com", code: "000000" })
    ).status,
    401,
  );
  assert.equal(
    (
      await api
        .post("/api/auth/otp/verify")
        .send({ email: "student@example.com", code: "12345a" })
    ).status,
    422,
  );
  assert.equal(
    (
      await api
        .post("/api/auth/otp/verify")
        .send({ email: "student@example.com", code: "000000" })
    ).status,
    401,
  );
  const verified = await api
    .post("/api/auth/otp/verify")
    .send({ email: "student@example.com", code: "123456" });
  assert.equal(verified.status, 200);
  assert.deepEqual(verified.body.user, { email: "student@example.com" });
  await api
    .post("/api/auth/otp/request")
    .send({ email: "STUDENT@example.com" });
  const returning = await api
    .post("/api/auth/otp/verify")
    .send({ email: "student@example.com", code: "123456" });
  assert.equal(returning.status, 200);
  assert.equal(
    (await pool.query("SELECT count(*)::int AS count FROM student_accounts"))
      .rows[0].count,
    1,
  );

  const studentAuth = { Authorization: "Bearer " + verified.body.token };
  assert.equal(
    (await api.get("/api/auth/session").set(studentAuth)).body.user.email,
    "student@example.com",
  );
  assert.equal(
    (await api.get("/api/admin/questions").set(studentAuth)).status,
    401,
  );
  assert.equal(
    (
      await api
        .post("/api/auth/otp/verify")
        .send({ email: "student@example.com", code: "123456" })
    ).status,
    401,
  );

  const adminLogin = await loginAdmin(api);
  assert.equal(
    (
      await api
        .get("/api/auth/session")
        .set({ Authorization: "Bearer " + adminLogin.body.token })
    ).status,
    401,
  );
  assert.equal((await api.get("/api/practice/questions")).status, 401);
  assert.equal(
    (await api.get("/api/practice/questions").set(studentAuth)).headers[
      "cache-control"
    ],
    "no-store",
  );
  assert.equal(
    (
      await api
        .post("/api/practice/questions/example/answer")
        .send({ version: 1, option: 0 })
    ).status,
    401,
  );
  assert.equal(
    (
      await api
        .post("/api/practice/questions/example/reports")
        .send({ version: 1, message: "Review" })
    ).status,
    401,
  );
  assert.equal(
    (
      await api
        .get("/api/practice/questions")
        .set({ Authorization: "Bearer " + adminLogin.body.token })
    ).status,
    401,
  );
  assert.equal(
    (await api.get("/api/admin/session").set(studentAuth)).status,
    401,
  );
  assert.equal(
    (
      await api
        .get("/api/admin/session")
        .set({ Authorization: "Bearer " + adminLogin.body.token })
    ).status,
    200,
  );
  assert.equal(
    (await api.post("/api/auth/logout").set(studentAuth)).status,
    200,
  );
  assert.equal(
    (await api.get("/api/practice/questions").set(studentAuth)).status,
    401,
  );
  const adminAuth = { Authorization: "Bearer " + adminLogin.body.token };
  assert.equal(
    (await api.post("/api/admin/logout").set(adminAuth)).status,
    200,
  );
  assert.equal(
    (await api.get("/api/admin/session").set(adminAuth)).status,
    401,
  );
});

test("verification codes are delivered, replaced, and locked after repeated failures", async (t) => {
  const sent: { email: string; code: string }[] = [];
  let next = 111111;
  const service = {
    generateCode: () => String(next++),
    sendCode: async (email: string, code: string) => {
      sent.push({ email, code });
    },
  };
  const { api } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    adminEmail,
    dummyOtpEnabled: true,
    verificationEmail: service,
  });
  const first = await api
    .post("/api/auth/otp/request")
    .send({ email: "student@example.com" });
  assert.equal(first.status, 200);
  assert.deepEqual(sent[0], { email: "student@example.com", code: "111111" });
  assert.equal(JSON.stringify(first.body).includes("111111"), false);
  await api
    .post("/api/auth/otp/request")
    .send({ email: "student@example.com" });
  assert.equal(
    (
      await api
        .post("/api/auth/otp/verify")
        .send({ email: "student@example.com", code: "111111" })
    ).status,
    401,
  );
  assert.equal(
    (
      await api
        .post("/api/auth/otp/verify")
        .send({ email: "student@example.com", code: "111112" })
    ).status,
    200,
  );
  await api
    .post("/api/auth/otp/request")
    .send({ email: "student@example.com" });
  for (let i = 0; i < 5; i++)
    assert.equal(
      (
        await api
          .post("/api/auth/otp/verify")
          .send({ email: "student@example.com", code: "000000" })
      ).status,
      401,
    );
  assert.equal(
    (
      await api
        .post("/api/auth/otp/verify")
        .send({ email: "student@example.com", code: "111113" })
    ).status,
    401,
  );
  const adminOtp = await api
    .post("/api/admin/otp/request")
    .send({ password: "test-password-long" });
  assert.deepEqual(sent[3], { email: adminEmail, code: "111114" });
  for (let i = 0; i < 5; i++)
    assert.equal(
      (
        await api
          .post("/api/admin/login")
          .send({ challenge: adminOtp.body.challenge, code: "000000" })
      ).status,
      401,
    );
  assert.equal(
    (
      await api
        .post("/api/admin/login")
        .send({ challenge: adminOtp.body.challenge, code: "111114" })
    ).status,
    401,
  );
});

test("console email service logs a generated code without returning it to the client", async (t) => {
  const { api } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    dummyOtpEnabled: true,
    verificationEmail: consoleVerificationEmail,
  });
  const original = console.log;
  let log = "";
  console.log = (message: string) => {
    log = message;
  };
  let responseBody: unknown;
  let status = 0;
  try {
    const response = await api
      .post("/api/auth/otp/request")
      .send({ email: "student@example.com" });
    responseBody = response.body;
    status = response.status;
  } finally {
    console.log = original;
  }
  const code = /^Verification code for student@example\.com: (\d{6})$/.exec(
    log,
  )?.[1];
  assert.ok(code);
  assert.equal(status, 200);
  assert.equal(JSON.stringify(responseBody).includes(code), false);
  assert.equal(
    (
      await api
        .post("/api/auth/otp/verify")
        .send({ email: "student@example.com", code })
    ).status,
    200,
  );
});

test("a delivery failure does not leave a usable student challenge", async (t) => {
  const service = {
    generateCode: () => "123456",
    sendCode: async () => {
      throw Error("Delivery unavailable");
    },
  };
  const { api } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    dummyOtpEnabled: true,
    verificationEmail: service,
  });
  assert.equal(
    (
      await api
        .post("/api/auth/otp/request")
        .send({ email: "student@example.com" })
    ).status,
    500,
  );
  assert.equal(
    (
      await api
        .post("/api/auth/otp/verify")
        .send({ email: "student@example.com", code: "123456" })
    ).status,
    401,
  );
});

test("admin requires password and a single-use email challenge", async (t) => {
  const secret = "secret".repeat(10);
  const { api, makeApi } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret,
    adminEmail,
    dummyOtpEnabled: true,
  });
  const missing = makeApi({ adminEmail: undefined });
  assert.equal(
    (
      await missing
        .post("/api/admin/otp/request")
        .send({ password: "test-password-long" })
    ).status,
    503,
  );
  assert.equal(
    (
      await api
        .post("/api/admin/otp/request")
        .send({ password: "wrong-password" })
    ).status,
    401,
  );
  assert.equal(
    (
      await api
        .post("/api/admin/login")
        .send({ password: "test-password-long", code: "123456" })
    ).status,
    422,
  );
  const otp = await api
    .post("/api/admin/otp/request")
    .send({ password: "test-password-long" });
  assert.equal(otp.status, 200);
  assert.equal(otp.body.demoOtp, undefined);
  assert.equal(
    (
      await api
        .post("/api/admin/login")
        .send({ challenge: otp.body.challenge, code: "12345a" })
    ).status,
    422,
  );
  assert.equal(
    (
      await api
        .post("/api/admin/login")
        .send({ challenge: otp.body.challenge, code: "000000" })
    ).status,
    401,
  );
  const login = await api
    .post("/api/admin/login")
    .send({ challenge: otp.body.challenge, code: "123456" });
  assert.equal(login.status, 200);
  assert.equal(
    (
      await api
        .post("/api/admin/login")
        .send({ challenge: otp.body.challenge, code: "999999" })
    ).status,
    401,
  );
  assert.equal(
    (
      await api
        .get("/api/admin/session")
        .set({ Authorization: "Bearer " + login.body.token + ".extra" })
    ).status,
    401,
  );
  const expiry = String(Date.now() + 60_000);
  const oldToken =
    expiry +
    "." +
    createHmac("sha256", secret).update(expiry).digest("base64url");
  assert.equal(
    (
      await api
        .get("/api/admin/session")
        .set({ Authorization: "Bearer " + oldToken })
    ).status,
    401,
  );
  const concurrentApi = makeApi();
  const concurrentOtp = await concurrentApi
    .post("/api/admin/otp/request")
    .send({ password: "test-password-long" });
  const concurrent = await Promise.all([
    concurrentApi
      .post("/api/admin/login")
      .send({ challenge: concurrentOtp.body.challenge, code: "123456" }),
    concurrentApi
      .post("/api/admin/login")
      .send({ challenge: concurrentOtp.body.challenge, code: "123456" }),
  ]);
  assert.deepEqual(
    concurrent.map((response) => response.status).sort(),
    [200, 401],
  );
});

test("student demo OTP is disabled unless explicitly enabled", async (t) => {
  const { api } = await createTestApi(t, {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    adminEmail,
  });
  assert.equal(
    (
      await api
        .post("/api/auth/otp/request")
        .send({ email: "student@example.com" })
    ).status,
    503,
  );
  assert.equal(
    (
      await api
        .post("/api/admin/otp/request")
        .send({ password: "test-password-long" })
    ).status,
    503,
  );
  assert.equal(
    (
      await api
        .post("/api/auth/otp/verify")
        .send({ email: "student@example.com", code: "123456" })
    ).status,
    503,
  );
  assert.equal(
    (
      await api
        .post("/api/admin/login")
        .send({ challenge: "a".repeat(43), code: "123456" })
    ).status,
    503,
  );
});

test("server refuses dummy OTP outside development", () => {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "src/server.ts"],
    {
      cwd: new URL("..", import.meta.url),
      env: {
        ...process.env,
        ADMIN_PASSWORD: "test-password-long",
        SESSION_SECRET: "secret".repeat(10),
        NODE_ENV: "production",
        DUMMY_OTP_ENABLED: "true",
      },
      encoding: "utf8",
    },
  );
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /DUMMY_OTP_ENABLED is only allowed when NODE_ENV=development/,
  );
});

test("student and admin demo challenges expire", async (t) => {
  const config = {
    adminPassword: "test-password-long",
    secret: "secret".repeat(10),
    dummyOtpEnabled: true,
  };
  const { makeApi } = await createTestApi(t, config);
  const expiredApi = makeApi();
  await expiredApi
    .post("/api/auth/otp/request")
    .send({ email: "expired@example.com" });
  const realNow = Date.now;
  Date.now = () => realNow() + 6 * 60_000;
  try {
    assert.equal(
      (
        await expiredApi
          .post("/api/auth/otp/verify")
          .send({ email: "expired@example.com", code: "123456" })
      ).status,
      401,
    );
  } finally {
    Date.now = realNow;
  }

  const adminApi = makeApi({ adminEmail });
  const otp = await adminApi
    .post("/api/admin/otp/request")
    .send({ password: "test-password-long" });
  Date.now = () => realNow() + 6 * 60_000;
  try {
    assert.equal(
      (
        await adminApi
          .post("/api/admin/login")
          .send({ challenge: otp.body.challenge, code: "123456" })
      ).status,
      401,
    );
  } finally {
    Date.now = realNow;
  }
});
