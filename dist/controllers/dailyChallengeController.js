import { z } from "zod";
import { DailyExpired, DailyInvalidAnswer, DailyUnavailable } from "../repositories/dailyChallengeRepository.js";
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
const today = (kind) => new Date(Date.now() - (kind === "mock" ? 21_600_000 : 0)).toISOString().slice(0, 10);
const calendarEnd = (from) => new Date(Date.parse(from + "T00:00:00Z") + 13 * 86_400_000).toISOString().slice(0, 10);
const calendarInput = z.object({
    days: z.array(z.object({
        date: z.string().date(),
        chapters: z.array(z.string().min(1).max(30)).length(2).refine(codes => codes[0] !== codes[1]),
    }).strict()).min(1).max(14),
}).strict().refine(value => new Set(value.days.map(day => day.date)).size === value.days.length);
export function createDailyChallengeController(repository) {
    const owner = (res) => res.locals.student.email;
    const dateFor = (kind, raw) => {
        if (kind === "quiz" || raw === undefined)
            return today(kind);
        const parsed = z.string().date().safeParse(raw);
        return parsed.success && parsed.data <= today(kind) ? parsed.data : undefined;
    };
    const get = (kind) => async (req, res) => {
        try {
            const date = dateFor(kind, req.query.date);
            if (!date) {
                res.status(404).json({ error: "Daily Mock not found." });
                return;
            }
            res.json(await repository.get(kind, date, owner(res), date === today(kind)));
        }
        catch (error) {
            if (!(error instanceof DailyUnavailable))
                throw error;
            res.status(404).json({ error: error.message });
        }
    };
    const submit = (kind) => async (req, res) => {
        const parsed = answersSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(422).json({ error: "Provide answers for the challenge." });
            return;
        }
        try {
            const date = dateFor(kind, req.query.date);
            if (!date) {
                res.status(404).json({ error: "Daily Mock not found." });
                return;
            }
            res.json(await repository.submit(kind, date, owner(res), parsed.data.answers));
        }
        catch (error) {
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
    const save = (kind) => async (req, res) => {
        const parsed = answersSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(422).json({ error: "Provide valid answers." });
            return;
        }
        const date = dateFor(kind, req.query.date);
        if (!date) {
            res.status(404).json({ error: "Daily Mock not found." });
            return;
        }
        try {
            await repository.save(kind, date, owner(res), parsed.data.answers);
            res.json({ ok: true });
        }
        catch (error) {
            if (error instanceof DailyInvalidAnswer || error instanceof DailyExpired || error instanceof DailyUnavailable) {
                res.status(error instanceof DailyExpired ? 409 : 422).json({ error: error.message || "Choose valid answers." });
                return;
            }
            throw error;
        }
    };
    const leaderboard = async (req, res) => {
        const date = z.string().date().safeParse(req.query.date ?? today("mock"));
        if (!date.success) {
            res.status(422).json({ error: "Provide a valid leaderboard date." });
            return;
        }
        res.json(await repository.leaderboard(date.data));
    };
    const adminList = async (_req, res) => res.json(await repository.adminChallenges());
    const overview = async (_req, res) => {
        try {
            res.json(await repository.overview(today("mock"), owner(res)));
        }
        catch (error) {
            if (!(error instanceof DailyUnavailable))
                throw error;
            res.status(404).json({ error: error.message });
        }
    };
    const calendar = async (_req, res) => {
        const from = today("mock");
        res.json(await repository.calendar(from, calendarEnd(from)));
    };
    const saveCalendar = async (req, res) => {
        const parsed = calendarInput.safeParse(req.body);
        const from = today("mock");
        if (!parsed.success || parsed.data.days.some(day => day.date < from || day.date > calendarEnd(from))) {
            res.status(422).json({ error: "Choose two different chapters for each selected date in the next 14 days." });
            return;
        }
        try {
            await repository.saveCalendar(parsed.data.days);
            res.json(await repository.calendar(from, calendarEnd(from)));
        }
        catch (error) {
            if (!(error instanceof DailyExpired || error instanceof DailyUnavailable))
                throw error;
            res.status(error instanceof DailyExpired ? 409 : 422).json({ error: error.message });
        }
    };
    const adminSave = async (req, res) => {
        const parsed = challengeSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(422).json({ error: "Provide a valid dated challenge." });
            return;
        }
        try {
            await repository.saveChallenge(parsed.data.date, parsed.data.kind, parsed.data.questionIds, parsed.data.durationMinutes);
            res.json({ ...parsed.data, ...(parsed.data.kind === "mock" ? { durationMinutes: parsed.data.questionIds.length } : {}) });
        }
        catch (error) {
            if (!(error instanceof DailyExpired || error instanceof DailyInvalidAnswer))
                throw error;
            res.status(error instanceof DailyExpired ? 409 : 422).json({ error: error.message });
        }
    };
    return {
        quiz: get("quiz"),
        submitQuiz: submit("quiz"),
        mock: get("mock"),
        submitMock: submit("mock"),
        saveQuiz: save("quiz"),
        saveMock: save("mock"),
        leaderboard,
        overview,
        calendar,
        saveCalendar,
        adminList,
        adminSave,
    };
}
