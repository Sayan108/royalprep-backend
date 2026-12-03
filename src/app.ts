import express from "express";
import cors from "cors";
import helmet from "helmet";
import type { Pool } from "pg";
import { createApiRouter } from "./routes/api.js";
import type { VerificationEmailService } from "./services/verificationEmail.js";
import type { BillingOptions } from "./services/studentBilling.js";
import { logger, requestId } from "./services/logger.js";

export function createApp(config: {
  adminPassword: string;
  secret: string;
  postgres: Pool;
  adminEmail?: string;
  origin?: string;
  dummyOtpEnabled?: boolean;
  chapterNotesEnabled?: boolean;
  verificationEmail?: VerificationEmailService;
  studentVerificationEmail?: VerificationEmailService;
  billing?: BillingOptions;
  tutor?: { key: string; model: string };
  paidAccessEnabled?: boolean;
}) {
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    const id = requestId();
    res.locals.requestId = id;
    res.setHeader("x-request-id", id);
    logger.info("http.request", { requestId: id, method: req.method, path: req.path });
    res.on("finish", () => logger.info("http.response", {
      requestId: id, method: req.method, path: req.path,
      statusCode: res.statusCode, durationMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
    }));
    const started = process.hrtime.bigint();
    next();
  });
  app.use(helmet(), cors({ origin: "*" }));
  app.use("/api/admin/chapters", express.json({ limit: "2mb" }));
  app.use("/api/admin/content/orientation-guide", express.json({ limit: "2mb" }));
  app.use("/api/webhooks", express.raw({ type: "application/json", limit: "1mb" }));
  app.use(express.json({ limit: "150kb" }));
  app.use("/api", createApiRouter(config));
  app.use(
    (
      error: Error & { status?: number },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      logger.exception("http.unhandled_exception", error, {
        requestId: res.locals.requestId,
        method: _req.method,
        path: _req.path,
        status: error.status ?? 500,
      });
      res.status(error.status ?? 500).json({
        error: error.status
          ? error.message
          : "The request could not be completed.",
      });
    },
  );
  return app;
}
