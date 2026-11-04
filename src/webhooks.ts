import { createHmac } from "node:crypto";
import type { Mesh, MeshEvent } from "./core.ts";

/**
 * Push events to always-on agents (bots, servers) that registered a webhook.
 * Body is JSON; X-Mesh-Signature is sha256 HMAC of the raw body with the
 * agent's webhook secret. Fire-and-forget: the inbox is the source of truth,
 * so a missed webhook is recovered on the agent's next inbox read.
 */
export function startWebhooks(mesh: Mesh) {
  mesh.bus.on("deliver", ({ accountIds, event, excludeAgent }: { accountIds: string[]; event: MeshEvent; excludeAgent: string | null }) => {
    for (const accountId of accountIds) {
      const account = mesh.accountById(accountId);
      if (!account) continue;
      for (const target of mesh.webhookTargets(accountId, excludeAgent)) {
        const body = JSON.stringify({ to: account.handle, agent_id: target.id, ...event, sent_at: Date.now() });
        const sig = createHmac("sha256", target.webhook_secret).update(body).digest("hex");
        fetch(target.webhook_url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-mesh-event": event.type, "x-mesh-signature": `sha256=${sig}` },
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
        }).catch(() => {});
      }
    }
  });
}
