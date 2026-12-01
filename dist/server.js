import "dotenv/config";
import pg from "pg";
import { createApp } from "./app.js";
import { logMigrations, migratePostgres } from "./migratePostgres.js";
import { attachNotificationWebSocket } from "./realtime/notificationWebSocket.js";
import { createResendVerificationEmail } from "./services/verificationEmail.js";
import { z } from "zod";
const { ADMIN_PASSWORD, SESSION_SECRET, DATABASE_URL } = process.env;
if (!ADMIN_PASSWORD ||
    ADMIN_PASSWORD.length < 12 ||
    !SESSION_SECRET ||
    SESSION_SECRET.length < 32) {
    throw Error("Set ADMIN_PASSWORD (12+ characters) and SESSION_SECRET (32+ characters) in .env.");
}
const dummyOtpEnabled = process.env.DUMMY_OTP_ENABLED === "true";
const chapterNotesEnabled = process.env.CHAPTER_NOTES_ENABLED !== "false";
if (dummyOtpEnabled && process.env.NODE_ENV !== "development") {
    throw Error("DUMMY_OTP_ENABLED is only allowed when NODE_ENV=development.");
}
if (!DATABASE_URL)
    throw Error("Set DATABASE_URL for PostgreSQL storage.");
const postgres = new pg.Pool({ connectionString: DATABASE_URL });
try {
    logMigrations(await migratePostgres(postgres));
}
catch (error) {
    await postgres.end();
    throw error;
}
await postgres.query("SELECT 1 FROM questions LIMIT 0");
await postgres.query("SELECT 1 FROM question_reports LIMIT 0");
await postgres.query("SELECT 1 FROM hero_state LIMIT 0");
await postgres.query("SELECT 1 FROM orientation_guide_state LIMIT 0");
await postgres.query("SELECT 1 FROM learning_resources LIMIT 0");
await postgres.query("SELECT 1 FROM student_sessions LIMIT 0");
await postgres.query("SELECT 1 FROM notifications LIMIT 0");
await postgres.query("SELECT 1 FROM student_study_plans LIMIT 0");
await postgres.query("SELECT 1 FROM custom_attempts LIMIT 0");
await postgres.query("SELECT 1 FROM student_flashcards LIMIT 0");
await postgres.query("SELECT deleted_at FROM student_accounts LIMIT 0");
await postgres.query("SELECT 1 FROM student_practice_answers LIMIT 0");
await postgres.query("SELECT 1 FROM student_question_bookmarks LIMIT 0");
await postgres.query("SELECT started_at, score, total FROM daily_quiz_attempts LIMIT 0");
await postgres.query("SELECT started_at, total FROM daily_mock_results LIMIT 0");
await postgres.query("SELECT chapter_codes FROM daily_challenges LIMIT 0");
await postgres.query("SELECT 1 FROM mock_blueprints LIMIT 0");
await postgres.query("SELECT 1 FROM student_profiles LIMIT 0");
await postgres.query("SELECT 1 FROM student_payment_orders LIMIT 0");
if (chapterNotesEnabled) {
    await postgres.query("SELECT 1 FROM chapter_documents LIMIT 0");
    await postgres.query("SELECT 1 FROM chapter_revisions LIMIT 0");
    await postgres.query("SELECT 1 FROM chapter_publications LIMIT 0");
    await postgres.query("SELECT 1 FROM student_chapter_progress LIMIT 0");
}
const env = process.env;
const studentVerificationEmail = !dummyOtpEnabled && env.RESEND_API_KEY && env.STUDENT_FROM_EMAIL
    ? createResendVerificationEmail(env.RESEND_API_KEY, env.STUDENT_FROM_EMAIL) : undefined;
const tutor = env.ANTHROPIC_API_KEY && env.TUTOR_MODEL ? { key: env.ANTHROPIC_API_KEY, model: env.TUTOR_MODEL } : undefined;
const billingOrigin = env.CHECKOUT_ORIGIN ? new URL(env.CHECKOUT_ORIGIN).origin : undefined;
if (billingOrigin && env.NODE_ENV === "production" && !billingOrigin.startsWith("https://")) {
    throw Error("Set an HTTPS CHECKOUT_ORIGIN for production.");
}
const coupons = env.PAYMENT_COUPONS ? z.record(z.string().regex(/^[A-Z0-9_-]{1,32}$/), z.number().int().min(1).max(90)).parse(JSON.parse(env.PAYMENT_COUPONS)) : undefined;
const app = createApp({
    adminPassword: ADMIN_PASSWORD,
    secret: SESSION_SECRET,
    adminEmail: process.env.ADMIN_EMAIL,
    origin: process.env.FRONTEND_ORIGIN,
    dummyOtpEnabled,
    chapterNotesEnabled,
    postgres,
    studentVerificationEmail,
    tutor,
    paidAccessEnabled: env.PAID_ACCESS_ENABLED === "true",
    billing: {
        origin: billingOrigin,
        demo: env.NODE_ENV === "development" && env.PAYMENTS_DEMO === "true",
        coupons,
        stripe: billingOrigin && env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET ? { secret: env.STRIPE_SECRET_KEY, webhook: env.STRIPE_WEBHOOK_SECRET } : undefined,
        razorpay: billingOrigin && env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET && env.RAZORPAY_WEBHOOK_SECRET
            ? { publicKey: env.RAZORPAY_KEY_ID, secret: env.RAZORPAY_KEY_SECRET, webhook: env.RAZORPAY_WEBHOOK_SECRET } : undefined,
    },
});
const port = Number(process.env.PORT ?? 4000);
const listening = () => console.log("RoyalPrep API listening on port " + port);
const server = process.env.HOST
    ? app.listen(port, process.env.HOST, listening)
    : app.listen(port, listening);
const closeNotifications = attachNotificationWebSocket(server, postgres);
async function stop() {
    server.close(async () => {
        await postgres.end();
        process.exit(0);
    });
}
process.once("SIGTERM", closeNotifications);
process.once("SIGINT", closeNotifications);
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
