import { randomInt, randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import type { Attempt } from "../models/attempt.js";
import type { Question } from "../models/question.js";
import { createQuestionService } from "../services/questionService.js";
import { chapterPlacement, chapterSyllabus, syllabus } from "../services/syllabus.js";

export const standardMocks = [
  { id: "mini", title: "Mini mock 1", count: 20, paper: 0, free: true },
  { id: "paper-1", title: "Paper 1 full mock 1", count: 180, paper: 1, free: false },
  { id: "paper-2", title: "Paper 2 full mock 1", count: 120, paper: 2, free: false },
] as const;
const defaultMix = { anatomy: 60, physiology: 40, pathology: 40, microbiology: 20, statistics: 20 };
const blueprintGroups = syllabus.filter(group => Object.hasOwn(defaultMix, group.id));
const blueprintSize = standardMocks[1].count;
const blueprintInput = z.object({
  title: z.string().trim().min(1).max(120),
  mix: z.record(z.string(), z.number().int().min(0).max(blueprintSize)),
  calculator: z.boolean(),
  ranked: z.boolean(),
}).strict().refine(value => Object.keys(value.mix).every(key => Object.hasOwn(defaultMix, key)) &&
  Object.values(value.mix).reduce((sum, n) => sum + n, 0) === blueprintSize);
type Blueprint = z.infer<typeof blueprintInput> & {
  id: string;
  questionIds: string[];
  publishedAt: Date | null;
};
const blueprintColumns = 'id, title, mix, question_ids AS "questionIds", calculator, ranked, published_at AS "publishedAt"';

export function shuffleQuestions(items: Question[]) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

export function createMockCatalogController(pool: Pool, questions: ReturnType<typeof createQuestionService>) {
  async function blueprints(publishedOnly = false) {
    const result = await pool.query<Blueprint>(
      `SELECT ${blueprintColumns} FROM mock_blueprints${publishedOnly ? " WHERE published_at IS NOT NULL" : ""} ORDER BY created_at, id`,
    );
    return result.rows;
  }
  async function publishedMock(id: string) {
    const result = await pool.query<Blueprint>(
      `SELECT ${blueprintColumns} FROM mock_blueprints WHERE id=$1 AND published_at IS NOT NULL`, [id],
    );
    return result.rows[0];
  }
  const student: RequestHandler = async (_req, res) => {
    const limited = Boolean(res.locals.limitedCourseAccess);
    const [bank, papers] = await Promise.all([questions.listQuestions(true, limited), blueprints(true)]);
    const published = new Set(bank.map(question => question.id));
    res.json({
      limited,
      mocks: [
        ...standardMocks.map(mock => ({
          ...mock,
          available: mock.paper ? bank.filter(q => chapterPlacement(q.chapter)?.paper === mock.paper).length : bank.length,
        })),
        ...papers.map(mock => ({
          id: mock.id, title: mock.title, count: mock.questionIds.length, paper: 1,
          free: false, ranked: mock.ranked, available: mock.questionIds.filter(id => published.has(id)).length,
        })),
      ],
    });
  };
  const admin: RequestHandler = async (_req, res) => {
    const [bank, papers] = await Promise.all([questions.listQuestions(true), blueprints()]);
    const counts = new Map<string, number>();
    for (const question of bank) {
      const code = chapterPlacement(question.chapter)?.code;
      if (code) counts.set(code, (counts.get(code) ?? 0) + 1);
    }
    const chapters = chapterSyllabus.map(chapter => ({ ...chapter, questionCount: counts.get(chapter.code) ?? 0 }));
    res.json({
      chapters,
      groups: blueprintGroups.map(group => ({ id: group.id, label: group.label, count: defaultMix[group.id as keyof typeof defaultMix] })),
      blueprints: papers.map(({ questionIds, ...mock }) => ({ ...mock, count: questionIds.length })),
    });
  };
  const create: RequestHandler = async (req, res) => {
    const input = blueprintInput.safeParse(req.body);
    if (!input.success) {
      res.status(422).json({ error: `Set a title and a Paper 1 mix totalling ${blueprintSize} questions.` });
      return;
    }
    const [bank, recent] = await Promise.all([
      questions.listQuestions(true),
      pool.query<{ question_ids: string[] }>(
        "SELECT question_ids FROM daily_challenges WHERE kind='mock' AND challenge_date BETWEEN $1 AND $2",
        [new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10), new Date().toISOString().slice(0, 10)],
      ),
    ]);
    const used = new Set(recent.rows.flatMap(row => row.question_ids));
    const ids: string[] = [];
    for (const group of blueprintGroups) {
      const count = input.data.mix[group.id] ?? 0;
      const available = bank.filter(q => !used.has(q.id) && chapterPlacement(q.chapter)?.group === group.id);
      if (count > available.length) {
        res.status(422).json({ error: `${group.label} has ${available.length} eligible questions after excluding recent Daily Mocks.` });
        return;
      }
      ids.push(...shuffleQuestions(available).slice(0, count).map(question => question.id));
    }
    const { title, mix, calculator, ranked } = input.data;
    const id = randomUUID();
    await pool.query(
      "INSERT INTO mock_blueprints (id,title,mix,question_ids,calculator,ranked) VALUES ($1,$2,$3::jsonb,$4::jsonb,$5,$6)",
      [id, title, JSON.stringify(mix), JSON.stringify(ids), calculator, ranked],
    );
    res.status(201).json({ id, title, mix, calculator, ranked, count: ids.length, publishedAt: null });
  };
  const publish: RequestHandler = async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) { res.status(404).json({ error: "Mock not found." }); return; }
    const result = await pool.query<Blueprint>(`SELECT ${blueprintColumns} FROM mock_blueprints WHERE id=$1`, [id.data]);
    const mock = result.rows[0];
    if (!mock) { res.status(404).json({ error: "Mock not found." }); return; }
    const bank = new Set((await questions.listQuestions(true)).map(question => question.id));
    if (!mock.questionIds.every(question => bank.has(question))) {
      res.status(409).json({ error: "Some questions are no longer published. Build a replacement draft." });
      return;
    }
    await pool.query("UPDATE mock_blueprints SET published_at=now() WHERE id=$1 AND published_at IS NULL", [id.data]);
    res.json({ ok: true });
  };
  const leaderboard: RequestHandler = async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    const mock = id.success ? await publishedMock(id.data) : undefined;
    if (!mock?.ranked) { res.status(404).json({ error: "Ranked mock not found." }); return; }
    const result = await pool.query<{ payload: Attempt; owner: string; nickname: string | null }>(
      `SELECT a.payload, a.owner_email AS owner, p.nickname FROM custom_attempts a
       LEFT JOIN student_profiles p ON p.email=a.owner_email JOIN student_accounts s ON s.email=a.owner_email
       WHERE s.deleted_at IS NULL AND a.payload->>'mockId'=$1`, [mock.id],
    );
    const now = Date.now();
    const scored = result.rows.flatMap(({ payload, owner, nickname }) => {
      const finishedAt = payload.submittedAt ?? payload.deadline;
      if (finishedAt === null || finishedAt > now) return [];
      const score = payload.questions.filter(q => payload.answers[q.id] === q.correct).length;
      return [{ student: nickname || `Candidate ${payload.id.slice(0, 8)}`, isMe: owner === res.locals.student.email, score, seconds: Math.floor((finishedAt - payload.createdAt) / 1000) }];
    }).sort((a, b) => b.score - a.score || a.seconds - b.seconds);
    res.json(scored.slice(0, 100).map((row, index) => ({ ...row, rank: index + 1 })));
  };
  return { student, admin, create, publish, publishedMock, leaderboard };
}
