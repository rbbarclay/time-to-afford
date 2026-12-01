// Pure calculation helpers for Time to Afford. No DOM access, no storage, no network.

export const HOURS_PER_YEAR = 2080; // 40 hours x 52 weeks
export const GAS_FILL_GALLONS = 15;

/** Parse user text like "$32", "65,000", " 18.5 " into a positive number, else null. */
export function parseAmount(text) {
  if (text == null) return null;
  const cleaned = String(text).replace(/[$,\s]/g, "");
  if (!/^\d*\.?\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Convert an amount to an hourly wage. unit: "hour" | "year". */
export function toHourly(amount, unit) {
  if (amount == null) return null;
  return unit === "year" ? amount / HOURS_PER_YEAR : amount;
}

/** Hours of work needed to pay `cost` at `wage` per hour, or null if either is unavailable. */
export function hoursFor(cost, wage) {
  if (cost == null || wage == null || wage <= 0) return null;
  return cost / wage;
}

const ok = (f) => (f && f.status === "ok" ? f.value : null);

/**
 * Compute everything the page shows for one metro.
 * yourHourly: the user's hourly wage, or null to fall back to the metro median.
 */
export function computeResults(metro, { yourHourly = null, rentMeasure = "all_units" } = {}) {
  const median = ok(metro.wage_median);
  const wage = yourHourly ?? median;
  const wageSource = yourHourly != null ? "yours" : median != null ? "median" : "none";

  const rentField = metro.rent[rentMeasure] ?? { value: null, status: "missing" };
  const rentCost = ok(rentField);
  const gasPrice = ok(metro.gas);
  const fillCost = gasPrice == null ? null : gasPrice * GAS_FILL_GALLONS;

  return {
    wage: { value: wage, source: wageSource, median },
    rent: { status: rentField.status, cost: rentCost, moe: rentField.moe ?? null, hours: hoursFor(rentCost, wage) },
    gasGallon: { status: metro.gas.status, cost: gasPrice, hours: hoursFor(gasPrice, wage) },
    gasFill: { status: metro.gas.status, cost: fillCost, gallons: GAS_FILL_GALLONS, hours: hoursFor(fillCost, wage) },
  };
}

/** "9 min" under an hour, otherwise "65.4 hours". */
export function formatDuration(hours) {
  if (hours == null) return "—";
  if (hours < 1) {
    const mins = Math.max(1, Math.round(hours * 60));
    return `${mins} min`;
  }
  return `${hours.toFixed(1)} hours`;
}

export function formatMoney(value, { cents = false } = {}) {
  if (value == null) return "—";
  return value.toLocaleString("en-US", {
    style: "currency", currency: "USD",
    minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0,
  });
}

/** Gas prices are published to 0.1 cent; keep three decimals. */
export function formatGasPrice(value) {
  return value == null ? "—" : `$${value.toFixed(3)}`;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August",
  "September", "October", "November", "December"];

/** "2026-12-01" -> "December 1, 2026". Parsed by hand so the time zone can't shift the day. */
export function formatIsoDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? "");
  if (!m || +m[2] < 1 || +m[2] > 12) return null;
  return `${MONTHS[+m[2] - 1]} ${+m[3]}, ${m[1]}`;
}

/** Gas attribution: EIA asks to be credited with its publication date. */
export function gasSourceText(gas) {
  const released = formatIsoDate(gas.released);
  return `EIA, ${gas.reference_period}` + (released ? `, released ${released}` : "");
}

// ---------- Mortgage scenario (tier "scenario") ----------
// Plan: docs/plans/groceries-and-mortgage.md, section 5B. Monthly principal and
// interest only: property taxes and homeowner's insurance are excluded in v1.
// Inputs the user edits (down payment, term) stay in this page's memory only.

export const MORTGAGE_DEFAULTS = Object.freeze({
  downPayment: 0.20, // share of home value; an average assumption, editable
  termYears: 30,
});

/**
 * Standard amortization: monthly payment on `principal` at `annualRate`
 * (e.g. 0.0718 for 7.18%) over `termYears`. Returns null for invalid inputs.
 */
export function monthlyPayment(principal, annualRate, termYears) {
  if (![principal, annualRate, termYears].every(Number.isFinite)) return null;
  if (principal < 0 || annualRate < 0 || annualRate >= 1 || termYears <= 0) return null;
  const n = Math.round(termYears * 12);
  if (n < 1) return null;
  const i = annualRate / 12;
  if (i === 0) return principal / n;
  return (principal * i) / (1 - Math.pow(1 + i, -n));
}

/**
 * Scenario payment for a metro's median home value.
 * homeValue: observed ACS median value (a {value, status, ...} field or a number).
 * rate: {value: annual rate as a fraction, as_of} from the rate source, or null if unavailable.
 * Returns null when any input is unavailable, so nothing is shown rather than guessed.
 */
export function mortgageScenario(homeValue, rate, {
  downPayment = MORTGAGE_DEFAULTS.downPayment,
  termYears = MORTGAGE_DEFAULTS.termYears,
} = {}) {
  const value = typeof homeValue === "number" ? homeValue : ok(homeValue);
  const annualRate = rate && Number.isFinite(rate.value) ? rate.value : null;
  if (value == null || annualRate == null) return null;
  if (!Number.isFinite(downPayment) || downPayment < 0 || downPayment >= 1) return null;
  const loan = value * (1 - downPayment);
  const payment = monthlyPayment(loan, annualRate, termYears);
  if (payment == null) return null;
  return {
    tier: "scenario",
    value: payment,
    loan,
    assumptions: {
      home_value: value,
      down_payment: downPayment,
      term_years: termYears,
      annual_rate: annualRate,
      rate_as_of: rate.as_of ?? null,
    },
    excludes: ["property taxes", "homeowner's insurance"],
  };
}

// ---------- Homeownership (observed) ----------

/** Observed ACS owner costs (with a mortgage) and median home value for a metro, with hours of work. */
export function ownerResults(metro, wage) {
  const field = (k) => (metro.owner && metro.owner[k]) || { value: null, status: "not_covered" };
  const cost = field("owner_cost_with_mortgage");
  const home = field("home_value");
  return {
    ownerCost: { status: cost.status, cost: ok(cost), moe: cost.moe ?? null, hours: hoursFor(ok(cost), wage) },
    homeValue: { status: home.status, value: ok(home), moe: home.moe ?? null },
  };
}

// ---------- Groceries (estimated items, scenario total) ----------

/**
 * Hours of work for each basket item at the metro's estimated price.
 * basket: the bundle's `basket` (labels, units, quantities, national prices).
 */
export function groceryResults(metro, basket, wage) {
  return Object.entries(basket.items).map(([key, item]) => {
    const field = (metro.groceries && metro.groceries[key]) || { value: null, status: "not_covered" };
    const price = ok(field);
    return {
      key, label: item.label, unit: item.unit, quantity: item.quantity,
      status: field.status, tier: field.tier ?? null, method: field.method ?? null,
      price, national: ok(item.national), hours: hoursFor(price, wage),
    };
  });
}

/**
 * Basket total for a metro: sum of quantity x estimated price. Tier "scenario",
 * because the total depends on the chosen quantities. Returns null if any item
 * is unavailable, so a partial basket is never shown as a total.
 */
export function basketScenario(items, basket, { rppYear = null } = {}) {
  if (!items.length || items.some((i) => i.price == null)) return null;
  const value = items.reduce((sum, i) => sum + i.price * i.quantity, 0);
  return {
    tier: "scenario",
    value,
    assumptions: {
      basket_version: basket.version,
      quantities: Object.fromEntries(items.map((i) => [i.key, `${i.quantity} ${i.unit}`])),
      national_prices_as_of: basket.as_of,
      rpp_year: rppYear,
      item_prices: "estimated (national BLS price x BEA all-goods RPP / 100)",
    },
  };
}

/** Parse a user-entered annual rate in percent ("6.25", "6.25%") into a fraction, else null. */
export function parseRatePercent(text) {
  if (text == null) return null;
  const cleaned = String(text).replace(/[%\s]/g, "");
  if (!/^\d*\.?\d+$/.test(cleaned)) return null;
  const pct = Number(cleaned);
  return Number.isFinite(pct) && pct > 0 && pct < 30 ? pct / 100 : null;
}

// ---------- Comparison of two metros ----------

/** Difference B − A in hours, and as a share of A. Null if either side has no hours. */
export function hoursDiff(a, b) {
  if (a == null || b == null) return null;
  return { hours: b - a, pct: a > 0 ? (b - a) / a : null };
}

function side(metro, { yourHourly, rentMeasure, basket, rppYear, mortgage }) {
  const r = computeResults(metro, { yourHourly, rentMeasure });
  const wage = r.wage.value;
  const rentField = metro.rent[rentMeasure] ?? {};
  const cells = {
    rent: { cost: r.rent.cost, moe: r.rent.moe, status: r.rent.status, hours: r.rent.hours,
      tier: rentField.tier ?? null, method: rentField.method ?? null },
    gas_fill: { cost: r.gasFill.cost, status: r.gasFill.status, hours: r.gasFill.hours,
      tier: metro.gas.tier ?? null, method: metro.gas.method ?? null, perGallon: r.gasGallon.cost },
  };
  let items = [];
  if (basket) {
    items = groceryResults(metro, basket, wage);
    const total = basketScenario(items, basket, { rppYear });
    const allNotCovered = items.every((i) => i.status === "not_covered");
    cells.basket = {
      cost: total ? total.value : null, hours: total ? hoursFor(total.value, wage) : null,
      status: total ? "ok" : allNotCovered ? "not_covered" : "missing", tier: "scenario",
      method: items[0]?.method ?? null, scenario: total,
    };
  }
  if (metro.owner) {
    const own = ownerResults(metro, wage);
    const field = metro.owner.owner_cost_with_mortgage;
    cells.owner_cost = { cost: own.ownerCost.cost, moe: own.ownerCost.moe, status: own.ownerCost.status,
      hours: own.ownerCost.hours, tier: field.tier ?? null, method: field.method ?? null };
    const s = mortgage && mortgage.rate != null
      ? mortgageScenario(own.homeValue.value, { value: mortgage.rate, as_of: null },
        { downPayment: mortgage.downPayment, termYears: mortgage.termYears })
      : null;
    cells.mortgage = {
      cost: s ? s.value : null, hours: s ? hoursFor(s.value, wage) : null, tier: "scenario",
      status: s ? "ok" : own.homeValue.value == null ? own.homeValue.status : "needs_input",
      method: metro.owner.home_value.method ?? null, homeValue: own.homeValue, scenario: s,
    };
  }
  return { wage: r.wage, cells, items };
}

/**
 * Compare two metros. With no wage entered each metro uses its own median wage;
 * an entered wage (yourHourly) is applied to both.
 * mortgage: {rate, downPayment, termYears} or null (no scenario without a rate).
 */
export function compareMetros(a, b, {
  yourHourly = null, rentMeasure = "all_units", basket = null, rppYear = null, mortgage = null,
} = {}) {
  const opts = { yourHourly, rentMeasure, basket, rppYear, mortgage };
  const A = side(a, opts);
  const B = side(b, opts);
  const rows = Object.keys(A.cells).map((key) => ({
    key, a: A.cells[key], b: B.cells[key], diff: hoursDiff(A.cells[key].hours, B.cells[key].hours),
  }));
  const items = A.items.map((ia, n) => ({
    key: ia.key, label: ia.label, unit: ia.unit, a: ia, b: B.items[n], diff: hoursDiff(ia.hours, B.items[n].hours),
  }));
  return { wage: { a: A.wage, b: B.wage, sameWage: yourHourly != null }, rows, items };
}

// ---------- Map ----------
// Measures that can be mapped: observed and estimated values, plus scenarios whose
// assumptions are fixed and the same in every metro (policy amended 2026-11-13). That
// admits the grocery basket (one of each item everywhere); the mortgage payment, which
// depends on a rate the user enters, never appears on the map.

/** Map measure keys: "rent:<measure>", "gas_fill", "owner_cost", "basket", "grocery:<item>". */
export function mapMeasures(data) {
  const out = Object.entries(data.sources.rent.measures)
    .map(([k, label]) => ({ key: `rent:${k}`, label: `Rent · ${label.toLowerCase()}`, per: "per month", tier: "observed" }));
  out.push({ key: "gas_fill", label: "Gas · 15-gallon fill-up", per: "", tier: "observed" });
  if (data.sources.owner) {
    out.push({ key: "owner_cost", label: "Owner costs with a mortgage", per: "per month", tier: "observed" });
  }
  if (data.basket) {
    const quantities = Object.values(data.basket.items)
      .map((i) => `${i.quantity} ${i.unit} ${i.label.split(",")[0].toLowerCase()}`).join(", ");
    out.push({ key: "basket", label: "Groceries · six-item basket", per: "", tier: "scenario",
      assumptions: `one of each item (${quantities}; basket version ${data.basket.version}), ` +
        "at estimated local prices. The same basket in every metro." });
  }
  for (const [k, item] of Object.entries(data.basket?.items ?? {})) {
    out.push({ key: `grocery:${k}`, label: `Groceries · ${item.label} (1 ${item.unit})`, per: "", tier: "estimated" });
  }
  return out;
}

/** The value a measure maps for one metro: {cost, status, tier, method}. `basket` is needed for "basket". */
export function measureField(metro, key, basket = null) {
  const none = { value: null, status: "not_covered" };
  if (key === "basket") {
    if (!basket) return { cost: null, status: "not_covered", tier: "scenario", method: null, moe: null };
    const items = groceryResults(metro, basket, null);
    const total = basketScenario(items, basket);
    const allNotCovered = items.every((i) => i.status === "not_covered");
    return { cost: total ? total.value : null, status: total ? "ok" : allNotCovered ? "not_covered" : "missing",
      tier: "scenario", method: items[0]?.method ?? null, moe: null };
  }
  let field;
  let scale = 1;
  if (key.startsWith("rent:")) field = metro.rent[key.slice(5)];
  else if (key === "gas_fill") { field = metro.gas; scale = GAS_FILL_GALLONS; }
  else if (key === "owner_cost") field = metro.owner?.owner_cost_with_mortgage;
  else if (key.startsWith("grocery:")) field = metro.groceries?.[key.slice(8)];
  field = field ?? none;
  const v = ok(field);
  return { cost: v == null ? null : v * scale, status: field.status, tier: field.tier ?? null,
    method: field.method ?? null, moe: field.moe ?? null };
}

/**
 * Hours of work for one measure in every metro. Each metro uses its own median
 * wage unless yourHourly is given, which then applies to all metros.
 */
export function mapValues(metros, key, { yourHourly = null, basket = null } = {}) {
  return metros.map((m) => {
    const f = measureField(m, key, basket);
    const median = ok(m.wage_median);
    const wage = yourHourly ?? median;
    return { cbsa: m.cbsa, name: m.name, xy: m.xy ?? null, ...f, wage,
      wageSource: yourHourly != null ? "yours" : median != null ? "median" : "none", hours: hoursFor(f.cost, wage) };
  });
}

/**
 * Equal-count group boundaries for the non-null values: [min, b1, ..., max] (k + 1 numbers).
 * Returns null with no values. Ties can make groups unequal in size.
 */
export function quantileBreaks(values, k = 5) {
  const v = values.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const breaks = [v[0]];
  for (let i = 1; i < k; i++) breaks.push(v[Math.min(v.length - 1, Math.floor((i * v.length) / k))]);
  breaks.push(v[v.length - 1]);
  return breaks;
}

/**
 * Legend labels for group boundaries, in one unit (minutes under 2 hours, else hours),
 * with the fewest decimals (0-2) that keep neighboring boundaries distinct.
 */
export function boundaryLabels(breaks) {
  if (!breaks) return [];
  const minutes = breaks[breaks.length - 1] < 2;
  const vals = breaks.map((h) => (minutes ? h * 60 : h));
  const unit = minutes ? "min" : "hours";
  for (let d = minutes ? 0 : 1; d <= 2; d++) {
    const labels = vals.map((v) => v.toFixed(d));
    const distinct = labels.every((l, i) => i === 0 || l !== labels[i - 1] || vals[i] === vals[i - 1]);
    if (distinct || d === 2) return labels.map((l) => `${l} ${unit}`);
  }
  return [];
}

/** Group index 0..k-1 for a value given quantileBreaks output, or null. */
export function groupOf(value, breaks) {
  if (value == null || !breaks) return null;
  const k = breaks.length - 1;
  for (let i = k - 1; i >= 1; i--) if (value >= breaks[i]) return i;
  return 0;
}
