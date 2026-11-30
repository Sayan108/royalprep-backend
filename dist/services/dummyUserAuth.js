import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { normalizeEmail } from "./email.js";
const challengeLifetime = 5 * 60_000;
const sessionLifetime = 8 * 60 * 60_000;
const demoOtp = "123456";
export function createDummyUserAuth(demoEnabled, postgres, emailService, productionSecret) {
    const enabled = demoEnabled || Boolean(productionSecret);
    const codeHash = (email, code) => createHmac("sha256", productionSecret)
        .update(`otp:${email}:${code}`).digest("hex");
    const challenges = new Map();
    const requestOtp = async (req, res) => {
        res.set("Cache-Control", "no-store");
        if (!enabled) {
            res.status(503).json({ error: "Student sign-in is unavailable." });
            return;
        }
        const email = normalizeEmail(req.body?.email);
        if (!email) {
            res.status(422).json({ error: "Enter a valid email address." });
            return;
        }
        const now = Date.now();
        if (productionSecret) {
            const code = emailService.generateCode();
            const hash = codeHash(email, code);
            await postgres.query(`INSERT INTO student_verification_challenges (email,code_hash,expires_at) VALUES ($1,$2,$3)
         ON CONFLICT (email) DO UPDATE SET code_hash=EXCLUDED.code_hash, expires_at=EXCLUDED.expires_at, attempts=0`, [email, hash, new Date(now + challengeLifetime)]);
            try {
                await emailService.sendCode(email, code);
            }
            catch (error) {
                await postgres.query("DELETE FROM student_verification_challenges WHERE email=$1 AND code_hash=$2", [email, hash]);
                throw error;
            }
            res.json({ message: "Check your email for your sign-in code.", expiresInSeconds: challengeLifetime / 1000 });
            return;
        }
        for (const [address, challenge] of challenges) {
            if (challenge.expiresAt <= now)
                challenges.delete(address);
        }
        const challenge = {
            expiresAt: now + challengeLifetime,
            code: emailService.generateCode(),
            attempts: 0,
        };
        challenges.set(email, challenge);
        try {
            await emailService.sendCode(email, challenge.code);
        }
        catch (error) {
            if (challenges.get(email) === challenge)
                challenges.delete(email);
            throw error;
        }
        res.json({
            message: "Your verification code is available in the server console.",
            expiresInSeconds: challengeLifetime / 1000,
        });
    };
    const verifyOtp = async (req, res) => {
        res.set("Cache-Control", "no-store");
        if (!enabled) {
            res.status(503).json({ error: "Student sign-in is unavailable." });
            return;
        }
        const email = normalizeEmail(req.body?.email);
        const code = req.body?.code;
        if (!email || typeof code !== "string" || !/^\d{6}$/.test(code)) {
            res
                .status(422)
                .json({ error: "Enter a valid email address and six-digit code." });
            return;
        }
        if (productionSecret) {
            const checked = await postgres.query("DELETE FROM student_verification_challenges WHERE email=$1 AND code_hash=$2 AND expires_at>now() AND attempts<5 RETURNING email", [email, codeHash(email, code)]);
            if (!checked.rows.length) {
                await postgres.query("UPDATE student_verification_challenges SET attempts=attempts+1 WHERE email=$1 AND attempts<5 AND expires_at>now()", [email]);
                res.status(401).json({ error: "The code is invalid or expired. Request a new code if needed." });
                return;
            }
        }
        else {
            const challenge = challenges.get(email);
            if (!challenge || challenge.expiresAt <= Date.now()) {
                challenges.delete(email);
                res.status(401).json({ error: "The code is missing or expired. Request a new code." });
                return;
            }
            if (challenge.code !== code && code !== demoOtp) {
                challenge.attempts++;
                if (challenge.attempts >= 5)
                    challenges.delete(email);
                res.status(401).json({ error: "Invalid verification code. Request a new code if needed." });
                return;
            }
            challenges.delete(email);
        }
        const expiresAt = Date.now() + (productionSecret ? 30 * 86_400_000 : sessionLifetime);
        const token = randomBytes(32).toString("base64url");
        const device = typeof req.body?.deviceId === "string" &&
            /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(req.body.deviceId) ? req.body.deviceId : undefined;
        const client = await postgres.connect();
        try {
            await client.query("BEGIN");
            const created = await client.query("INSERT INTO student_accounts (email) VALUES ($1) ON CONFLICT (email) DO NOTHING RETURNING email", [email]);
            const account = await client.query("SELECT deleted_at FROM student_accounts WHERE email=$1 FOR UPDATE", [email]);
            if (!account.rows[0] || account.rows[0].deleted_at !== null) {
                await client.query("ROLLBACK");
                res.status(403).json({ error: "This account is unavailable." });
                return;
            }
            const referral = req.body?.referral;
            if (created.rows.length && typeof referral === "string" && /^[a-f0-9]{16}$/.test(referral)) {
                const referrer = await client.query("SELECT email FROM student_profiles WHERE referral_code=$1 AND email<>$2", [referral, email]);
                if (referrer.rows[0])
                    await client.query("INSERT INTO student_profiles (email,referred_by) VALUES ($1,$2)", [email, referrer.rows[0].email]);
            }
            if (device || productionSecret) {
                const deviceId = device ?? randomUUID();
                const userAgent = req.get("user-agent") ?? "";
                const label = /Android/i.test(userAgent) ? "Android" : /iPhone|iPad/i.test(userAgent) ? "iPhone or iPad" : /Windows/i.test(userAgent) ? "Windows browser" : /Macintosh/i.test(userAgent) ? "Mac browser" : "Browser";
                await client.query("UPDATE student_sessions SET revoked_at=now() WHERE email=$1 AND device_id=$2 AND revoked_at IS NULL", [email, deviceId]);
                const older = await client.query("SELECT token FROM student_sessions WHERE email=$1 AND revoked_at IS NULL AND expires_at>now() ORDER BY last_seen DESC OFFSET 1", [email]);
                for (const session of older.rows)
                    await client.query("UPDATE student_sessions SET revoked_at=now() WHERE email=$1 AND token=$2", [email, session.token]);
                await client.query("INSERT INTO student_sessions (token,email,expires_at,device_id,device_label) VALUES ($1,$2,$3,$4,$5)", [token, email, new Date(expiresAt), deviceId, label]);
            }
            else {
                await client.query("INSERT INTO student_sessions (token,email,expires_at) VALUES ($1,$2,$3)", [token, email, new Date(expiresAt)]);
            }
            await client.query("COMMIT");
        }
        catch (error) {
            await client.query("ROLLBACK");
            throw error;
        }
        finally {
            client.release();
        }
        res.json({ token, user: { email }, expiresAt });
    };
    const requireStudent = async (req, res, next) => {
        if (!enabled) {
            res.status(401).json({ error: "Student sign-in is unavailable." });
            return;
        }
        const token = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
        const result = token
            ? await postgres.query(`SELECT email, EXTRACT(EPOCH FROM expires_at) * 1000 AS "expiresAt"
       FROM student_sessions WHERE token=$1 AND revoked_at IS NULL AND expires_at > now()`, [token])
            : { rows: [] };
        const session = result.rows[0];
        if (!token || !session) {
            res.status(401).json({ error: "Sign in to your student account." });
            return;
        }
        const account = await postgres.query("SELECT deleted_at FROM student_accounts WHERE email = $1", [session.email]);
        if (!account.rows[0] || account.rows[0].deleted_at !== null) {
            await postgres.query("UPDATE student_sessions SET revoked_at=now() WHERE token=$1", [token]);
            res.status(401).json({ error: "Sign in to your student account." });
            return;
        }
        res.locals.student = session;
        res.locals.studentToken = token;
        next();
    };
    const getSession = (_req, res) => {
        const { email, expiresAt } = res.locals.student;
        res.json({ user: { email }, expiresAt });
    };
    const logout = async (_req, res) => {
        await postgres.query("UPDATE student_sessions SET revoked_at=now() WHERE token=$1", [res.locals.studentToken]);
        res.json({ message: "Signed out." });
    };
    const deleteAccount = async (req, res) => {
        if (req.body?.confirmation !== "DELETE") {
            res
                .status(422)
                .json({ error: "Type DELETE to confirm account deactivation." });
            return;
        }
        const { email } = res.locals.student;
        const result = await postgres.query("UPDATE student_accounts SET deleted_at = now() WHERE email = $1 AND deleted_at IS NULL RETURNING email", [email]);
        if (!result.rows.length) {
            res.status(401).json({ error: "Sign in to your student account." });
            return;
        }
        challenges.delete(email);
        await postgres.query("UPDATE student_sessions SET revoked_at=now() WHERE email=$1 AND revoked_at IS NULL", [email]);
        res.json({
            message: "Your account has been deactivated. Your records are retained.",
        });
    };
    return {
        requestOtp,
        verifyOtp,
        requireStudent,
        getSession,
        logout,
        deleteAccount,
    };
}
