import type { RequestHandler } from "express";
import { z } from "zod";
import {
  chapterContentSchema,
  chapterDraftSchema,
  chapterProgressSchema,
  chapterPublishSchema,
  chapterRestoreSchema,
} from "../models/chapter.js";
import {
  ChapterConflict,
  ChapterNotFound,
  createChapterRepository,
} from "../repositories/chapterRepository.js";

export function createChapterController(
  repository: ReturnType<typeof createChapterRepository>,
) {
  const idSchema = z.string().uuid();
  function guarded(handler: RequestHandler): RequestHandler {
    return async (req, res, next) => {
      try {
        await handler(req, res, next);
      } catch (error) {
        if (error instanceof ChapterConflict) {
          res.status(409).json({ error: error.message });
          return;
        }
        if (error instanceof ChapterNotFound) {
          res.status(404).json({ error: error.message });
          return;
        }
        next(error);
      }
    };
  }
  const listAdmin: RequestHandler = async (_req, res) => {
    res.json(await repository.listAdmin());
  };
  const listStudent: RequestHandler = async (_req, res) => {
    const student = res.locals.student as { email: string };
    const chapters = await repository.listPublished(student.email);
    res.json(chapters.map(chapter => ({
      ...chapter,
      canRead: !res.locals.limitedCourseAccess || chapter.freeSample === true,
    })));
  };
  const getAdmin: RequestHandler = async (req, res) => {
    const id = idSchema.safeParse(req.params.id);
    if (!id.success) {
      res.status(404).json({ error: "Chapter not found." });
      return;
    }
    const chapter = await repository.adminChapter(id.data);
    if (!chapter) {
      res.status(404).json({ error: "Chapter not found." });
      return;
    }
    res.json(chapter);
  };
  const create: RequestHandler = async (req, res) => {
    const input = chapterContentSchema.safeParse(req.body);
    if (!input.success) {
      res.status(422).json({
        error: "Provide a title and valid, uniquely identified sections.",
      });
      return;
    }
    res.status(201).json({ id: await repository.create(input.data) });
  };
  const saveDraft = guarded(async (req, res) => {
    const id = idSchema.safeParse(req.params.id);
    if (!id.success) {
      res.status(404).json({ error: "Chapter not found." });
      return;
    }
    const input = chapterDraftSchema.safeParse(req.body);
    if (!input.success) {
      res.status(422).json({
        error:
          "Provide a current revision and valid, uniquely identified sections.",
      });
      return;
    }
    res.json({
      revision: await repository.saveDraft(
        id.data,
        input.data.expectedRevision,
        input.data.content,
      ),
    });
  });
  const publish = guarded(async (req, res) => {
    const id = idSchema.safeParse(req.params.id);
    if (!id.success) {
      res.status(404).json({ error: "Chapter not found." });
      return;
    }
    const input = chapterPublishSchema.safeParse(req.body);
    if (!input.success) {
      res.status(422).json({ error: "Provide the current chapter revision." });
      return;
    }
    res.json({
      revision: await repository.publish(id.data, input.data.expectedRevision),
    });
  });
  const restore = guarded(async (req, res) => {
    const id = idSchema.safeParse(req.params.id);
    if (!id.success) {
      res.status(404).json({ error: "Chapter not found." });
      return;
    }
    const input = chapterRestoreSchema.safeParse(req.body);
    if (!input.success) {
      res
        .status(422)
        .json({ error: "Provide the current and source revisions." });
      return;
    }
    res.json({
      revision: await repository.restore(
        id.data,
        input.data.expectedRevision,
        input.data.sourceRevision,
      ),
    });
  });
  const readStudent: RequestHandler = async (req, res) => {
    const id = idSchema.safeParse(req.params.id);
    if (!id.success) {
      res.status(404).json({ error: "Chapter not found." });
      return;
    }
    const content = await repository.readPublished(id.data);
    if (!content) {
      res.status(404).json({ error: "Published chapter not found." });
      return;
    }
      if (res.locals.limitedCourseAccess && !content.content.catalog?.freeSample) {
        res.status(402).json({ error: "This chapter is included in a study pass. See Plan & billing." });
        return;
      }
    const student = res.locals.student as { email: string };
    const progress = await repository.readProgress(student.email, id.data);
    res.json({ id: id.data, ...content, progress: progress ?? null });
  };
  const saveProgress = guarded(async (req, res) => {
    const id = idSchema.safeParse(req.params.id);
    if (!id.success) {
      res.status(404).json({ error: "Chapter not found." });
      return;
    }
    const input = chapterProgressSchema.safeParse(req.body);
    if (!input.success) {
      res.status(422).json({
        error:
          "Provide a valid section, chapter revision and progress version.",
      });
      return;
    }
    if (res.locals.limitedCourseAccess) {
      const chapter = await repository.readPublished(id.data);
      if (chapter && !chapter.content.catalog?.freeSample) {
        res.status(402).json({ error: "This chapter is included in a study pass. See Plan & billing." });
        return;
      }
    }
    const student = res.locals.student as { email: string };
    res.json(
      await repository.writeProgress(
        student.email,
        id.data,
        input.data.expectedVersion,
        input.data.revision,
        input.data.sectionId,
      ),
    );
  });
  return {
    listAdmin,
    listStudent,
    getAdmin,
    create,
    saveDraft,
    publish,
    restore,
    readStudent,
    saveProgress,
  };
}
