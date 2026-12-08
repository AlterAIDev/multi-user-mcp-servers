// Fills a Stripe TEST account with customers and paid payments for the two-user
// demo. Run it once per account; it refuses live keys.
//
//   read -rs STRIPE_TEST_KEY && export STRIPE_TEST_KEY
//   node scripts/seed-demo.mjs northwind
//   node scripts/seed-demo.mjs harbor
//
// Running it again within 24 hours changes nothing. Pass a second argument
// (any word) for a fresh set of payments, for example after a rehearsal.
const ACCOUNTS = {
  northwind: [
    ["Priya Shah", "priya@northwind.example", 2000, "Northwind Pro, monthly"],
    ["Marcus Lee", "marcus@northwind.example", 4500, "Northwind onboarding call"],
    ["Elena Garcia", "elena@northwind.example", 48000, "Northwind Team, annual"],
  ],
  harbor: [
    ["Tom Becker", "tom@harbor.example", 3000, "Harbor Starter, monthly"],
    ["Aisha Khan", "aisha@harbor.example", 12500, "Harbor Plus, quarterly"],
    ["Wei Chen", "wei@harbor.example", 90000, "Harbor Enterprise, annual"],
  ],
};

const [account, run = "1"] = process.argv.slice(2);
const key = process.env.STRIPE_TEST_KEY?.trim() ?? "";
const rows = Object.hasOwn(ACCOUNTS, account ?? "") ? ACCOUNTS[account] : undefined;
if (!rows) fail(`Usage: node scripts/seed-demo.mjs <${Object.keys(ACCOUNTS).join("|")}> [run]`);
if (!/^(sk|rk)_test_/.test(key)) fail("Set STRIPE_TEST_KEY to a test key (sk_test_... or rk_test_...). Live keys are refused.");

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function post(path, fields, step) {
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Idempotency-Key": `alter-demo-${account}-${run}-${step}` },
    body: new URLSearchParams(fields),
  });
  const body = await response.json();
  if (!response.ok) fail(`Stripe refused ${path}: ${body.error?.message ?? response.status}`);
  return body;
}

for (const [index, [name, email, amount, description]] of rows.entries()) {
  const customer = await post("customers", { name, email }, `customer-${index}`);
  const payment = await post(
    "payment_intents",
    {
      amount: String(amount),
      currency: "usd",
      customer: customer.id,
      description,
      confirm: "true",
      // A Stripe test card whose funds are available at once, so refunds work immediately.
      payment_method: "pm_card_bypassPending",
      "automatic_payment_methods[enabled]": "true",
      "automatic_payment_methods[allow_redirects]": "never",
    },
    `payment-${index}`,
  );
  console.log(`${name.padEnd(14)} $${(amount / 100).toFixed(2).padStart(7)}  ${payment.status}  ${payment.id}`);
}
