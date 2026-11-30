import { randomUUID, createHmac, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";

const currencySchema = z.enum(["INR", "GBP", "USD"]);
type Currency = z.infer<typeof currencySchema>;
const gatewaySchema = z.enum(["stripe", "razorpay", "demo"]);
type Gateway = z.infer<typeof gatewaySchema>;
type Plan = { id: string; name: string; months: number; prices: Record<Currency, number>; comingSoon?: boolean; features: string[] };
export const plans: Plan[] = [
  { id: "free", name: "Free", months: 0, prices: { INR: 0, GBP: 0, USD: 0 }, features: ["Sample chapter notes", "Free practice and Grand Mock", "5 tutor questions a day", "One RoyalPrep Radio sample"] },
  { id: "sprint", name: "Sprint", months: 4, prices: { INR: 5999, GBP: 59, USD: 69 }, features: ["All chapters and practice questions", "Recall banks, Revision Packs and flashcards", "Timed mocks", "30 tutor questions a day"] },
  { id: "pro", name: "Pro", months: 6, prices: { INR: 7999, GBP: 79, USD: 99 }, features: ["Everything in Sprint", "6 months’ access", "50 tutor questions a day"] },
  { id: "all-access", name: "All-Access", months: 12, prices: { INR: 11999, GBP: 119, USD: 139 }, features: ["Everything in Pro", "12 months’ access", "Covers two exam sittings"] },
  { id: "masterclass", name: "Masterclass", months: 12, prices: { INR: 14999, GBP: 139, USD: 169 }, comingSoon: true, features: ["Everything in All-Access", "25 planned video lessons", "Priority support"] },
];
const planFor = (id: string) => plans.find(plan => plan.id === id);
export const quoteInput = z.object({
  planId: z.string().max(30),
  country: z.string().regex(/^[A-Z]{2}$/),
  coupon: z.string().trim().max(32).optional(),
  expectedAmount: z.number().int().positive().optional(),
}).strict();
type QuoteInput = z.infer<typeof quoteInput>;
type Credentials = { secret: string; webhook: string; publicKey?: string };
export type BillingOptions = { origin?: string; stripe?: Credentials; razorpay?: Credentials; demo?: boolean; coupons?: Record<string, number> };
type Order = { id: string; owner_email: string; plan_id: string; gateway: Gateway; currency: Currency; amount: number; gateway_ref: string | null; status: string; paid_at: Date | null };
export class BillingError extends Error { constructor(message: string, readonly status: number) { super(message); } }
export const validSignature = (key: string, body: Buffer | string, hex: string) => {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return false;
  return timingSafeEqual(createHmac("sha256", key).update(body).digest(), Buffer.from(hex, "hex"));
};

function endOfTerm(start: number, months: number) {
  const value = new Date(start);
  const day = value.getUTCDate();
  value.setUTCDate(1);
  value.setUTCMonth(value.getUTCMonth() + months);
  const last = new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth() + 1, 0)).getUTCDate();
  value.setUTCDate(Math.min(day, last));
  return value;
}

export function createStudentBilling(pool: Pool, options: BillingOptions = {}) {
  const enabled = { INR: Boolean(options.razorpay || options.demo), GBP: Boolean(options.stripe || options.demo), USD: Boolean(options.stripe || options.demo) };
  async function quote(email: string | null, input: QuoteInput) {
    const plan = planFor(input.planId);
    if (!plan || !plan.months || plan.comingSoon) throw new BillingError("Choose an available paid plan.", 422);
    const currency: Currency = input.country === "IN" ? "INR" : input.country === "US" ? "USD" : "GBP";
    const realGateway = currency === "INR" ? "razorpay" : "stripe";
    const gateway: Gateway | null = options[realGateway] ? realGateway : options.demo ? "demo" : null;
    if (!gateway) throw new BillingError("Checkout is unavailable for this billing country.", 503);
    const base = plan.prices[currency] * 100;
    const coupon = input.coupon?.toUpperCase() || null;
    const couponPct = coupon ? options.coupons?.[coupon] : 0;
    if (coupon && !couponPct) throw new BillingError("That coupon is unavailable.", 422);
    const discounted = Math.round(base * (1 - (couponPct ?? 0) / 100));
    let credit = 0;
    let creditedOrder: string | null = null;
    if (email) {
      const creditable = await pool.query<{ id: string; amount: number; paid_at: Date; plan_expires_at: Date }>(
        `SELECT o.id,o.amount,o.paid_at,p.plan_expires_at FROM student_payment_orders o
         JOIN student_profiles p ON p.email=o.owner_email AND p.plan_id=o.plan_id
         WHERE o.owner_email=$1 AND o.status='paid' AND p.plan_id<>$2 AND p.plan_expires_at>now()
         AND o.currency=$3 AND o.gateway=$4 ORDER BY o.paid_at DESC LIMIT 1`, [email, plan.id, currency, gateway],
      );
      const order = creditable.rows[0];
      if (order) {
        const used = await pool.query("SELECT id FROM student_payment_orders WHERE credited_order=$1", [order.id]);
        if (!used.rows.length) {
          const expires = new Date(order.plan_expires_at).getTime();
          const full = expires - new Date(order.paid_at).getTime();
          credit = full > 0 ? Math.min(discounted - 100, Math.floor(order.amount * (expires - Date.now()) / full)) : 0;
          if (credit > 0) creditedOrder = order.id;
        }
      }
    }
    return { planId: plan.id, planName: plan.name, country: input.country, currency, gateway, base, coupon, couponPct: couponPct ?? 0, credit: Math.max(0, credit), amount: Math.max(100, discounted - Math.max(0, credit)), creditedOrder };
  }

  async function create(email: string, input: QuoteInput) {
    const result = await quote(email, input);
    if (input.expectedAmount !== undefined && result.amount !== input.expectedAmount)
      throw new BillingError("The price changed. Review the updated quote before paying.", 409);
    const id = randomUUID();
    await pool.query(
      "INSERT INTO student_payment_orders (id,owner_email,plan_id,gateway,currency,amount,coupon,credited_order) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
      [id, email, result.planId, result.gateway, result.currency, result.amount, result.coupon, result.creditedOrder],
    );
    const order = { id, planName: result.planName, currency: result.currency, amount: result.amount };
    if (result.gateway === "demo") return { ...order, gateway: "demo" };
    const credentials = options[result.gateway]!;
    try {
      let checkoutUrl: string | undefined;
      let vendorId: string;
      if (result.gateway === "stripe") {
        const payload = new URLSearchParams({
          mode: "payment", "metadata[order_id]": id, customer_email: email,
          success_url: options.origin + "/app/billing?status=processing", cancel_url: options.origin + "/app/billing?status=cancelled",
          "line_items[0][quantity]": "1", "line_items[0][price_data][currency]": result.currency.toLowerCase(),
          "line_items[0][price_data][unit_amount]": String(result.amount), "line_items[0][price_data][product_data][name]": "RoyalPrep " + result.planName,
        });
        const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
          method: "POST", headers: { authorization: "Bearer " + credentials.secret, "content-type": "application/x-www-form-urlencoded", "idempotency-key": id },
          body: payload, signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new BillingError("Stripe could not create the checkout.", 502);
        const session = await response.json() as { id: string; url: string };
        vendorId = session.id;
        checkoutUrl = session.url;
      } else {
        const response = await fetch("https://api.razorpay.com/v1/orders", {
          method: "POST", signal: AbortSignal.timeout(15_000),
          headers: { authorization: "Basic " + Buffer.from(credentials.publicKey + ":" + credentials.secret).toString("base64"), "content-type": "application/json" },
          body: JSON.stringify({ amount: result.amount, currency: result.currency, receipt: id }),
        });
        if (!response.ok) throw new BillingError("Razorpay could not create the order.", 502);
        vendorId = (await response.json() as { id: string }).id;
      }
      if (!vendorId) throw new BillingError("The gateway did not return an order reference.", 502);
      await pool.query("UPDATE student_payment_orders SET gateway_ref=$2 WHERE id=$1", [id, vendorId]);
      return { ...order, gateway: result.gateway, checkoutUrl, gatewayOrderId: vendorId, publicKey: credentials.publicKey };
    } catch (error) {
      await pool.query("UPDATE student_payment_orders SET status='failed',credited_order=NULL WHERE id=$1 AND gateway_ref IS NULL", [id]);
      if (error instanceof BillingError) throw error;
      throw new BillingError("The payment provider is temporarily unavailable.", 502);
    }
  }

  async function fulfil(value: { gateway: Gateway; ref: string; amount: number; currency: string; payment: string; email?: string }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const order = (await client.query<Order>(
        value.gateway === "demo" ? "SELECT * FROM student_payment_orders WHERE id=$1 AND gateway=$2 AND owner_email=$3 FOR UPDATE"
          : "SELECT * FROM student_payment_orders WHERE gateway_ref=$1 AND gateway=$2 FOR UPDATE",
        value.gateway === "demo" ? [value.ref, value.gateway, value.email] : [value.ref, value.gateway],
      )).rows[0];
      if (!order) throw new BillingError("Order unavailable.", 404);
      if (order.amount !== value.amount || order.currency !== value.currency.toUpperCase())
        throw new BillingError("Payment does not match the order.", 422);
      if (order.status === "paid") { await client.query("COMMIT"); return; }
      if (order.status !== "pending") throw new BillingError("The order cannot be fulfilled.", 409);
      await client.query("INSERT INTO student_profiles (email) VALUES ($1) ON CONFLICT (email) DO NOTHING", [order.owner_email]);
      const profile = (await client.query<{ plan_id: string; plan_expires_at: Date | null }>("SELECT plan_id,plan_expires_at FROM student_profiles WHERE email=$1 FOR UPDATE", [order.owner_email])).rows[0];
      const now = Date.now();
      const oldExpiry = profile.plan_expires_at ? new Date(profile.plan_expires_at).getTime() : now;
      const start = profile.plan_id === order.plan_id ? Math.max(now, oldExpiry) : now;
      await client.query("UPDATE student_payment_orders SET status='paid',payment_ref=$2,paid_at=$3 WHERE id=$1", [order.id, value.payment, new Date(now)]);
      await client.query("UPDATE student_profiles SET plan_id=$2,plan_expires_at=$3 WHERE email=$1", [order.owner_email, order.plan_id, endOfTerm(start, planFor(order.plan_id)!.months)]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async function demo(email: string, id: string) {
    if (!options.demo) throw new BillingError("Test payments are unavailable.", 404);
    const order = (await pool.query<Order>("SELECT * FROM student_payment_orders WHERE id=$1 AND owner_email=$2 AND gateway='demo'", [id, email])).rows[0];
    if (!order) throw new BillingError("Order unavailable.", 404);
    await fulfil({ gateway: "demo", ref: id, amount: order.amount, currency: order.currency, payment: id, email });
  }
  async function history(email: string) {
    const { rows } = await pool.query<Order>("SELECT id,plan_id,gateway,currency,amount,status,paid_at FROM student_payment_orders WHERE owner_email=$1 ORDER BY created_at DESC LIMIT 50", [email]);
    return rows.map(order => ({ id: order.id, plan: planFor(order.plan_id)?.name ?? order.plan_id, status: order.status, currency: order.currency, amount: order.amount, gateway: order.gateway, paidAt: order.paid_at }));
  }
  return { enabled, quote, create, fulfil, demo, history };
}
