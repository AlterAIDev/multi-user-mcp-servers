// Pure helpers for Apollo.io's REST API v1: ids, array query strings, formatting and errors.
export const APOLLO_API = "https://api.apollo.io/api/v1";
/** Apollo record ids (24 hex characters today); kept loose enough for any id Apollo returns, strict enough for a path. */
export const APOLLO_ID = /^[A-Za-z0-9_-]{8,64}$/;
export const MAX_OUTPUT_CHARS = 30_000;

export interface ApolloPerson {
  id: string;
  first_name?: string | null;
  last_name_obfuscated?: string | null;
  title?: string | null;
  has_email?: boolean | null;
  has_direct_phone?: string | boolean | null;
  organization?: { name?: string | null } | null;
}

export interface ApolloContact {
  id: string;
  name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  title?: string | null;
  email?: string | null;
  organization_name?: string | null;
  account_id?: string | null;
  contact_stage_id?: string | null;
  label_ids?: string[] | null;
  linkedin_url?: string | null;
  owner_id?: string | null;
  typed_custom_fields?: Record<string, unknown> | null;
  updated_at?: string | null;
}

export interface ApolloAccount {
  id: string;
  name?: string | null;
  domain?: string | null;
  account_stage_id?: string | null;
  label_ids?: string[] | null;
  owner_id?: string | null;
  num_contacts?: number | null;
  typed_custom_fields?: Record<string, unknown> | null;
}

export interface ApolloList {
  id: string;
  name?: string | null;
  modality?: string | null;
  cached_count?: number | null;
}

export interface ApolloStage {
  id: string;
  name?: string | null;
  display_name?: string | null;
  category?: string | null;
}

export interface ApolloCustomField {
  id: string;
  name?: string | null;
  type?: string | null;
  modality?: string | null;
  picklist_options?: { id?: string; value?: string; label?: string; name?: string }[] | null;
}

export interface ApolloTask {
  id: string;
  type?: string | null;
  status?: string | null;
  priority?: string | null;
  title?: string | null;
  note?: string | null;
  due_at?: string | null;
  contact_id?: string | null;
  account_id?: string | null;
  user_id?: string | null;
}

export interface ApolloDeal {
  id: string;
  name?: string | null;
  amount?: number | string | null;
  closed_date?: string | null;
  is_closed?: boolean | null;
  is_won?: boolean | null;
  account_id?: string | null;
  opportunity_stage_id?: string | null;
  owner_id?: string | null;
}

export interface ApolloEnrichedPerson {
  id: string;
  name?: string | null;
  title?: string | null;
  email?: string | null;
  email_status?: string | null;
  linkedin_url?: string | null;
  city?: string | null;
  state?: string | null;
  country?: string | null;
  match_confidence?: string | null;
  contact_id?: string | null;
  organization?: { name?: string | null; primary_domain?: string | null } | null;
}

/**
 * Appends repeated `name[]=value` pairs, spelled exactly as Apollo's spec declares them
 * (the `[]` is part of the name). Alter merges `queryParams` into this URL, so scalars stay there.
 */
export function withArrayQuery(url: string, arrays: Record<string, readonly string[] | undefined>): string {
  const pairs: string[] = [];
  for (const [name, values] of Object.entries(arrays)) {
    for (const value of values ?? []) pairs.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
  }
  if (pairs.length === 0) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${pairs.join("&")}`;
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… (cut at ${max} characters)`;
}

const line = (parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(" · ");

function customFields(fields?: Record<string, unknown> | null): string | undefined {
  const filled = Object.entries(fields ?? {}).filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== "");
  if (filled.length === 0) return undefined;
  return filled.map(([k, v]) => `  custom ${k}: ${truncate(Array.isArray(v) ? v.join(", ") : String(v), 500)}`).join("\n");
}

export function formatPerson(p: ApolloPerson): string {
  const name = [p.first_name, p.last_name_obfuscated].filter(Boolean).join(" ") || "(unnamed)";
  const meta = line([
    p.title,
    p.organization?.name ? `at ${p.organization.name}` : undefined,
    p.has_email ? "email on file in Apollo" : undefined,
  ]);
  return `${name} (person id: ${p.id})${meta ? `\n  ${meta}` : ""}`;
}

export function formatContact(c: ApolloContact): string {
  const name = c.name || [c.first_name, c.last_name].filter(Boolean).join(" ") || c.email || "(unnamed contact)";
  const lines = [`${name} (contact id: ${c.id})`];
  const meta = line([c.title, c.organization_name ? `at ${c.organization_name}` : undefined, c.email]);
  if (meta) lines.push(`  ${meta}`);
  const ids = line([
    c.account_id ? `account: ${c.account_id}` : undefined,
    c.contact_stage_id ? `stage: ${c.contact_stage_id}` : undefined,
    c.label_ids?.length ? `lists: ${c.label_ids.join(", ")}` : undefined,
    c.owner_id ? `owner: ${c.owner_id}` : undefined,
  ]);
  if (ids) lines.push(`  ${ids}`);
  if (c.linkedin_url) lines.push(`  ${c.linkedin_url}`);
  const custom = customFields(c.typed_custom_fields);
  if (custom) lines.push(custom);
  return lines.join("\n");
}

export function formatAccount(a: ApolloAccount): string {
  const lines = [`${a.name || a.domain || "(unnamed account)"} (account id: ${a.id})`];
  const meta = line([
    a.domain,
    a.account_stage_id ? `stage: ${a.account_stage_id}` : undefined,
    a.label_ids?.length ? `lists: ${a.label_ids.join(", ")}` : undefined,
    a.num_contacts !== undefined && a.num_contacts !== null ? `${a.num_contacts} contacts` : undefined,
    a.owner_id ? `owner: ${a.owner_id}` : undefined,
  ]);
  if (meta) lines.push(`  ${meta}`);
  const custom = customFields(a.typed_custom_fields);
  if (custom) lines.push(custom);
  return lines.join("\n");
}

export function formatList(l: ApolloList): string {
  const meta = line([l.modality, l.cached_count !== undefined && l.cached_count !== null ? `${l.cached_count} records` : undefined]);
  return `${l.name || "(unnamed list)"} (list id: ${l.id})${meta ? ` · ${meta}` : ""}`;
}

export function formatStage(s: ApolloStage): string {
  return `${s.display_name || s.name || "(unnamed stage)"} (stage id: ${s.id})${s.category ? ` · ${s.category}` : ""}`;
}

export function formatCustomField(f: ApolloCustomField): string {
  const head = `${f.name || "(unnamed field)"} (field id: ${f.id}) · ${line([f.type, f.modality]) || "unknown type"}`;
  const options = (f.picklist_options ?? [])
    .map((o) => (o.id ? `${o.value ?? o.label ?? o.name ?? "(option)"} = ${o.id}` : undefined))
    .filter(Boolean);
  return options.length ? `${head}\n  options: ${options.join(", ")}` : head;
}

export function formatTask(t: ApolloTask): string {
  const lines = [`[${t.type ?? "task"} · ${t.status ?? "unknown"}${t.priority ? ` · ${t.priority}` : ""}] ${t.title || "(untitled)"} (task id: ${t.id})`];
  const meta = line([
    t.due_at ? `due ${t.due_at}` : undefined,
    t.contact_id ? `contact: ${t.contact_id}` : undefined,
    t.account_id ? `account: ${t.account_id}` : undefined,
    t.user_id ? `owner: ${t.user_id}` : undefined,
  ]);
  if (meta) lines.push(`  ${meta}`);
  if (t.note) lines.push(`  note: ${truncate(t.note, 500)}`);
  return lines.join("\n");
}

export function formatDeal(d: ApolloDeal): string {
  const state = d.is_closed ? (d.is_won ? "won" : "lost") : "open";
  const meta = line([
    d.amount !== undefined && d.amount !== null && d.amount !== "" ? `amount ${d.amount}` : undefined,
    d.closed_date ? `close ${d.closed_date}` : undefined,
    d.account_id ? `account: ${d.account_id}` : undefined,
    d.opportunity_stage_id ? `stage: ${d.opportunity_stage_id}` : undefined,
    d.owner_id ? `owner: ${d.owner_id}` : undefined,
  ]);
  return `[Deal · ${state}] ${d.name || "(unnamed deal)"} (deal id: ${d.id})${meta ? `\n  ${meta}` : ""}`;
}

export function formatEnrichedPerson(p: ApolloEnrichedPerson): string {
  const lines = [`${p.name || "(unnamed)"} (person id: ${p.id})`];
  const meta = line([p.title, p.organization?.name ? `at ${p.organization.name}` : undefined, p.organization?.primary_domain]);
  if (meta) lines.push(`  ${meta}`);
  const contact = line([
    p.email ? `email: ${p.email}${p.email_status ? ` (${p.email_status})` : ""}` : "no email returned",
    p.match_confidence ? `match confidence: ${p.match_confidence}` : undefined,
    p.contact_id ? `contact: ${p.contact_id}` : undefined,
  ]);
  if (contact) lines.push(`  ${contact}`);
  const place = line([p.city, p.state, p.country]);
  if (place) lines.push(`  ${place}`);
  if (p.linkedin_url) lines.push(`  ${p.linkedin_url}`);
  return lines.join("\n");
}

/** Apollo reports errors as `{ "error": "..." }`, sometimes with `error_code` or a `message`. */
export function errorDetail(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: unknown; error_code?: unknown; message?: unknown; errors?: unknown };
    const text = (value: unknown) => (typeof value === "string" ? value : undefined);
    const errors = Array.isArray(parsed.errors) ? parsed.errors.map(text).filter(Boolean).join("; ") : undefined;
    return [text(parsed.error_code), text(parsed.error) ?? text(parsed.message) ?? errors].filter(Boolean).join(": ");
  } catch {
    return "";
  }
}
