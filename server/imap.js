// ── Generic IMAP/SMTP provider ────────────────────────────────────────────────
// Works with any mailbox given host/port + app-password (or OAuth accessToken).
const crypto = require("crypto");
const { ImapFlow } = require("imapflow");
const { simpleParser } = require("mailparser");
const nodemailer = require("nodemailer");
const MailComposer = require("nodemailer/lib/mail-composer");

const PAGE_SIZE = 25;
const PREFETCH_MAX_BYTES = 2 * 1024 * 1024;   // larger messages load on click, not ahead of it

// Nodemailer's own defaults are 2min connect / 10min idle socket — on a flaky
// DNS/network path (e.g. a mail host that intermittently fails to resolve)
// that leaves the Send button hung with no feedback for minutes. Match the
// IMAP client's sane timeouts instead, so a bad connection fails fast and
// visibly rather than looking like the app froze.
const SMTP_TIMEOUTS = { connectionTimeout: 15000, greetingTimeout: 10000, socketTimeout: 30000 };

function makeSmtpTransport(creds) {
  const port   = creds.smtpPort || 465;
  const secure = port === 465;
  if (creds.accessToken) {
    return nodemailer.createTransport({
      host: creds.smtpHost, port, secure, ...SMTP_TIMEOUTS,
      auth: { type: 'OAuth2', user: creds.user, accessToken: creds.accessToken },
    });
  }
  return nodemailer.createTransport({
    host: creds.smtpHost, port, secure, ...SMTP_TIMEOUTS,
    auth: { user: creds.user, pass: creds.pass },
  });
}

// Raw SMTP send has nothing to do with IMAP folders — unlike Gmail/Graph, which
// save a Sent copy as part of their send API, a plain SMTP AUTH send only hands
// the message to the MTA for delivery. Build the MIME message once so the exact
// same bytes can be sent AND appended to the Sent folder afterwards.
function buildRawMessage({ from, to, cc, bcc, subject, body, html, headers, attachments }) {
  const opts = {
    from: from || "",
    to, cc, bcc,
    subject: subject || "(no subject)",
    ...(html ? { html, text: body || "" } : { text: body || "" }),
    headers: headers || {},
    attachments: (attachments || []).map(a => ({
      filename: a.filename,
      contentType: a.contentType || "application/octet-stream",
      content: Buffer.from(a.data, "base64"),
    })),
  };
  return new Promise((resolve, reject) => {
    new MailComposer(opts).compile().build((err, buffer) => {
      if (err) return reject(err);
      resolve(buffer);
    });
  });
}

function makeClient(creds) {
  const client = new ImapFlow({
    host: creds.imapHost,
    port: creds.imapPort || 993,
    secure: creds.imapSecure !== false,
    auth: creds.accessToken
      ? { user: creds.user, accessToken: creds.accessToken }
      : { user: creds.user, pass: creds.pass },
    logger: false,
    emitLogs: false,
    // Defaults are 90s connect / no-op socket — a hung server stalls email loading
    connectionTimeout: 20000,  // TCP connect
    greetingTimeout:   10000,  // server greeting
    socketTimeout:     60000,  // idle mid-command
  });
  // Prevent unhandled 'error' event from crashing the process
  client.on("error", () => {});
  return client;
}

// One-shot connection — used where a fresh login is the point (testConnection).
async function withFreshClient(creds, fn) {
  const client = makeClient(creds);
  await client.connect();
  try { return await fn(client); }
  finally { try { await client.logout(); } catch {} }
}

// ── Connection pool ──────────────────────────────────────────────────────────
// Connect + TLS + LOGIN costs 1–3s per request on most hosts, so keep one live
// connection per mailbox and reuse it. imapflow queues commands and mailbox
// locks internally, so concurrent requests share a client safely, and its
// auto-IDLE keeps the selected mailbox's state fresh between requests.
// Keyed by a hash of host/user/secret, so a changed password or refreshed OAuth
// token gets a new connection and the old one simply idles out.
const POOL_IDLE_MS = 5 * 60_000;
const _pool = new Map();   // key → { client, ready, active, timer }

function poolKey(creds) {
  return crypto.createHash("sha256")
    .update([creds.imapHost, creds.imapPort || 993, creds.user, creds.pass || "", creds.accessToken || ""].join("\0"))
    .digest("hex");
}

function dropEntry(key, entry) {
  if (_pool.get(key) === entry) _pool.delete(key);
  clearTimeout(entry.timer);
  try { entry.client.close(); } catch {}
}

async function acquire(creds) {
  const key = poolKey(creds);
  let entry = _pool.get(key);
  if (entry && entry.connected && !entry.client.usable) { dropEntry(key, entry); entry = null; }
  if (!entry) {
    const client = makeClient(creds);
    entry = { client, active: 0, timer: null, connected: false };
    entry.ready = client.connect().then(
      () => { entry.connected = true; },
      (e) => { if (_pool.get(key) === entry) _pool.delete(key); throw e; });
    client.on("close", () => { if (_pool.get(key) === entry) _pool.delete(key); clearTimeout(entry.timer); });
    _pool.set(key, entry);
  }
  clearTimeout(entry.timer);
  entry.active++;
  try { await entry.ready; }
  catch (e) { entry.active--; throw e; }
  return { key, entry };
}

function release(key, entry) {
  entry.active--;
  if (entry.active > 0) return;
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    if (entry.active > 0) return;
    if (_pool.get(key) === entry) _pool.delete(key);
    entry.client.logout().catch(() => {});
  }, POOL_IDLE_MS);
  entry.timer.unref?.();
}

// retry: re-run once on a fresh connection if the pooled one turned out to be
// dead. Only for idempotent work — a move/append that failed mid-flight may
// already have happened on the server.
async function withClient(creds, fn, { retry = false } = {}) {
  for (let attempt = 0; ; attempt++) {
    const { key, entry } = await acquire(creds);
    try {
      return await fn(entry.client);
    } catch (e) {
      const dead = !entry.client.usable;
      if (dead) dropEntry(key, entry);
      if (!(retry && dead && attempt === 0)) throw e;
    } finally {
      release(key, entry);
    }
  }
}

function addrText(a) {
  if (!a || !a.length) return "";
  return a.map(x => x.name ? `${x.name} <${x.address}>` : x.address).join(", ");
}

// ── Resolve special-use folders (Archive/Trash/Spam/Drafts/Sent) ─────────────
// Providers use wildly different names; try RFC 6154 special-use flags first,
// then fall back to common name patterns.
// Cached per pooled connection — the folder layout almost never changes, and a
// LIST round-trip on every request was a noticeable slice of each page load.
const FOLDER_TTL_MS = 10 * 60_000;
const _folderCache = new WeakMap();   // client → { folders, at }

async function resolveFolders(client) {
  const hit = _folderCache.get(client);
  if (hit && Date.now() - hit.at < FOLDER_TTL_MS) return hit.folders;
  const out = {
    inbox: "INBOX", archive: null, trash: null,
    drafts: null,   sent: null,    spam: null, all: null,
  };
  let listed = false;
  try {
    const all = await client.list();
    listed = true;
    for (const f of all) {
      switch (f.specialUse) {
        case "\\Archive": out.archive = f.path; break;
        case "\\Trash":   out.trash   = f.path; break;
        case "\\Drafts":  out.drafts  = f.path; break;
        case "\\Sent":    out.sent    = f.path; break;
        case "\\Junk":    out.spam    = f.path; break;  // RFC 6154
        case "\\All":     out.all     = f.path; break;
      }
      // Name-based fallbacks (lower-cased for comparison)
      const lp = f.path.toLowerCase().replace(/[^a-z ]/g, " ").trim();
      if (!out.sent    && /^(sent|sent items|sent mail)$/.test(lp))         out.sent    = f.path;
      if (!out.drafts  && /^(draft|drafts)$/.test(lp))                      out.drafts  = f.path;
      if (!out.trash   && /^(trash|deleted items|bin|deleted messages)$/.test(lp)) out.trash = f.path;
      if (!out.spam    && /^(spam|junk|junk email|junk mail|bulk mail)$/.test(lp)) out.spam  = f.path;
      if (!out.archive && /^(archive|archived)$/.test(lp))                  out.archive = f.path;
    }
  } catch {}
  // Final fallbacks so we never return null for critical folders
  out.trash  = out.trash  || "Trash";
  out.drafts = out.drafts || "Drafts";
  out.sent   = out.sent   || "Sent";
  out.spam   = out.spam   || "Spam";
  if (listed) _folderCache.set(client, { folders: out, at: Date.now() });
  return out;
}

// ── Map a Gmail-style q= to an IMAP mailbox path ─────────────────────────────
function folderFromQuery(q, folders) {
  if (/in:sent/i.test(q))    return folders.sent;
  if (/in:drafts/i.test(q))  return folders.drafts;
  if (/in:trash/i.test(q))   return folders.trash;
  if (/in:spam/i.test(q))    return folders.spam;
  if (/in:archive/i.test(q)) return folders.archive || folders.all || "Archive";
  return folders.inbox || "INBOX";
}

// ── IMAP search criteria from query (folder directives already handled above) ─
// "before:YYYY/MM/DD" (Jump to date) narrows any other criteria to older mail.
function searchFromQuery(q, selfEmail) {
  const bm = q.match(/\bbefore:(\d{4})\/(\d{1,2})\/(\d{1,2})/i);
  if (!bm) return searchFromQueryBase(q, selfEmail);
  const rest = q.replace(bm[0], " ").replace(/\s+/g, " ").trim() || "in:inbox";
  const base = searchFromQueryBase(rest, selfEmail);
  return { ...base, before: new Date(Date.UTC(+bm[1], +bm[2] - 1, +bm[3])) };
}
function searchFromQueryBase(q, selfEmail) {
  if (/is:unread/i.test(q))               return { seen: false };
  if (/is:starred/i.test(q))              return { flagged: true };
  if (/cc:me/i.test(q) && selfEmail)      return { cc: selfEmail };
  const from = q.match(/from:(\S+)/i);    if (from) return { from: from[1] };
  const subj = q.match(/subject:(\S+)/i); if (subj) return { subject: subj[1] };
  if (/^in:\S+$/i.test(q.trim()))         return {};   // pure folder query → all
  return { or: [{ subject: q }, { body: q }] };
}

// ── Format attachment size ────────────────────────────────────────────────────
function fmtSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

// Walk an imapflow bodyStructure tree and decide if the message carries a real
// attachment — a part explicitly marked "attachment", or any named non-text/
// non-multipart leaf (covers senders that omit Content-Disposition). Kept cheap
// so it can run over a whole inbox page fetched with { bodyStructure: true }.
function structureHasAttachment(node) {
  if (!node) return false;
  const disp = (node.disposition || "").toLowerCase();
  if (disp === "attachment") return true;
  const name = node.dispositionParameters?.filename || node.parameters?.name;
  const type = (node.type || "").toLowerCase();
  if (name && type !== "multipart" && type !== "text") return true;
  return (node.childNodes || []).some(structureHasAttachment);
}

// Detect a calendar invite part (text/calendar or an .ics attachment) from the
// bodyStructure we already fetch — no extra round-trip. Defensive about node
// shape: imapflow may expose the type as "text/calendar" or as type+subtype.
function structureHasCalendar(node) {
  if (!node) return false;
  const type = (node.type || "").toLowerCase();
  const subtype = (node.subtype || "").toLowerCase();
  if (type === "text/calendar" || (type === "text" && subtype === "calendar") || type.includes("calendar")) return true;
  const name = (node.dispositionParameters?.filename || node.parameters?.name || "").toLowerCase();
  if (name.endsWith(".ics")) return true;
  return (node.childNodes || []).some(structureHasCalendar);
}

module.exports = {
  // ── Connection test (used by Add Mailbox) ──────────────────────────────────
  async testConnection(creds) {
    return withFreshClient(creds, async (client) => {
      const lock = await client.getMailboxLock("INBOX");
      lock.release();
      if (!creds.accessToken) {
        const t = makeSmtpTransport(creds);
        await t.verify();
      }
      return true;
    });
  },

  // ── List a page of emails in any folder ────────────────────────────────────
  async list(creds, { q = "in:inbox", pageToken } = {}) {
    return withClient(creds, async (client) => {
      const folders = await resolveFolders(client);
      const mailbox = folderFromQuery(q, folders);
      const lock = await client.getMailboxLock(mailbox);
      try {
        const criteria = searchFromQuery(q, creds.user);
        let uids = await client.search(
          Object.keys(criteria).length ? criteria : { all: true }, { uid: true }
        );
        uids = uids.sort((a, b) => a - b);
        const page = parseInt(pageToken) || 0;
        const totalPages = Math.ceil(uids.length / PAGE_SIZE);
        const startFromEnd = page * PAGE_SIZE;
        const slice = uids.slice(
          Math.max(0, uids.length - startFromEnd - PAGE_SIZE),
          uids.length - startFromEnd
        );
        if (!slice.length) return { emails: [], nextPageToken: null };

        const emails = [];
        for await (const msg of client.fetch(
          slice, { envelope: true, flags: true, uid: true, bodyStructure: true,
            headers: ['x-priority', 'importance', 'x-ms-mail-priority', 'list-unsubscribe', 'precedence'] }, { uid: true }
        )) {
          const env = msg.envelope || {};

          // Derive importance from standard email headers
          let importance = 'normal';
          try {
            const xpri = (msg.headers?.get('x-priority')?.[0] || '').trim();
            const imp  = (msg.headers?.get('importance')?.[0] || '').trim().toLowerCase();
            const msp  = (msg.headers?.get('x-ms-mail-priority')?.[0] || '').trim().toLowerCase();
            if (/^[12]$/.test(xpri) || imp === 'high' || imp === 'urgent' || msp === 'high') importance = 'high';
            else if (/^[45]$/.test(xpri) || imp === 'low') importance = 'low';
          } catch {}

          // Bulk-mail signal — List-Unsubscribe / Precedence: bulk mark automated/marketing
          // mail far more reliably than keyword matching on subject/snippet.
          let isBulk = false;
          try {
            const listUnsub = (msg.headers?.get('list-unsubscribe')?.[0] || '').trim();
            const precedence = (msg.headers?.get('precedence')?.[0] || '').trim().toLowerCase();
            isBulk = !!listUnsub || precedence === 'bulk';
          } catch {}

          emails.push({
            id: String(msg.uid),
            _imapFolder: mailbox,
            sender: addrText(env.from),
            subject: env.subject || "(no subject)",
            date: env.date ? new Date(env.date).toISOString() : "",
            snippet: "",
            to: addrText(env.to),
            cc: addrText(env.cc),
            count: 1,
            unread: !msg.flags.has("\\Seen"),
            starred: msg.flags.has("\\Flagged"),
            importance,
            hasAttachments: structureHasAttachment(msg.bodyStructure),
            hasCalendar: structureHasCalendar(msg.bodyStructure),
            isBulk,
          });
        }
        emails.reverse();   // newest first
        const nextPageToken = page + 1 < totalPages ? String(page + 1) : null;
        return { emails, nextPageToken };
      } finally { lock.release(); }
    }, { retry: true });
  },

  // ── Fetch a single message; folder tells us which mailbox to open ──────────
  // peek: background prefetch — fetch without marking the message \Seen.
  async getThread(creds, uid, folder = "INBOX", { peek = false } = {}) {
    return withClient(creds, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        // A speculative fetch of a big message (attachments) would hold this
        // mailbox's one pooled connection while the user waits on a real click.
        if (peek) {
          const meta = await client.fetchOne(uid, { size: true }, { uid: true });
          if (meta && meta.size > PREFETCH_MAX_BYTES) return { skipped: true };
        }
        const msg = await client.fetchOne(uid, { source: true }, { uid: true });
        if (!msg) throw new Error("message not found");
        const p = await simpleParser(msg.source);
        if (!peek) try { await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true }); } catch {}

        // Return attachment metadata (content served via /api/attachments)
        const attachments = (p.attachments || []).map((a, i) => ({
          index: i,
          filename: a.filename || `attachment-${i + 1}`,
          contentType: a.contentType || "application/octet-stream",
          size: a.size || (a.content ? a.content.length : 0),
          sizeStr: fmtSize(a.size || (a.content ? a.content.length : 0)),
        }));

        return {
          threadId: String(uid),
          _type: 'imap',
          _imapFolder: folder,
          messages: [{
            id: String(uid),
            from: p.from?.text || "",
            to: p.to?.text || "",
            cc: p.cc?.text || "",
            subject: p.subject || "",
            date: p.date ? p.date.toISOString() : "",
            headerMessageId: p.messageId || "",
            body: (p.text || "").trim(),
            html: (p.html || "").toString().trim(),
            attachments,
          }],
        };
      } finally { lock.release(); }
    }, { retry: true });
  },

  // ── Fetch every attachment on a message in one pass — one connection, one
  // fetchOne, one simpleParser, regardless of how many attachments exist.
  // getAttachment() below is a thin wrapper over this; the ZIP endpoint uses
  // this directly so an N-attachment download doesn't re-fetch the whole
  // message N times.
  async getAllAttachments(creds, uid, folder = "INBOX") {
    return withClient(creds, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const msg = await client.fetchOne(uid, { source: true }, { uid: true });
        if (!msg) throw new Error("message not found");
        const p = await simpleParser(msg.source);
        return (p.attachments || []).map((a, i) => ({
          index: i,
          filename: a.filename || `attachment-${i + 1}`,
          contentType: a.contentType || "application/octet-stream",
          size: a.size || (a.content ? a.content.length : 0),
          content: a.content,
        }));
      } finally { lock.release(); }
    }, { retry: true });
  },

  // ── Download one attachment (re-fetches message on demand) ─────────────────
  async getAttachment(creds, uid, attIndex, folder = "INBOX") {
    const atts = await this.getAllAttachments(creds, uid, folder);
    const att = atts[parseInt(attIndex)];
    if (!att) throw new Error("attachment not found");
    return { filename: att.filename, contentType: att.contentType, content: att.content };
  },

  // ── Flags — accept folder so non-INBOX messages work ──────────────────────
  async setRead(creds, uid, read = true, folder = "INBOX") {
    return withClient(creds, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        if (read) await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
        else      await client.messageFlagsRemove(uid, ["\\Seen"], { uid: true });
        return true;
      } finally { lock.release(); }
    }, { retry: true });
  },

  async setStar(creds, uid, star = true, folder = "INBOX") {
    return withClient(creds, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        if (star) await client.messageFlagsAdd(uid, ["\\Flagged"], { uid: true });
        else      await client.messageFlagsRemove(uid, ["\\Flagged"], { uid: true });
        return true;
      } finally { lock.release(); }
    }, { retry: true });
  },

  // ── Move to Archive / Trash ────────────────────────────────────────────────
  async archive(creds, uid, folder = "INBOX") {
    return withClient(creds, async (client) => {
      const folders = await resolveFolders(client);
      const dest = folders.archive || folders.all;
      const lock = await client.getMailboxLock(folder);
      try {
        if (dest) await client.messageMove(uid, dest, { uid: true });
        else      await client.messageFlagsAdd(uid, ["\\Deleted"], { uid: true });
        return true;
      } finally { lock.release(); }
    });
  },

  async trash(creds, uid, folder = "INBOX") {
    return withClient(creds, async (client) => {
      const folders = await resolveFolders(client);
      const lock = await client.getMailboxLock(folder);
      try {
        if (folders.trash && folders.trash !== folder)
          await client.messageMove(uid, folders.trash, { uid: true });
        else
          await client.messageFlagsAdd(uid, ["\\Deleted"], { uid: true });
        return true;
      } finally { lock.release(); }
    });
  },

  // ── Mark all messages as read in a folder ─────────────────────────────────
  async markAllRead(creds, folder = 'INBOX') {
    return withClient(creds, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const uids = await client.search({ seen: false }, { uid: true });
        if (uids.length) await client.messageFlagsAdd(uids, ['\\Seen'], { uid: true });
        return { count: uids.length };
      } finally { lock.release(); }
    }, { retry: true });
  },

  // ── Permanently delete everything in Trash ─────────────────────────────────
  async emptyTrash(creds) {
    return withClient(creds, async (client) => {
      const folders = await resolveFolders(client);
      const trashFolder = folders.trash || 'Trash';
      const lock = await client.getMailboxLock(trashFolder);
      try {
        const uids = await client.search({ all: true }, { uid: true });
        if (uids.length) {
          await client.messageFlagsAdd(uids, ['\\Deleted'], { uid: true });
          await client.messageExpunge(uids, { uid: true });
        }
        return { count: uids.length };
      } finally { try { lock.release(); } catch {} }
    });
  },

  // ── Send ──────────────────────────────────────────────────────────────────
  async send(creds, { to, cc, bcc, subject, body, html, inReplyTo, references, attachments }) {
    const headers = {};
    if (inReplyTo) headers["In-Reply-To"] = inReplyTo;
    if (references) headers["References"]  = references;
    const raw = await buildRawMessage({ from: creds.user, to, cc, bcc, subject, body, html, headers, attachments });

    console.log(`imap send: connecting to ${creds.smtpHost}:${creds.smtpPort || 465}`);
    const transport = makeSmtpTransport(creds);
    const info = await transport.sendMail({
      envelope: { from: creds.user, to: [to, cc, bcc].filter(Boolean).join(",") },
      raw,
    });
    console.log(`imap send: delivered, messageId=${info.messageId}`);

    // Best-effort: the message already left the building via SMTP above, so a
    // failure here must never surface as a send failure — just log it.
    try {
      await withClient(creds, async (client) => {
        const folders = await resolveFolders(client);
        await client.append(folders.sent, raw, ["\\Seen"]);
      });
      console.log("imap send: saved copy to Sent folder");
    } catch (e) {
      console.error("imap send: Sent-folder append failed (message WAS delivered):", e.message);
    }
    return info.messageId;
  },

  // ── Save draft ─────────────────────────────────────────────────────────────
  async saveDraft(creds, { to, subject, body, inReplyTo, references }) {
    return withClient(creds, async (client) => {
      const folders = await resolveFolders(client);
      const lines = [
        `From: ${creds.user}`, `To: ${to || ""}`,
        `Subject: ${subject || "(no subject)"}`,
        "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8",
      ];
      if (inReplyTo) lines.push(`In-Reply-To: ${inReplyTo}`);
      if (references) lines.push(`References: ${references}`);
      const raw = lines.join("\r\n") + "\r\n\r\n" + (body || "");
      await client.append(folders.drafts, raw, ["\\Draft"]);
      return true;
    });
  },
};

// Provider presets for the "Add mailbox" form
module.exports.PRESETS = {
  gmail:   { imapHost: "imap.gmail.com",        imapPort: 993, smtpHost: "smtp.gmail.com",        smtpPort: 465 },
  outlook: { imapHost: "outlook.office365.com", imapPort: 993, smtpHost: "smtp.office365.com",    smtpPort: 587 },
  zoho:    { imapHost: "imap.zoho.com",         imapPort: 993, smtpHost: "smtp.zoho.com",         smtpPort: 465 },
  yahoo:   { imapHost: "imap.mail.yahoo.com",   imapPort: 993, smtpHost: "smtp.mail.yahoo.com",   smtpPort: 465 },
};
