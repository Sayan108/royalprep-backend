import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { answerMutationSchema, attemptView, flagMutationSchema, startAttemptSchema, submitSchema, } from "../models/attempt.js";
import { AttemptNotFound, } from "../repositories/attemptRepository.js";
import { handoverId } from "../services/handoverId.js";
import { shuffleQuestions, standardMocks } from "./mockCatalogController.js";
import { chapterPlacement, orderedChapters } from "../services/syllabus.js";
export function createAttemptController(repository, questions, practice, mockCatalog) {
    const owner = (res) => res.locals.student.email;
    const expire = (attempt, now) => {
        if (attempt.status === "active" && attempt.deadline !== null && now >= attempt.deadline) {
            attempt.status = "submitted";
            attempt.submittedAt = attempt.deadline;
            attempt.version++;
        }
    };
    async function mutate(res, id, change) {
        if (!z.string().uuid().safeParse(id).success) {
            res.status(404).json({ error: "Mock attempt not found." });
            return;
        }
        try {
            const result = await repository.mutate(owner(res), String(id), (attempt, now) => {
                expire(attempt, now);
                return change(attempt, now);
            });
            res.status(result.status).json(result.body);
        }
        catch (error) {
            if (error instanceof AttemptNotFound) {
                res.status(404).json({ error: "Mock attempt not found." });
                return;
            }
            throw error;
        }
    }
    async function history(email) {
        const [answers, past, bookmarks] = await Promise.all([
            practice.list(email), repository.history(email), practice.bookmarks(email),
        ]);
        const latest = new Map(answers.map(answer => [answer.questionId, {
                version: answer.questionVersion, time: answer.answeredAt, correct: answer.isCorrect,
            }]));
        const now = Date.now();
        for (const attempt of past) {
            if (attempt.status === "active" && attempt.mode !== "tutor" &&
                (attempt.deadline === null || attempt.deadline > now))
                continue;
            for (const question of attempt.questions) {
                const choice = attempt.answers[question.id];
                const time = attempt.answeredAt?.[question.id] ?? attempt.submittedAt ?? attempt.createdAt;
                if (choice === undefined || time <= (latest.get(question.id)?.time ?? -1))
                    continue;
                latest.set(question.id, { version: question.version, time, correct: choice === question.correct });
            }
        }
        return { answers: latest, saved: new Set(bookmarks.map(question => question.id)) };
    }
    const inventory = async (_req, res) => {
        const limited = Boolean(res.locals.limitedCourseAccess);
        const [bank, state] = await Promise.all([questions.listQuestions(true, limited), history(owner(res))]);
        const entries = new Map();
        for (const question of bank) {
            const entry = entries.get(question.chapter) ?? { name: question.chapter, all: 0, new: 0, incorrect: 0, saved: 0, answered: 0, correct: 0 };
            const answer = state.answers.get(question.id);
            entry.all++;
            if (state.saved.has(question.id))
                entry.saved++;
            if (!answer || answer.version !== question.version)
                entry.new++;
            else {
                entry.answered++;
                if (answer.correct)
                    entry.correct++;
                else
                    entry.incorrect++;
            }
            entries.set(question.chapter, entry);
        }
        res.json({ limited, chapters: orderedChapters([...entries.values()].map(entry => ({ ...entry, ...chapterPlacement(entry.name) }))) });
    };
    const start = async (req, res) => {
        const parsed = startAttemptSchema.safeParse(req.body);
        if (!parsed.success) {
            res
                .status(422)
                .json({ error: "Choose valid chapters, question count and duration." });
            return;
        }
        const limited = Boolean(res.locals.limitedCourseAccess);
        const input = parsed.data;
        const preset = "preset" in input ? input.preset : undefined;
        const custom = "chapters" in input ? input : undefined;
        const standard = standardMocks.find(mock => mock.id === preset);
        const blueprint = preset && !standard ? await mockCatalog.publishedMock(preset) : undefined;
        if (preset && !standard && !blueprint) {
            res.status(404).json({ error: "Published mock not found." });
            return;
        }
        if (limited && preset && !standard?.free) {
            res.status(402).json({ error: "Full mocks are included in a study pass. See Plan & billing." });
            return;
        }
        const mode = custom?.mode ?? "exam";
        const count = custom?.count ?? standard?.count ?? blueprint.questionIds.length;
        const filter = custom?.filter ?? "all";
        const chapters = [...(custom?.chapters ?? [])].sort();
        const legacyMini = limited && custom && !custom.mode && filter === "all" && count <= 20;
        const ranked = blueprint?.ranked ?? false;
        const requestId = (limited && (standard?.free || legacyMini)) ? handoverId("free-mini:" + owner(res))
            : ranked ? handoverId(`ranked:${preset}:${owner(res)}`) : input.requestId;
        const fingerprint = createHash("sha256")
            .update(JSON.stringify(preset ? { preset } : {
            chapters, count, durationMinutes: custom?.durationMinutes,
            ...(custom?.mode ? { mode } : {}), ...(filter === "all" ? {} : { filter }),
        }))
            .digest("hex");
        const existing = await repository.findRequest(owner(res), requestId);
        if (existing) {
            if (existing.fingerprint !== fingerprint && !(limited && standard?.free)) {
                res.status(limited ? 402 : 409).json({
                    error: legacyMini ? "You’ve already used your free mini mock. See Plan & billing for more timed mocks." : "This request ID was already used for a different mock.",
                });
                return;
            }
            await mutate(res, existing.id, (attempt, now) => ({
                status: 200,
                body: attemptView(attempt, now),
            }));
            return;
        }
        let available = await questions.listQuestions(true, limited);
        if (blueprint) {
            const bank = new Map(available.map(question => [question.id, question]));
            available = blueprint.questionIds.flatMap(id => bank.has(id) ? [bank.get(id)] : []);
        }
        else if (standard?.paper) {
            available = available.filter(question => chapterPlacement(question.chapter)?.paper === standard.paper);
        }
        else if (custom) {
            available = available.filter(question => chapters.includes(question.chapter) || chapters.includes(chapterPlacement(question.chapter)?.code ?? ""));
        }
        if (filter !== "all") {
            const state = await history(owner(res));
            available = available.filter(question => {
                if (filter === "saved")
                    return state.saved.has(question.id);
                const answer = state.answers.get(question.id);
                return filter === "new" ? !answer || answer.version !== question.version
                    : answer?.version === question.version && !answer.correct;
            });
        }
        if (count > available.length) {
            res.status(422).json({
                error: `Only ${available.length} published questions are available for the selected chapters.`,
            });
            return;
        }
        const now = Date.now();
        const attempt = {
            id: randomUUID(),
            requestId,
            fingerprint,
            version: 1,
            status: "active",
            createdAt: now,
            deadline: mode === "exam" ? now + count * 60_000 : null,
            mode,
            title: standard?.title ?? blueprint?.title ?? `Custom mock · ${chapters.length} chapter${chapters.length === 1 ? "" : "s"}`,
            ...(blueprint ? { mockId: blueprint.id, calculator: blueprint.calculator, ranked } : {}),
            submittedAt: null,
            questions: (blueprint ? available : shuffleQuestions(available)).slice(0, count),
            answers: {},
            flags: [],
        };
        if (!(await repository.insert(owner(res), attempt))) {
            const duplicate = await repository.findRequest(owner(res), requestId);
            if (!duplicate || (duplicate.fingerprint !== fingerprint && !(limited && standard?.free))) {
                res.status(409).json({
                    error: "This request ID was already used for a different mock.",
                });
                return;
            }
            await mutate(res, duplicate.id, (current, time) => ({
                status: 200,
                body: attemptView(current, time),
            }));
            return;
        }
        res.status(201).json(attemptView(attempt, Date.now()));
    };
    const get = async (req, res) => {
        await mutate(res, req.params.id, (attempt, now) => ({
            status: 200,
            body: attemptView(attempt, now),
        }));
    };
    const list = async (_req, res) => {
        const ids = await repository.ids(owner(res));
        const items = await Promise.all(ids.map((id) => repository.mutate(owner(res), id, (attempt, now) => {
            expire(attempt, now);
            const score = attempt.status === "submitted"
                ? attempt.questions.filter((q) => attempt.answers[q.id] === q.correct).length
                : null;
            return {
                id: attempt.id,
                status: attempt.status,
                createdAt: attempt.createdAt,
                deadline: attempt.deadline,
                submittedAt: attempt.submittedAt,
                count: attempt.questions.length,
                title: attempt.title,
                mode: attempt.mode ?? "exam",
                score,
            };
        })));
        res.json(items.sort((a, b) => b.createdAt - a.createdAt));
    };
    const mistakes = async (_req, res) => {
        const ids = await repository.ids(owner(res));
        const attempts = await Promise.all(ids.map((id) => repository.mutate(owner(res), id, (attempt, now) => {
            expire(attempt, now);
            return attempt;
        })));
        const candidates = (await practice.list(owner(res))).map((answer) => ({
            questionId: answer.questionId,
            chapter: answer.chapter,
            stem: answer.stem,
            attemptId: null,
            submittedAt: answer.answeredAt,
            isCorrect: answer.isCorrect,
        }));
        for (const attempt of attempts.filter((value) => value.status === "submitted")) {
            if (attempt.submittedAt === null)
                continue;
            for (const question of attempt.questions) {
                const answer = attempt.answers[question.id];
                if (answer === undefined)
                    continue;
                candidates.push({
                    questionId: question.id,
                    chapter: question.chapter,
                    stem: question.stem,
                    attemptId: attempt.id,
                    submittedAt: attempt.submittedAt,
                    isCorrect: answer === question.correct,
                });
            }
        }
        candidates.sort((a, b) => b.submittedAt - a.submittedAt ||
            Number(a.isCorrect) - Number(b.isCorrect));
        const seen = new Set();
        const items = candidates
            .filter((item) => {
            if (seen.has(item.questionId))
                return false;
            seen.add(item.questionId);
            return !item.isCorrect;
        })
            .map(({ isCorrect: _isCorrect, ...item }) => item);
        res.json(items);
    };
    const answer = async (req, res) => {
        const input = answerMutationSchema.safeParse(req.body);
        if (!input.success) {
            res
                .status(422)
                .json({ error: "Provide a valid answer and current version." });
            return;
        }
        await mutate(res, req.params.id, (attempt, now) => {
            if (attempt.status !== "active")
                return {
                    status: 409,
                    body: { error: "This mock has ended. Reload to review your result." },
                };
            if (attempt.version !== input.data.expectedVersion)
                return {
                    status: 409,
                    body: { error: "This mock changed elsewhere. Reload before saving." },
                };
            const id = String(req.params.questionId);
            const question = attempt.questions.find((item) => item.id === id);
            if (!question)
                return {
                    status: 404,
                    body: { error: "Question not found in this mock." },
                };
            if (input.data.option !== null && input.data.option >= question.options.length)
                return { status: 422, body: { error: "Choose an available answer." } };
            if (input.data.option === null)
                delete attempt.answers[id];
            else
                attempt.answers[id] = input.data.option;
            attempt.answeredAt ??= {};
            if (input.data.option === null)
                delete attempt.answeredAt[id];
            else
                attempt.answeredAt[id] = now;
            attempt.version++;
            return { status: 200, body: attemptView(attempt, now) };
        });
    };
    const flag = async (req, res) => {
        const input = flagMutationSchema.safeParse(req.body);
        if (!input.success) {
            res
                .status(422)
                .json({ error: "Provide a valid flag and current version." });
            return;
        }
        await mutate(res, req.params.id, (attempt, now) => {
            if (attempt.status !== "active")
                return {
                    status: 409,
                    body: { error: "This mock has ended. Reload to review your result." },
                };
            if (attempt.version !== input.data.expectedVersion)
                return {
                    status: 409,
                    body: { error: "This mock changed elsewhere. Reload before saving." },
                };
            const id = String(req.params.questionId);
            if (!attempt.questions.some((question) => question.id === id))
                return {
                    status: 404,
                    body: { error: "Question not found in this mock." },
                };
            attempt.flags = attempt.flags.filter((value) => value !== id);
            if (input.data.flagged)
                attempt.flags.push(id);
            attempt.version++;
            return { status: 200, body: attemptView(attempt, now) };
        });
    };
    const submit = async (req, res) => {
        const input = submitSchema.safeParse(req.body);
        if (!input.success) {
            res.status(422).json({ error: "Provide the current mock version." });
            return;
        }
        await mutate(res, req.params.id, (attempt, now) => {
            if (attempt.status === "submitted")
                return { status: 200, body: attemptView(attempt, now) };
            if (attempt.version !== input.data.expectedVersion)
                return {
                    status: 409,
                    body: {
                        error: "This mock changed elsewhere. Reload before submitting.",
                    },
                };
            attempt.status = "submitted";
            attempt.submittedAt = now;
            attempt.version++;
            return { status: 200, body: attemptView(attempt, now) };
        });
    };
    return { list, mistakes, start, get, answer, flag, submit, inventory };
}
