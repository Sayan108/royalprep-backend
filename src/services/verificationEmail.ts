import { randomInt } from "node:crypto";
import { logger } from "./logger.js";

export type VerificationEmailService = {
  generateCode: () => string;
  sendCode: (email: string, code: string) => Promise<void>;
};

export const consoleVerificationEmail: VerificationEmailService = {
  generateCode: () => randomInt(0, 1_000_000).toString().padStart(6, "0"),
  sendCode: async (email, code) => {
    // Never write verification codes or email addresses to logs.
    logger.info("verification.email_console_delivery", { recipient: "[REDACTED]" });
  },
};

export function createResendVerificationEmail(apiKey: string, from: string): VerificationEmailService {
  return {
    generateCode: consoleVerificationEmail.generateCode,
    async sendCode(email, code) {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ from, to: [email], subject: "Your RoyalPrep sign-in code", text: `Your RoyalPrep sign-in code is ${code}. It expires in 5 minutes.` }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw Object.assign(new Error("The sign-in email could not be sent. Try again shortly."), { status: 503 });
    },
  };
}
