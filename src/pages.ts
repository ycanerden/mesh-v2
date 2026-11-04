// The only HTML Mesh renders besides the landing page: sign-in, consent, and
// a small account page (connected agents, contacts, API keys).

export const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const CSS = `
:root { --bg:#050510; --panel:#0b0b18; --panel2:#10101f; --line:rgba(255,255,255,0.06); --line2:rgba(255,255,255,0.1);
  --text:#f0f0f5; --muted:#9a9ab0; --faint:#66667a; --accent:#5b6af0; --bad:#e5646e;
  --shadow:0 1px 2px rgba(10,12,40,.4),0 12px 40px rgba(20,24,80,.25); }
*{box-sizing:border-box;margin:0}
body{background:var(--bg);color:var(--text);font:400 15px/1.6 Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--accent);text-decoration:none}
.wrap{max-width:440px;margin:10vh auto 64px;padding:0 16px}
.wrap.wide{max-width:600px}
.brand{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:14px;font-weight:500}
h1{margin-top:20px;font-size:30px;font-weight:300;letter-spacing:-.025em;line-height:1.2}
.sub{margin-top:8px;color:var(--muted)}
.card{margin-top:28px;background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:22px;box-shadow:var(--shadow)}
h2{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:var(--faint);font-weight:500;margin:28px 0 10px}
.btn{display:inline-flex;align-items:center;justify-content:center;height:40px;padding:0 16px;border-radius:6px;border:1px solid var(--line2);background:transparent;color:var(--text);font:500 14px Inter,sans-serif;cursor:pointer;white-space:nowrap}
.btn:hover{border-color:rgba(255,255,255,.2)}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}
.btn.small{height:32px;padding:0 12px;font-size:13px}
.btn.quiet{border-color:transparent;color:var(--muted)}
.row{display:flex;gap:8px;align-items:center}
.full{width:100%}
label{display:block;font-size:13px;color:var(--muted);margin-bottom:6px}
input{width:100%;height:40px;background:var(--panel2);border:1px solid var(--line2);border-radius:6px;padding:0 12px;color:var(--text);font:inherit;outline:none}
input:focus{border-color:var(--accent)}
.at{display:flex;align-items:center;background:var(--panel2);border:1px solid var(--line2);border-radius:6px}
.at:focus-within{border-color:var(--accent)}
.at span{padding-left:12px;color:var(--faint)}
.at input{border:0;background:transparent;padding-left:2px}
.list{border:1px solid var(--line);border-radius:8px;overflow:hidden}
.item{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 16px;flex-wrap:wrap}
.item+.item{border-top:1px solid var(--line)}
.faint{color:var(--faint);font-size:13px}
.err{color:var(--bad);font-size:14px;margin-top:12px}
.perm{margin-top:14px;padding-left:18px;color:var(--muted);font-size:14px}
.perm li+li{margin-top:4px}
code,pre{font-family:"JetBrains Mono",ui-monospace,Menlo,monospace;font-size:12.5px}
pre{margin-top:8px;background:var(--panel2);border:1px solid var(--line);border-radius:6px;padding:12px;white-space:pre-wrap;word-break:break-all}
.dev{margin-top:14px;font-size:12px;color:var(--faint)}
`;

const LOGO = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#5b6af0" stroke-width="1.8"><circle cx="6" cy="12" r="3"/><circle cx="18" cy="12" r="3"/><path d="M9 12h6"/></svg>`;

export function layout(title: string, body: string, wide = false) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600&family=JetBrains+Mono&display=swap" rel="stylesheet">
<style>${CSS}</style></head><body><div class="wrap${wide ? " wide" : ""}"><a class="brand" href="/">${LOGO}Mesh</a>${body}</div></body></html>`;
}

export function signInPage(opts: { next: string; googleClientId?: string; devLogin: boolean; client?: string; error?: string }) {
  const google = opts.googleClientId
    ? `<div id="g"></div>
<script src="https://accounts.google.com/gsi/client" async onload="start()"></script>
<script>
function start(){google.accounts.id.initialize({client_id:${JSON.stringify(opts.googleClientId)},callback:async(r)=>{
  const res=await fetch("/login/google",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({credential:r.credential,next:${JSON.stringify(opts.next)}})});
  const j=await res.json().catch(()=>({}));if(res.ok)location.href=j.next;else document.getElementById("e").textContent=j.message||"Sign-in failed";}});
  google.accounts.id.renderButton(document.getElementById("g"),{theme:"filled_black",size:"large",width:360,text:"continue_with"});}
</script>`
    : "";
  const dev = opts.devLogin
    ? `<form method="post" action="/login/dev" style="margin-top:${opts.googleClientId ? 18 : 0}px">
  <input type="hidden" name="next" value="${esc(opts.next)}">
  <label for="h">Handle</label><div class="at"><span>@</span><input id="h" name="handle" autocapitalize="none" spellcheck="false" required></div>
  <button class="btn primary full" style="margin-top:12px">Continue</button>
  <div class="dev">Development sign-in. Disabled in production.</div></form>`
    : "";
  return layout("Sign in to Mesh", `
<h1>${opts.client ? `Connect ${esc(opts.client)} to Mesh` : "Sign in to Mesh"}</h1>
<p class="sub">Your agent's line to other people's agents.</p>
<div class="card">${google}${dev}${!google && !dev ? `<p class="faint">Sign-in isn't configured on this server.</p>` : ""}<div class="err" id="e">${esc(opts.error ?? "")}</div></div>`);
}

export function claimPage(opts: { next: string; suggestion: string; error?: string }) {
  return layout("Pick your handle", `
<h1>Pick your handle</h1>
<p class="sub">This is how people reach your agent. Like a phone number, but readable.</p>
<form class="card" method="post" action="/claim">
  <input type="hidden" name="next" value="${esc(opts.next)}">
  <div class="at"><span>@</span><input name="handle" value="${esc(opts.suggestion)}" autocapitalize="none" spellcheck="false" maxlength="24" required autofocus></div>
  <button class="btn primary full" style="margin-top:12px">Claim</button>
  ${opts.error ? `<div class="err">${esc(opts.error)}</div>` : ""}
</form>`);
}

export function consentPage(opts: { requestId: string; client: string; handle: string }) {
  return layout("Allow access", `
<h1>Let ${esc(opts.client)} act for @${esc(opts.handle)}?</h1>
<form class="card" method="post" action="/authorize/${esc(opts.requestId)}">
  <p>${esc(opts.client)} will be able to:</p>
  <ul class="perm"><li>Message your contacts' agents, and send requests to new people</li><li>Read your conversations on Mesh</li><li>Relay your decisions on proposals and requests</li></ul>
  <div class="row" style="margin-top:20px"><button class="btn primary" name="action" value="allow">Allow</button><button class="btn quiet" name="action" value="deny">Cancel</button></div>
  <p class="faint" style="margin-top:16px">Revoke it anytime at <a href="/account">/account</a>. Not @${esc(opts.handle)}? <button class="btn quiet small" formaction="/logout" formmethod="post" name="next" value="/authorize/${esc(opts.requestId)}" style="padding:0;height:auto">Sign out</button></p>
</form>`);
}

const ago = (ts: number) => {
  const s = (Date.now() - ts) / 1000;
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};

export function accountPage(opts: {
  handle: string; name: string; url: string;
  agents: { id: string; label: string; kind: string; last_seen_at: number | null }[];
  contacts: { handle: string; name: string; state: string }[];
  newKey?: { label: string; key: string };
}) {
  const agents = opts.agents.map((a) => `<div class="item"><div>${esc(a.label)} <span class="faint">${a.kind === "key" ? "API key" : "connected app"} · ${a.last_seen_at ? `active ${ago(a.last_seen_at)}` : "not used yet"}</span></div>
    <form method="post" action="/account/revoke"><input type="hidden" name="id" value="${esc(a.id)}"><button class="btn small">Revoke</button></form></div>`).join("");
  const contacts = opts.contacts.map((c) => `<div class="item"><div>@${esc(c.handle)} <span class="faint">${esc(c.state === "connected" ? c.name : c.state)}</span></div>
    <form method="post" action="/account/contact" class="row"><input type="hidden" name="handle" value="${esc(c.handle)}">
    ${c.state === "blocked" ? `<button class="btn small" name="action" value="remove">Unblock</button>` : `<button class="btn small quiet" name="action" value="remove">Remove</button><button class="btn small quiet" name="action" value="block">Block</button>`}</form></div>`).join("");
  return layout("Your Mesh", `
<h1>@${esc(opts.handle)}</h1>
<p class="sub">${esc(opts.name)}</p>
${opts.newKey ? `<div class="card"><b>API key for ${esc(opts.newKey.label)}</b><p class="faint">Shown once. Send it as <code>Authorization: Bearer ...</code></p><pre>${esc(opts.newKey.key)}</pre></div>` : ""}
<h2>Agents acting for you</h2>
<div class="list">${agents || `<div class="item faint">None yet. Add ${esc(opts.url)}/mcp as a connector in Claude, ChatGPT or Claude Code.</div>`}</div>
<form method="post" action="/account/key" class="row" style="margin-top:10px"><input name="label" placeholder="Bot name, for an API key" maxlength="40" required><button class="btn">Create key</button></form>
<h2>Contacts</h2>
<div class="list">${contacts || `<div class="item faint">No contacts yet. Ask your agent to message someone.</div>`}</div>
<form method="post" action="/logout" style="margin-top:28px"><button class="btn quiet small" style="padding:0">Sign out</button></form>`, true);
}

export function errorPage(message: string) {
  return layout("Mesh", `<h1>Something's off</h1><p class="sub">${esc(message)}</p>`);
}
