import type { RequestHandler } from "express";
import { z } from "zod";
import { createDailyChallengeRepository, DailyExpired, DailyInvalidAnswer, DailyUnavailable } from "../repositories/dailyChallengeRepository.js";

const answersSchema = z
  .object({
    answers: z.record(z.string().min(1), z.number().int().min(0).max(4)),
  })
  .strict();
const challengeSchema = z
  .object({
    date: z.string().date(),
    kind: z.enum(["quiz", "mock"]),
    questionIds: z.array(z.string().min(1)).min(5).max(100),
    durationMinutes: z.number().int().min(1).max(240),
  })
  .strict();
const today = (kind: "quiz" | "mock") => new Date(Date.now() - (kind === "mock" ? 21_600_000 : 0)).toISOString().slice(0, 10);

export function createDailyChallengeController(
  repository: ReturnType<typeof createDailyChallengeRepository>,
) {
  const owner = (res: Parameters<RequestHandler>[1]) =>
    (res.locals.student as { email: string }).email;
  const get =
    (kind: "quiz" | "mock"): RequestHandler =>
    async (_req, res) => {
      try {
        res.json(await repository.get(kind, today(kind), owner(res)));
      } catch (error) {
        if (!(error instanceof DailyUnavailable)) throw error;
        res.status(404).json({ error: error.message });
      }
    };
  const submit =
    (kind: "quiz" | "mock"): RequestHandler =>
    async (req, res) => {
      const parsed = answersSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(422).json({ error: "Provide answers for the challenge." });
        return;
      }
      try {
        res.json(
            await repository.submit(kind, today(kind), owner(res), parsed.data.answers),
        );
      } catch (error) {
        if (error instanceof DailyInvalidAnswer) {
          res.status(422).json({ error: "Choose an available answer for each question." });
          return;
        }
        if (error instanceof DailyExpired || error instanceof DailyUnavailable) {
          res.status(error instanceof DailyExpired ? 409 : 404).json({ error: error.message });
          return;
        }
        throw error;
      }
    };
  const save = (kind: "quiz" | "mock"): RequestHandler => async (req, res) => {
    const parsed = answersSchema.safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: "Provide valid answers." }); return; }
    try { await repository.save(kind, today(kind), owner(res), parsed.data.answers); res.json({ ok: true }); }
    catch (error) {
      if (error instanceof DailyInvalidAnswer || error instanceof DailyExpired || error instanceof DailyUnavailable) {
        res.status(error instanceof DailyExpired ? 409 : 422).json({ error: error.message || "Choose valid answers." }); return;
      }
      throw error;
    }
  };
  const leaderboard: RequestHandler = async (req, res) => {
    const date = z.string().date().safeParse(req.query.date ?? today("mock"));
    if (!date.success) {
      res.status(422).json({ error: "Provide a valid leaderboard date." });
      return;
    }
    res.json(await repository.leaderboard(date.data));
  };
  const adminList: RequestHandler = async (_req, res) =>
    res.json(await repository.adminChallenges());
  const adminSave: RequestHandler = async (req, res) => {
    const parsed = challengeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: "Provide a valid dated challenge." });
      return;
    }
    await repository.saveChallenge(
      parsed.data.date,
      parsed.data.kind,
      parsed.data.questionIds,
      parsed.data.durationMinutes,
    );
    res.json(parsed.data);
  };
  return {
    quiz: get("quiz"),
    submitQuiz: submit("quiz"),
    mock: get("mock"),
    submitMock: submit("mock"),
    saveQuiz: save("quiz"),
    saveMock: save("mock"),
    leaderboard,
    adminList,
    adminSave,
  };
}
