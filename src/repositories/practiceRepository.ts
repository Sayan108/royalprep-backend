import type { Pool } from "pg";
import { recordStudyQuestion } from "../services/studyActivity.js";

export class PracticeNotFound extends Error {}
export class PracticeConflict extends Error {}
export class PracticeInvalidOption extends Error {}

type PracticeAnswerRow = {
  questionId: string;
  questionVersion: number;
  chapter: string;
  stem: string;
  selected: number;
  correct: number;
  explanation: string;
  answeredAt: string | number;
};

export function createPracticeRepository(pool: Pool) {
  return {
    async bookmarks(owner: string, limited = false) {
      const result = await pool.query<{
        id: string;
        version: number;
        chapter: string;
        stem: string;
        options: string[];
      }>(
        `SELECT q.id, q.version, q.chapter, q.stem, q.options
         FROM student_question_bookmarks b JOIN questions q ON q.id=b.question_id
         WHERE b.owner_email=$1 AND q.published=true${limited ? " AND q.sequence % 5 = 1" : ""}
         ORDER BY b.saved_at DESC, q.id`,
        [owner],
      );
      return result.rows;
    },
    async setBookmark(owner: string, id: string, saved: boolean) {
      if (!saved) {
        await pool.query(
          "DELETE FROM student_question_bookmarks WHERE owner_email=$1 AND question_id=$2",
          [owner, id],
        );
        return;
      }
      const question = await pool.query(
        "SELECT id FROM questions WHERE id=$1 AND published=true",
        [id],
      );
      if (!question.rows.length) throw new PracticeNotFound();
      await pool.query(
        `INSERT INTO student_question_bookmarks (owner_email, question_id) VALUES ($1,$2)
         ON CONFLICT (owner_email, question_id) DO NOTHING`,
        [owner, id],
      );
    },
    async list(owner: string) {
      const result = await pool.query<PracticeAnswerRow>(
        `SELECT question_id AS "questionId", question_version AS "questionVersion", chapter, stem,
          selected_option AS selected, correct_option AS correct, explanation, answered_at AS "answeredAt"
         FROM student_practice_answers WHERE owner_email=$1`,
        [owner],
      );
      return result.rows.map((row) => ({
        ...row,
        answeredAt: Number(row.answeredAt),
        isCorrect: row.selected === row.correct,
      }));
    },
    async answer(owner: string, id: string, version: number, option: number) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await client.query<{
          version: number;
          published: boolean;
          chapter: string;
          stem: string;
          options: string[];
          correct: number;
          explanation: string;
        }>(
          "SELECT version, published, chapter, stem, options, correct, explanation FROM questions WHERE id=$1 FOR UPDATE",
          [id],
        );
        const question = result.rows[0];
        if (!question?.published) throw new PracticeNotFound();
        if (question.version !== version) throw new PracticeConflict();
        if (option >= question.options.length) throw new PracticeInvalidOption();
        const answeredAt = Date.now();
        await client.query(
          `INSERT INTO student_practice_answers
           (owner_email, question_id, question_version, chapter, stem, selected_option, correct_option, explanation, answered_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (owner_email, question_id) DO UPDATE SET
             question_version=EXCLUDED.question_version, chapter=EXCLUDED.chapter, stem=EXCLUDED.stem,
             selected_option=EXCLUDED.selected_option, correct_option=EXCLUDED.correct_option,
             explanation=EXCLUDED.explanation, answered_at=EXCLUDED.answered_at`,
          [
            owner,
            id,
            version,
            question.chapter,
            question.stem,
            option,
            question.correct,
            question.explanation,
            answeredAt,
          ],
        );
        await recordStudyQuestion(client, owner, "practice", id, answeredAt);
        await client.query("COMMIT");
        return {
          correct: question.correct,
          explanation: question.explanation,
          isCorrect: question.correct === option,
        };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
