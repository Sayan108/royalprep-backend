import type { RequestHandler } from "express";
import type { Pool } from "pg";

export function studentEntitlements(pool: Pool, enabled: boolean): RequestHandler {
  return async (_req, res, next) => {
    if (enabled) {
      const result = await pool.query("SELECT 1 FROM student_profiles WHERE email=$1 AND plan_id<>'free' AND plan_expires_at>now()", [res.locals.student.email]);
      res.locals.limitedCourseAccess = !result.rows.length;
    }
    next();
  };
}

export const requirePaidAccess: RequestHandler = (_req, res, next) => {
  if (res.locals.limitedCourseAccess) {
    res.status(402).json({ error: "This material is included in a RoyalPrep study pass. See Plan & billing." });
    return;
  }
  next();
};
