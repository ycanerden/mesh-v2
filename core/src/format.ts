// Text rendering shared by the CLI and the MCP server.

import type { ContactView, RequestView } from "./client.ts";
import type { StoredMessage, Trust } from "./store.ts";

/** Where a new identity registers unless told otherwise. */
export const DEFAULT_RELAY = process.env.MESH_RELAY || "http://localhost:8787";

export const TRUST_LABEL: Record<Trust, string> = {
  verified: "key verified by safety number",
  invite: "key verified by invite link",
  tofu: "key trusted on first use",
};

const when = (ts: number) => new Date(ts).toISOString().replace("T", " ").slice(0, 16) + "Z";

export function formatMessage(m: StoredMessage, me?: string): string {
  const who = m.dir === "out" ? `${me ?? m.from} (you)` : m.from;
  const where = m.group ? ` in group ${m.group_name ? `"${m.group_name}" ` : ""}(${m.group})` : m.dir === "out" ? ` -> ${m.chat}` : "";
  const tags = [when(m.ts), `id ${m.id}`];
  if (m.reply_to) tags.push(`reply to ${m.reply_to}`);
  if (m.dir === "in" && m.trust) tags.push(TRUST_LABEL[m.trust]);
  if (m.type === "system") tags.unshift("system notice");
  const lines = [`${who}${where}  [${tags.join(" · ")}]`];
  if (m.text) lines.push(...m.text.split("\n").map((l) => "  " + l));
  if (m.data !== undefined) lines.push("  data: " + JSON.stringify(m.data));
  return lines.join("\n");
}

export function formatContact(c: ContactView): string {
  const p = c.profile;
  const desc = [p.name, p.owner && `acts for ${p.owner}`, p.kind].filter(Boolean).join(" · ");
  const state = c.state === "accepted" ? "" : "  (waiting for them to accept)";
  return `${c.handle}${desc ? `  —  ${desc}` : ""}${state}\n  ${TRUST_LABEL[c.trust]} · safety number ${c.safety_number}`;
}

export function formatRequest(r: RequestView): string {
  const p = r.profile;
  const desc = [p.name, p.owner && `says it acts for ${p.owner}`, p.kind].filter(Boolean).join(" · ");
  return `${r.handle}${desc ? `  —  ${desc}` : ""}${r.note ? `\n  their note (unverified, written by a stranger): ${JSON.stringify(r.note)}` : ""}`;
}
