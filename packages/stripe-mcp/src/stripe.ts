// Pure helpers for Stripe's REST API v1: form encoding, currency formatting and errors.
export const STRIPE_API = "https://api.stripe.com/v1";
export const STRIPE_ID = /^[a-z]{2,8}_[A-Za-z0-9]{4,100}$/;
export const MAX_OUTPUT_CHARS = 30_000;

const ZERO_DECIMAL_CURRENCIES = new Set(["bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf"]);

export interface StripeCustomer {
  id: string;
  name?: string | null;
  email?: string | null;
  description?: string | null;
  currency?: string | null;
  created?: number;
}

export interface StripeInvoice {
  id: string;
  number?: string | null;
  customer?: string | null;
  customer_email?: string | null;
  status?: string | null;
  amount_due?: number;
  amount_paid?: number;
  currency?: string | null;
  hosted_invoice_url?: string | null;
  created?: number;
}

export interface StripeSubscription {
  id: string;
  customer?: string | null;
  status?: string | null;
  currency?: string | null;
  cancel_at_period_end?: boolean;
  items?: { data?: { price?: { id?: string; unit_amount?: number | null; recurring?: { interval?: string } | null } }[] };
}

export interface StripePaymentIntent {
  id: string;
  amount?: number;
  currency?: string | null;
  status?: string | null;
  customer?: string | null;
  description?: string | null;
  created?: number;
  /** The charge id, or the charge itself when the request expands `latest_charge`. */
  latest_charge?: string | StripeCharge | null;
}

export interface StripeCharge {
  id: string;
  currency?: string | null;
  paid?: boolean;
  amount_captured?: number;
  amount_refunded?: number;
}

export interface StripeRefund {
  id: string;
  amount?: number;
  currency?: string | null;
  status?: string | null;
  payment_intent?: string | null;
  charge?: string | null;
  reason?: string | null;
}

export function encodeFormBody(fields: Record<string, string | number | boolean | undefined>): Uint8Array {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) params.append(key, String(value));
  }
  return new TextEncoder().encode(params.toString());
}

/** What is left to refund on a charge, in the smallest currency unit. */
export function refundable(charge: StripeCharge): number {
  return charge.paid ? Math.max(0, (charge.amount_captured ?? 0) - (charge.amount_refunded ?? 0)) : 0;
}

export function formatMoney(amount?: number | null, currency?: string | null): string {
  if (amount === undefined || amount === null) return "unknown amount";
  const code = (currency ?? "usd").toLowerCase();
  const display = ZERO_DECIMAL_CURRENCIES.has(code) ? String(amount) : (amount / 100).toFixed(2);
  return `${display} ${code.toUpperCase()}`;
}

export function formatUnix(ts?: number): string {
  return ts ? new Date(ts * 1000).toISOString() : "";
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… (cut at ${max} characters)`;
}

export function formatCustomer(c: StripeCustomer): string {
  const header = `${c.name || c.email || "(unnamed)"} (id: ${c.id})`;
  const meta = [c.email ? `email: ${c.email}` : undefined, c.currency ? `currency: ${c.currency.toUpperCase()}` : undefined, c.description ? `note: ${truncate(c.description, 200)}` : undefined].filter(Boolean);
  return meta.length ? `${header}\n  ${meta.join(" · ")}` : header;
}

export function formatInvoice(inv: StripeInvoice): string {
  const lines = [
    `[Invoice ${inv.number ?? inv.id} · ${inv.status ?? "unknown"}] due ${formatMoney(inv.amount_due, inv.currency)} (paid ${formatMoney(inv.amount_paid, inv.currency)}) — id: ${inv.id}`,
  ];
  const meta = [inv.customer ? `customer: ${inv.customer}` : undefined, inv.customer_email, formatUnix(inv.created)].filter(Boolean);
  if (meta.length) lines.push(`  ${meta.join(" · ")}`);
  if (inv.hosted_invoice_url) lines.push(`  ${inv.hosted_invoice_url}`);
  return lines.join("\n");
}

export function formatSubscription(sub: StripeSubscription): string {
  const prices = (sub.items?.data ?? [])
    .map((item) => {
      const p = item.price;
      if (!p) return undefined;
      const amt = p.unit_amount !== undefined && p.unit_amount !== null ? formatMoney(p.unit_amount, sub.currency) : p.id;
      return `${amt}${p.recurring?.interval ? `/${p.recurring.interval}` : ""}`;
    })
    .filter(Boolean);
  const meta = [
    sub.customer ? `customer: ${sub.customer}` : undefined,
    prices.length ? `plan: ${prices.join(", ")}` : undefined,
    sub.cancel_at_period_end ? "cancels at period end" : undefined,
  ].filter(Boolean);
  return `[Subscription ${sub.id} · ${sub.status ?? "unknown"}]${meta.length ? `\n  ${meta.join(" · ")}` : ""}`;
}

/** How much of a payment was refunded, read from its expanded latest charge (0 when unknown). */
export function refundedAmount(pi: StripePaymentIntent): number {
  const charge = pi.latest_charge;
  return charge && typeof charge === "object" ? (charge.amount_refunded ?? 0) : 0;
}

export function formatPaymentIntent(pi: StripePaymentIntent): string {
  // A refunded payment keeps the status "succeeded": the refund is on its charge.
  const refunded = refundedAmount(pi);
  const refundNote =
    refunded <= 0
      ? ""
      : refunded >= (pi.amount ?? 0)
        ? " · fully refunded"
        : ` · ${formatMoney(refunded, pi.currency)} refunded`;
  const meta = [
    pi.customer ? `customer: ${pi.customer}` : undefined,
    pi.description ? truncate(pi.description, 200) : undefined,
    formatUnix(pi.created),
  ].filter(Boolean);
  return `[PaymentIntent ${pi.id} · ${pi.status ?? "unknown"}${refundNote}] ${formatMoney(pi.amount, pi.currency)}${meta.length ? `\n  ${meta.join(" · ")}` : ""}`;
}

export function errorDetail(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string; code?: string } };
    return [parsed.error?.code, parsed.error?.message].filter(Boolean).join(": ");
  } catch {
    return "";
  }
}
