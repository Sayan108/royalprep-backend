import { z } from "zod";
import { questionInputSchema } from "../models/question.js";
import { id } from "../services/questionService.js";
import { parseQuestionCsv } from "../services/csvImport.js";
import { chapterPlacement, orderedChapters } from "../services/syllabus.js";
import { PracticeConflict, PracticeInvalidOption, PracticeNotFound, } from "../repositories/practiceRepository.js";
const answerInput = z.object({
    version: z.number().int().positive(),
    option: z.number().int().min(0).max(4),
});
const reportInput = z.object({
    version: z.number().int().positive(),
    message: z.string().trim().min(1).max(500),
});
export function createQuestionController(service, practice) {
    const listChapters = async (_req, res) => {
        const questions = await service.listQuestions(true);
        const counts = new Map();
        for (const question of questions)
            counts.set(question.chapter, (counts.get(question.chapter) ?? 0) + 1);
        res.json(orderedChapters([...counts]
            .map(([name, questionCount]) => ({ name, questionCount, ...chapterPlacement(name) }))
            .sort((a, b) => a.name.localeCompare(b.name))));
    };
    const catalogSummary = async (_req, res) => {
        const questions = await service.listQuestions(true);
        res.json({
            questionCount: questions.length,
            chapterCount: new Set(questions.map((q) => q.chapter)).size,
        });
    };
    const listPractice = async (req, res) => {
        const chapter = z
            .string()
            .trim()
            .min(1)
            .max(120)
            .optional()
            .safeParse(req.query.chapter);
        if (!chapter.success) {
            res.status(422).json({ error: "Provide a valid chapter filter." });
            return;
        }
        const questions = await service.listPracticeQuestions(chapter.data, res.locals.limitedCourseAccess);
        res.set("Cache-Control", "no-store").json(questions);
    };
    const listQuestions = async (_req, res) => {
        res.json(await service.listQuestions());
    };
    const practiceAnswers = async (_req, res) => {
        const { email } = res.locals.student;
        res.json(await practice.list(email));
    };
    const bookmarks = async (_req, res) => {
        res.json(await practice.bookmarks(res.locals.student.email, res.locals.limitedCourseAccess));
    };
    const setBookmark = async (req, res) => {
        const parsed = z.object({ saved: z.boolean() }).strict().safeParse(req.body);
        if (!parsed.success || typeof req.params.id !== "string" || req.params.id.length > 120) {
            res.status(422).json({ error: "Provide a question ID and saved status." });
            return;
        }
        if (parsed.data.saved && res.locals.limitedCourseAccess && !await service.isFreeQuestion(req.params.id)) {
            res.status(402).json({ error: "This question is included in a study pass." });
            return;
        }
        try {
            await practice.setBookmark(res.locals.student.email, req.params.id, parsed.data.saved);
            res.json(parsed.data);
        }
        catch (error) {
            if (!(error instanceof PracticeNotFound))
                throw error;
            res.status(404).json({ error: "Question is not currently available." });
        }
    };
    const listReports = async (_req, res) => {
        res.json(await service.listReports());
    };
    const create = async (req, res) => {
        const parsed = questionInputSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(422).json({
                error: "Provide a valid question, four or five distinct options, an answer, explanation, chapter and status.",
            });
            return;
        }
        const question = { ...parsed.data, id: id(), version: 1 };
        await service.createQuestions([question]);
        res.status(201).json(question);
    };
    const update = async (req, res) => {
        const parsed = questionInputSchema.safeParse(req.body);
        const version = z.number().int().positive().safeParse(req.body?.version);
        if (!parsed.success || !version.success) {
            res
                .status(422)
                .json({ error: "Provide a valid question and current version." });
            return;
        }
        const existing = await service.readQuestion(String(req.params.id));
        if (!existing) {
            res.status(404).json({ error: "Question not found." });
            return;
        }
        if (existing.version !== version.data) {
            res
                .status(409)
                .json({ error: "Question changed; reload before editing." });
            return;
        }
        const updated = {
            ...parsed.data,
            id: existing.id,
            version: existing.version + 1,
        };
        if (!(await service.updateQuestion(updated, existing.version))) {
            res
                .status(409)
                .json({ error: "Question changed; reload before editing." });
            return;
        }
        res.json(updated);
    };
    const importCsv = async (req, res) => {
        const parsed = z
            .object({ csv: z.string().min(1).max(140_000) })
            .safeParse(req.body);
        if (!parsed.success) {
            res.status(422).json({ error: "Provide a CSV file under 140 KB." });
            return;
        }
        const questions = parseQuestionCsv(parsed.data.csv).map((q) => ({
            ...q,
            id: id(),
            version: 1,
        }));
        await service.createQuestions(questions);
        res.status(201).json({ count: questions.length });
    };
    const answer = async (req, res) => {
        const parsed = answerInput.safeParse(req.body);
        if (!parsed.success) {
            res.status(422).json({ error: "Invalid practice answer." });
            return;
        }
        const { email } = res.locals.student;
        if (res.locals.limitedCourseAccess && !await service.isFreeQuestion(String(req.params.id))) {
            res.status(402).json({ error: "This question is included in a study pass." });
            return;
        }
        try {
            res
                .set("Cache-Control", "no-store")
                .json(await practice.answer(email, String(req.params.id), parsed.data.version, parsed.data.option));
        }
        catch (error) {
            if (error instanceof PracticeNotFound) {
                res.status(404).json({ error: "Question not found." });
                return;
            }
            if (error instanceof PracticeConflict) {
                res.status(409).json({ error: "Question changed; reload practice." });
                return;
            }
            if (error instanceof PracticeInvalidOption) {
                res.status(422).json({ error: "Choose an available answer." });
                return;
            }
            throw error;
        }
    };
    const report = async (req, res) => {
        const parsed = reportInput.safeParse(req.body);
        if (!parsed.success) {
            res
                .status(422)
                .json({ error: "Provide a report of up to 500 characters." });
            return;
        }
        const question = await service.readQuestion(String(req.params.id));
        if (!question?.published) {
            res.status(404).json({ error: "Question not found." });
            return;
        }
        if (question.version !== parsed.data.version) {
            res.status(409).json({ error: "Question changed; reload practice." });
            return;
        }
        await service.createReport({
            id: id(),
            questionId: question.id,
            questionVersion: question.version,
            questionStem: question.stem,
            message: parsed.data.message,
            createdAt: Date.now(),
        });
        res.status(201).json({ ok: true });
    };
    return {
        catalogSummary,
        listChapters,
        listPractice,
        practiceAnswers,
        bookmarks,
        setBookmark,
        listQuestions,
        listReports,
        create,
        update,
        importCsv,
        answer,
        report,
    };
}
