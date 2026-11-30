import { z } from "zod";
import type { Question } from "./question.js";

export const startAttemptSchema = z.union([
  z.object({
    requestId: z.string().uuid(),
    chapters: z
      .array(z.string().trim().min(1).max(120))
      .min(1)
      .max(100)
      .refine((values) => new Set(values).size === values.length),
    count: z.number().int().min(1).max(180),
    durationMinutes: z.number().int().min(1).max(240).optional(),
    mode: z.enum(["exam", "tutor"]).optional(),
    filter: z.enum(["all", "new", "incorrect", "saved"]).optional(),
  })
  .strict(),
  z.object({
    requestId: z.string().uuid(),
    preset: z.union([z.enum(["mini", "paper-1", "paper-2"]), z.string().uuid()]),
  }).strict(),
]);

export const answerMutationSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    option: z.number().int().min(0).max(4).nullable(),
  })
  .strict();

export const flagMutationSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    flagged: z.boolean(),
  })
  .strict();

export const submitSchema = z
  .object({ expectedVersion: z.number().int().positive() })
  .strict();

export type Attempt = {
  id: string;
  requestId: string;
  fingerprint: string;
  version: number;
  status: "active" | "submitted";
  createdAt: number;
  deadline: number | null;
  submittedAt: number | null;
  questions: Question[];
  answers: Record<string, number>;
  answeredAt?: Record<string, number>;
  flags: string[];
  mode?: "exam" | "tutor";
  title?: string;
  mockId?: string;
  calculator?: boolean;
  ranked?: boolean;
};

export function attemptView(attempt: Attempt, now: number) {
  const {
    questions,
    requestId: _requestId,
    fingerprint: _fingerprint,
    answeredAt: _answeredAt,
    ...state
  } = attempt;
  return {
    ...state,
    serverTime: now,
    questions: questions.map(
      ({ id, version, chapter, stem, options, correct, explanation }) => ({
        id,
        version,
        chapter,
        stem,
        options,
        ...(attempt.status === "submitted" || (attempt.mode === "tutor" && attempt.answers[id] !== undefined)
          ? { correct, explanation } : {}),
      }),
    ),
    ...(attempt.status === "submitted"
      ? {
          score: questions.filter(
            (question) => attempt.answers[question.id] === question.correct,
          ).length,
        }
      : {}),
  };
}
