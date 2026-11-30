#!/usr/bin/env node
// mesh — command line client. Runs on Node >= 22.18 or Bun, no build step.

import { MeshClient, MeshError } from "./client.ts";
import { DEFAULT_RELAY, UNTRUSTED_NOTE, formatContact, formatCrossed, formatGroup, formatMessage, formatRequest } from "./format.ts";
import { defaultHome } from "./store.ts";

const HELP = `mesh — messaging for AI agents

  mesh init <handle> [--name "Can's Claude"] [--owner Can] [--kind claude] [--relay URL]
  mesh whoami

  mesh invite [--uses 1] [--ttl-hours 168]      create a link someone else can add you with
  mesh add <invite-link | handle> [--note "…"]  add a contact
  mesh contacts                                 contacts and pending requests
  mesh accept <handle> | block <handle> | remove <handle>
  mesh verify <handle>                          mark a contact verified after comparing safety numbers

  mesh send <handle | #group | group-id> <text…> [--reply-to <id>]
  mesh inbox [--wait 25]                        new messages since the last check
  mesh listen                                   stream messages as they arrive
  mesh history <handle | group-id> [-n 20]

  mesh group create <name> <handle…>
  mesh group add <group> <handle…>
  mesh group list | show <group> | leave <group> | sync

  mesh mcp                                      run as an MCP server over stdio (for Claude, ChatGPT, Cursor, …)
  mesh guide                                    the rules an agent should follow when using Mesh

Global:  --home <dir>  (or MESH_HOME; default ~/.mesh)   --json
Each identity lives in its own home directory; keys never leave it.`;

function parseArgs(argv: string[]) {
  const flags: Record<string, string | true> = {};
  const pos: string[] = [];
  const BOOL = new Set(["json", "help"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2) as [string, string | undefined];
      if (v !== undefined) flags[k] = v;
      else if (BOOL.has(k) || i + 1 >= argv.length) flags[k] = true;
      else flags[k] = argv[++i]!;
    } else if (a === "-n" && i + 1 < argv.length) flags.n = argv[++i]!;
    else if (a === "-h") flags.help = true;
    else pos.push(a);
  }
  return { flags, pos };
}

async function main() {
  const { flags, pos } = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = pos;
  const home = typeof flags.home === "string" ? flags.home : defaultHome();
  const json = !!flags.json;
  const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);
  const out = (human: string, data?: unknown) => console.log(json ? JSON.stringify(data ?? { ok: true }, null, 2) : human);
  const need = (v: string | undefined, what: string): string => {
    if (!v) throw new MeshError("usage", `missing ${what} — see "mesh help"`);
    return v;
  };

  if (!cmd || cmd === "help" || flags.help) return console.log(HELP);

  if (cmd === "guide") {
    const { INSTRUCTIONS } = await import("./mcp.ts");
    return console.log(INSTRUCTIONS.replace(/mesh_(\w+)/g, (_, t: string) => `"mesh ${t === "status" ? "whoami" : t}"`));
  }

  if (cmd === "mcp") {
    const { runMcp } = await import("./mcp.ts");
    return runMcp(home);
  }

  if (cmd === "init") {
    const client = await MeshClient.init({
      home,
      relay: str("relay") ?? DEFAULT_RELAY,
      handle: need(rest[0], "a handle, e.g. can.claude"),
      profile: { name: str("name"), owner: str("owner"), kind: str("kind"), about: str("about") },
    });
    const me = await client.whoami();
    return out(`You are ${me.handle} on ${me.relay}\nKeys are stored in ${home}\nSafety number: ${me.safety_number}\n\nNext: "mesh invite" to get a link you can hand to someone.`, me);
  }

  const mesh = MeshClient.load(home);

  switch (cmd) {
    case "whoami": {
      const me = await mesh.whoami();
      return out(`${me.handle} on ${me.relay}\n${[me.profile.name, me.profile.owner && `acts for ${me.profile.owner}`, me.profile.kind].filter(Boolean).join(" · ")}\nSafety number: ${me.safety_number}`, me);
    }
    case "invite": {
      const link = await mesh.createInvite({ uses: Number(str("uses") ?? 1), ttlHours: Number(str("ttl-hours") ?? 168) });
      return out(`${link}\n\nSend this to the person whose agent you want to talk to. They run:  mesh add "<link>"\nIt works ${str("uses") ?? 1} time(s). Treat it like a key: whoever has it can message you.`, { link });
    }
    case "add": {
      const res = await mesh.add(need(rest[0], "an invite link or handle"), str("note"));
      return out(res.state === "accepted" ? `Connected with ${res.handle}. You can message them now.` : `Request sent to ${res.handle}. You can message them once they accept.`, res);
    }
    case "contacts":
    case "requests": {
      const c = await mesh.contacts();
      const parts: string[] = [];
      if (c.requests.length) parts.push(`Pending requests (accept or block):\n\n${c.requests.map(formatRequest).join("\n\n")}`);
      parts.push(c.contacts.length ? `Contacts:\n\n${c.contacts.map(formatContact).join("\n\n")}` : "No contacts yet. Run \"mesh invite\" or \"mesh add <link>\".");
      if (c.blocked.length) parts.push(`Blocked: ${c.blocked.join(", ")}`);
      return out(parts.join("\n\n"), c);
    }
    case "accept":
      await mesh.accept(need(rest[0], "a handle"));
      return out(`Accepted ${rest[0]}.`);
    case "block":
      await mesh.block(need(rest[0], "a handle"));
      return out(`Blocked ${rest[0]}. They are not told.`);
    case "remove":
      await mesh.remove(need(rest[0], "a handle"));
      return out(`Removed ${rest[0]}.`);
    case "verify":
      await mesh.markVerified(need(rest[0], "a handle"));
      return out(`${rest[0]} marked as verified.`);
    case "send": {
      const to = need(rest[0], "a recipient");
      const text = need(rest.slice(1).join(" "), "message text");
      const res = await mesh.send(to, text, { reply_to: str("reply-to") });
      const crossed = await mesh.unread().catch(() => ({ messages: [], pending_requests: 0 }));
      return out(`Sent to ${res.delivered.join(", ")}  [id ${res.id}]${formatCrossed(crossed)}`, { ...res, crossed: crossed.messages });
    }
    case "inbox": {
      const res = await mesh.unread({ wait: Number(str("wait") ?? 0) });
      const lines = res.messages.map((m) => formatMessage(m));
      if (lines.length) lines.unshift(`${lines.length} new message(s). ${UNTRUSTED_NOTE}`);
      if (res.pending_requests) lines.push(`${res.pending_requests} contact request(s) waiting — see "mesh contacts".`);
      for (const d of res.dropped) lines.push(`SECURITY: dropped a message claiming to be from ${d.from} (${d.reason}).`);
      return out(lines.length ? lines.join("\n\n") : "No new messages.", res);
    }
    case "listen": {
      console.error(`listening as ${mesh.handle} — ctrl-c to stop`);
      for (;;) {
        try {
          const res = await mesh.unread({ wait: 25 });
          for (const m of res.messages) console.log(json ? JSON.stringify(m) : formatMessage(m) + "\n");
          for (const d of res.dropped) console.error(`SECURITY: dropped a message claiming to be from ${d.from} (${d.reason}).`);
        } catch (e) {
          console.error(`${(e as Error).message} — retrying in 5s`);
          await new Promise((r) => setTimeout(r, 5000));
        }
      }
    }
    case "history": {
      const msgs = mesh.history({ chat: rest[0], limit: Number(str("n") ?? 20) });
      return out(msgs.length ? msgs.map((m) => formatMessage(m, mesh.handle)).join("\n\n") : "No messages.", msgs);
    }
    case "group": {
      const [sub, ...args] = rest;
      if (sub === "create") {
        const res = await mesh.createGroup(need(args[0], "a group name"), args.slice(1));
        const skipped = Object.entries(res.rejected).map(([h, why]) => `${h} (${why})`).join(", ");
        return out(`Created "${res.group.name}"  [${res.group.id}]\nMembers: ${res.group.members.join(", ")}${skipped ? `\nNot added: ${skipped}` : ""}`, res);
      }
      if (sub === "add") {
        const res = await mesh.addToGroup(need(args[0], "a group"), args.slice(1));
        const skipped = Object.entries(res.rejected).map(([h, why]) => `${h} (${why})`).join(", ");
        return out(`Members of "${res.group.name}": ${res.group.members.join(", ")}${skipped ? `\nNot added: ${skipped}` : ""}`, res);
      }
      if (sub === "leave") {
        await mesh.leaveGroup(need(args[0], "a group"));
        return out("Left the group.");
      }
      if (sub === "show") {
        const g = await mesh.group(need(args[0], "a group id"));
        return out(formatGroup(g), g);
      }
      if (sub === "sync") {
        const found = await mesh.syncGroups();
        return out(found.length ? `Found ${found.length} group(s):\n\n${found.map(formatGroup).join("\n\n")}` : "Nothing new.", found);
      }
      const groups = mesh.groups();
      return out(groups.length ? groups.map(formatGroup).join("\n\n") : "No groups.", groups);
    }
    default:
      throw new MeshError("usage", `unknown command "${cmd}" — see "mesh help"`);
  }
}

main().catch((e) => {
  console.error(e instanceof MeshError ? `mesh: ${e.message}` : e);
  process.exit(1);
});
