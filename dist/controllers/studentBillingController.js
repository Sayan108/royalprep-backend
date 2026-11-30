import { z } from "zod";
import { BillingError, plans, quoteInput, validSignature } from "../services/studentBilling.js";
const stripeEvent = z.object({
    type: z.enum(["checkout.session.completed", "checkout.session.async_payment_succeeded"]),
    data: z.object({ object: z.object({
            id: z.string().min(1), payment_status: z.literal("paid"), amount_total: z.number().int().positive(),
            currency: z.string().length(3), payment_intent: z.string().min(1),
        }) }),
});
const razorpayEvent = z.object({
    event: z.literal("payment.captured"),
    payload: z.object({ payment: z.object({ entity: z.object({
                id: z.string().min(1), order_id: z.string().min(1), amount: z.number().int().positive(),
                currency: z.string().length(3), status: z.literal("captured"),
            }) }) }),
});
function billingHandler(handler) {
    return async (req, res, next) => {
        try {
            await handler(req, res, next);
        }
        catch (error) {
            if (error instanceof BillingError) {
                res.status(error.status).json({ error: error.message });
                return;
            }
            if (typeof error === "object" && error && "code" in error && error.code === "23505") {
                res.status(409).json({ error: "A related checkout is already pending. Refresh your plan and try again." });
                return;
            }
            throw error;
        }
    };
}
export function createStudentBillingController(billing, options) {
    const catalog = (_req, res) => { res.json({ plans, enabled: billing.enabled, demo: Boolean(options.demo) }); };
    const checkout = billingHandler(async (req, res) => {
        const input = quoteInput.safeParse(req.body);
        if (!input.success) {
            res.status(422).json({ error: "Choose a plan and billing country." });
            return;
        }
        res.json(await billing.create(res.locals.student.email, input.data));
    });
    const quote = billingHandler(async (req, res) => {
        const input = quoteInput.safeParse(req.body);
        if (!input.success) {
            res.status(422).json({ error: "Choose a plan and billing country." });
            return;
        }
        const { creditedOrder: _creditedOrder, ...publicQuote } = await billing.quote(res.locals.student.email, input.data);
        res.json(publicQuote);
    });
    const history = async (_req, res) => { res.json(await billing.history(res.locals.student.email)); };
    const demo = billingHandler(async (req, res) => {
        const id = z.string().uuid().safeParse(req.params.id);
        if (!id.success) {
            res.status(404).json({ error: "Order unavailable." });
            return;
        }
        await billing.demo(res.locals.student.email, id.data);
        res.json({ ok: true });
    });
    const webhook = billingHandler(async (req, res) => {
        const gateway = req.params.gateway;
        const data = req.body;
        if ((gateway !== "stripe" && gateway !== "razorpay") || !Buffer.isBuffer(data)) {
            res.status(404).json({ error: "Webhook unavailable." });
            return;
        }
        const credentials = options[gateway];
        if (!credentials) {
            res.status(404).json({ error: "Webhook unavailable." });
            return;
        }
        let valid = false;
        if (gateway === "stripe") {
            const parts = (req.get("stripe-signature") ?? "").split(",").map(value => value.trim());
            const timestamp = parts.find(value => value.startsWith("t="))?.slice(2) ?? "";
            const withinTolerance = /^\d{1,12}$/.test(timestamp) && Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300;
            valid = withinTolerance && parts.filter(value => value.startsWith("v1="))
                .some(value => validSignature(credentials.webhook, Buffer.concat([Buffer.from(timestamp + "."), data]), value.slice(3)));
        }
        else {
            valid = validSignature(credentials.webhook, data, req.get("x-razorpay-signature") ?? "");
        }
        if (!valid) {
            res.status(401).json({ error: "Invalid webhook signature." });
            return;
        }
        let event;
        try {
            event = JSON.parse(data.toString("utf8"));
        }
        catch {
            res.status(400).json({ error: "Invalid webhook payload." });
            return;
        }
        if (gateway === "stripe") {
            const parsed = stripeEvent.safeParse(event);
            if (parsed.success) {
                const item = parsed.data.data.object;
                await billing.fulfil({ gateway, ref: item.id, amount: item.amount_total, currency: item.currency, payment: item.payment_intent });
            }
        }
        else {
            const parsed = razorpayEvent.safeParse(event);
            if (parsed.success) {
                const item = parsed.data.payload.payment.entity;
                await billing.fulfil({ gateway, ref: item.order_id, amount: item.amount, currency: item.currency, payment: item.id });
            }
        }
        res.json({ ok: true });
    });
    return { catalog, checkout, quote, history, demo, webhook };
}
