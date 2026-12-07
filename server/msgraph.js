// ── Microsoft Graph API client for Outlook/Microsoft 365 ────────────────────
// Uses Graph REST API — works with personal Outlook.com and Microsoft 365.
// Key rules for Graph OData params:
//   • $ must be LITERAL (not %24) — build path strings manually, not URLSearchParams
//   • $orderby and $search cannot be combined in one request
//   • $search requires the header: ConsistencyLevel: eventual
const https = require("https");

const PAGE_SIZE = 100;

// Escape a value for safe use inside a single-quoted OData string literal.
// OData escapes a literal single quote by doubling it; encodeURIComponent does NOT,
// so an unescaped ' in a user-controlled id would break the $filter or alter its logic.
const odataStr = (v) => String(v == null ? '' : v).replace(/'/g, "''");

// ── Raw HTTP helpers ──────────────────────────────────────────────────────────
function graphRequest(token, method, path, body, extraHeaders) {
  const bodyStr = body ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "graph.microsoft.com",
      path: "/v1.0" + path,
      method,
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/json",
        ...(bodyStr ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(bodyStr) } : {}),
        ...(extraHeaders || {}),
      },
    }, (res) => {
      let data = "";
      res.on("data", c => data += c);
      res.on("end", () => {
        if (res.statusCode === 204 || !data.trim()) return resolve({});
        try {
          const json = JSON.parse(data);
          if (json.error) {
            console.error("Graph API error:", json.error.code, json.error.message);
            return reject(new Error(json.error.message || JSON.stringify(json.error)));
          }
          resolve(json);
        } catch (e) { reject(new Error("Graph parse error: " + data.slice(0, 300))); }
      });
    });
    // Without a timeout a hung Graph request blocks email loading forever
    req.setTimeout(30000, () => req.destroy(new Error("Microsoft Graph request timed out (30s)")));
    req.on("error", reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

const gGet   = (t, p, h)  => graphRequest(t, "GET",   p, null, h);
const gPost  = (t, p, b)  => graphRequest(t, "POST",  p, b);
const gPatch = (t, p, b)  => graphRequest(t, "PATCH", p, b);

// ── Address formatters ────────────────────────────────────────────────────────
function addrStr(a) {
  if (!a?.emailAddress) return "";
  const { name, address } = a.emailAddress;
  return name ? `${name} <${address}>` : address;
}
function addrsStr(arr) {
  return (arr || []).map(addrStr).filter(Boolean).join(", ");
}

// ── Map a Graph message to the shape our frontend expects ─────────────────────
function fmtSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function mapMsg(m) {
  const html = m.body?.contentType === "html" ? (m.body?.content || "") : "";
  const text = m.body?.contentType === "text" ? (m.body?.content || "") : "";
  const attachments = (m.attachments || [])
    .filter(a => a['@odata.type'] === '#microsoft.graph.fileAttachment')
    .map(a => ({
      attachmentId: a.id,
      filename: a.name || 'attachment',
      contentType: a.contentType || 'application/octet-stream',
      size: a.size || 0,
      sizeStr: fmtSize(a.size),
    }));
  return {
    id: m.id,
    from: addrStr(m.from),
    to: addrsStr(m.toRecipients),
    cc: addrsStr(m.ccRecipients),
    subject: m.subject || "(no subject)",
    date: m.receivedDateTime || m.sentDateTime || "",
    headerMessageId: m.internetMessageId || "",
    body: text,
    html,
    attachments,
  };
}

// ── Build Graph path for listing messages ($ MUST be literal, not %24) ────────
function buildListPath(folder, skip, filter, search) {
  // internetMessageHeaders carries List-Unsubscribe / Precedence / Content-Type,
  // which is how bulk mail and calendar invites are detected. Without it, Outlook
  // rows never get isBulk, so newsletters wrongly rank as Priority. The raw header
  // array is dropped from each row before returning (see the mapper) to bound payload size.
  const sel = "id,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,bodyPreview,isRead,flag,categories,importance,hasAttachments,internetMessageHeaders";
  // Rules:
  //   • $search and $orderby cannot be combined
  //   • $filter and $orderby together cause "restriction too complex" on Exchange — omit orderby when filtering
  // Free-text search uses /me/messages (all folders) — folder-scoped path would miss Sent, Archive etc.
  // $search does NOT support $skip (Graph rejects with SearchWithSkip) — single page only.
  const base = search
    ? `/me/messages?$top=${PAGE_SIZE}&$select=${sel}`
    : `/me/mailFolders/${folder}/messages?$top=${PAGE_SIZE}&$skip=${skip}&$select=${sel}`;
  let path = base;
  if (search) {
    // $search needs ConsistencyLevel: eventual (passed as header in gGet call)
    path += `&$search="${encodeURIComponent(search)}"`;
  } else if (filter) {
    // No $orderby when $filter is present — Exchange rejects the combination
    path += `&$filter=${encodeURIComponent(filter)}`;
  } else {
    path += `&$orderby=receivedDateTime%20desc`;
  }
  return path;
}

// Follow @odata.nextLink pages (absolute URLs) back into graphRequest's /v1.0 paths.
async function gGetAll(token, path, maxPages = 50) {
  const out = [];
  for (let p = path, n = 0; p && n < maxPages; n++) {
    const data = await gGet(token, p);
    out.push(...(data.value || []));
    p = data["@odata.nextLink"] ? data["@odata.nextLink"].replace(/^https:\/\/graph\.microsoft\.com\/v1\.0/, "") : null;
  }
  return out;
}

module.exports = {
  // ── Address book (needs the Contacts.Read scope) ──────────────────────────────
  // The default Contacts folder plus any user-made folders. Returns [{ name, email }],
  // one entry per address — a contact with three addresses yields three.
  async listContacts(token) {
    const sel = "$select=displayName,emailAddresses&$top=500";
    const people = await gGetAll(token, `/me/contacts?${sel}`);
    let folders = [];
    try { folders = await gGetAll(token, "/me/contactFolders?$select=id&$top=100"); } catch {}
    for (const f of folders) {
      try { people.push(...await gGetAll(token, `/me/contactFolders/${encodeURIComponent(f.id)}/contacts?${sel}`)); } catch {}
    }
    const out = [];
    for (const c of people)
      for (const a of c.emailAddresses || [])
        if (a.address) out.push({ name: c.displayName || a.name || "", email: a.address });
    return out;
  },

  // ── List a page of emails ───────────────────────────────────────────────────
  async list(token, selfEmail, { q = "in:inbox", pageToken } = {}) {
    let folder = "inbox", filter = null, search = null;
    // "before:YYYY/MM/DD" (Jump to date): strip it, then apply as a date bound below.
    const bm = q.match(/\bbefore:(\d{4})\/(\d{1,2})\/(\d{1,2})/i);
    const beforeIso = bm ? new Date(Date.UTC(+bm[1], +bm[2] - 1, +bm[3])).toISOString() : null;
    if (bm) q = q.replace(bm[0], " ").replace(/\s+/g, " ").trim() || "in:inbox";

    // Folder switching (must be done before filter/search detection)
    if      (/in:sent/i.test(q))    folder = "sentitems";
    else if (/in:drafts/i.test(q))  folder = "drafts";
    else if (/in:trash/i.test(q))   folder = "deleteditems";
    else if (/in:archive/i.test(q)) folder = "archive";
    else if (/in:spam/i.test(q))    folder = "junkemail";
    // in:inbox / default → stays "inbox"

    // Filter / search (folder-switching queries don't also need a filter)
    if (/is:unread/i.test(q))
      filter = "isRead eq false";
    else if (/is:starred/i.test(q))
      filter = "flag/flagStatus eq 'flagged'";
    else if (/cc:me/i.test(q) && selfEmail)
      filter = `ccRecipients/any(r:r/emailAddress/address eq '${odataStr(selfEmail)}')`;
    else if (q && !/^in:/i.test(q))
      search = q;   // free-text search (not a folder directive)

    let dateOrder = false;
    if (beforeIso) {
      if (search) search += ` received<${beforeIso.slice(0, 10)}`;            // KQL date bound
      else if (filter) filter = `(${filter}) and receivedDateTime lt ${beforeIso}`;
      else { filter = `receivedDateTime lt ${beforeIso}`; dateOrder = true; }
    }
    const skip = parseInt(pageToken) || 0;
    let path = buildListPath(folder, skip, filter, search);
    // Filtering and ordering on the same property is allowed — newest first.
    if (dateOrder) path += "&$orderby=receivedDateTime%20desc";
    const headers = search ? { "ConsistencyLevel": "eventual" } : undefined;

    console.log("Graph list →", path);
    const data = await gGet(token, path, headers);
    const msgs = data.value || [];
    console.log("Graph list ← got", msgs.length, "messages");

    // Count how many messages share each conversationId (within this page).
    // We do NOT deduplicate — every message gets its own row so CC/reply emails
    // are never hidden.  The count badge shows how many related messages exist.
    const convCount = {};
    msgs.forEach(m => {
      const cid = m.conversationId || m.id;
      convCount[cid] = (convCount[cid] || 0) + 1;
    });

    // Pull a named header out of Graph's internetMessageHeaders array (case-insensitive).
    const hdrVal = (m, name) => {
      const h = (m.internetMessageHeaders || []).find(x => (x.name || "").toLowerCase() === name.toLowerCase());
      return (h && h.value) || "";
    };

    const emails = msgs.map(m => ({
      id: m.id,                               // unique per message (for the list row)
      conversationId: m.conversationId || m.id, // used when loading the full thread
      subject: m.subject || "(no subject)",
      sender: addrStr(m.from),
      to: addrsStr(m.toRecipients),
      cc: addrsStr(m.ccRecipients),
      date: m.receivedDateTime || "",
      snippet: m.bodyPreview || "",
      count: convCount[m.conversationId || m.id], // thread depth badge
      unread: !m.isRead,
      starred: m.flag?.flagStatus === "flagged",
      importance: m.importance || "normal",
      categories: m.categories || [],
      hasAttachments: !!m.hasAttachments,
      // Bulk / calendar signals from internetMessageHeaders — parity with Gmail/IMAP.
      // The raw header array is NOT included in the returned row (dropped here).
      isBulk: !!hdrVal(m, "List-Unsubscribe") || /bulk/i.test(hdrVal(m, "Precedence")),
      hasCalendar: /text\/calendar/i.test(hdrVal(m, "Content-Type")),
    }));

    // No paging for search results — $skip is unsupported with $search
    const hasMore = !search && !!data["@odata.nextLink"];
    return { emails, nextPageToken: hasMore ? String(skip + PAGE_SIZE) : null };
  },

  // ── Fetch full conversation (all messages sharing a conversationId) ──────────
  // peek: background prefetch — skip the mark-as-read PATCH.
  async getThread(token, conversationId, { peek = false } = {}) {
    // $filter + $orderby together → "InefficientFilter / too complex" on Exchange.
    // Fetch without $orderby and sort by receivedDateTime in JS instead.
    const filter = encodeURIComponent(`conversationId eq '${odataStr(conversationId)}'`);
    const sel    = "id,subject,from,toRecipients,ccRecipients,receivedDateTime,body,internetMessageId,isRead";
    const path   = `/me/messages?$filter=${filter}&$select=${sel}&$top=50&$expand=attachments`;

    const data = await gGet(token, path);
    // Sort oldest-first in JS
    const msgs = (data.value || []).sort((a, b) =>
      new Date(a.receivedDateTime) - new Date(b.receivedDateTime)
    );

    // Mark unread messages as read
    if (!peek) await Promise.all(
      msgs.filter(m => !m.isRead)
          .map(m => gPatch(token, `/me/messages/${m.id}`, { isRead: true }).catch(() => {}))
    );

    return { threadId: conversationId, _type: 'microsoft', messages: msgs.map(mapMsg) };
  },

  // ── Fetch one attachment's bytes ──────────────────────────────────────────────
  async getAttachment(token, msgId, attId) {
    const data = await gGet(token, `/me/messages/${msgId}/attachments/${attId}`);
    if (data.error) throw new Error(data.error.message || "attachment fetch failed");
    return {
      filename: data.name || "attachment",
      contentType: data.contentType || "application/octet-stream",
      content: Buffer.from(data.contentBytes || "", "base64"),
    };
  },

  // ── Fetch every attachment across a whole conversation in one query ──────────
  // Reuses the $expand=attachments shape from getThread — fileAttachment resources
  // normally come back with contentBytes inline, so this avoids one round-trip per
  // attachment; the per-attachment getAttachment() call is only a fallback.
  async getThreadAttachments(token, conversationId) {
    const filter = encodeURIComponent(`conversationId eq '${odataStr(conversationId)}'`);
    const sel  = "id,subject";
    const path = `/me/messages?$filter=${filter}&$select=${sel}&$top=50&$expand=attachments`;
    const data = await gGet(token, path);
    const out = [];
    for (const m of (data.value || [])) {
      for (const a of (m.attachments || [])) {
        if (a['@odata.type'] !== '#microsoft.graph.fileAttachment') continue;
        const filename = a.name || 'attachment';
        const contentType = a.contentType || 'application/octet-stream';
        if (a.contentBytes) {
          out.push({ filename, contentType, size: a.size || 0, content: Buffer.from(a.contentBytes, 'base64') });
        } else {
          try {
            const full = await this.getAttachment(token, m.id, a.id);
            out.push({ filename, contentType, size: a.size || 0, content: full.content });
          } catch (e) { console.error("MS thread attachment fetch error:", e.message); }
        }
      }
    }
    return out;
  },

  // ── Flags ────────────────────────────────────────────────────────────────────
  async setRead(token, conversationId, read = true) {
    const filter = encodeURIComponent(`conversationId eq '${odataStr(conversationId)}'`);
    const data = await gGet(token, `/me/messages?$filter=${filter}&$select=id`);
    await Promise.all((data.value || []).map(m =>
      gPatch(token, `/me/messages/${m.id}`, { isRead: read }).catch(() => {})
    ));
    return true;
  },

  async setStar(token, conversationId, star = true) {
    const filter = encodeURIComponent(`conversationId eq '${odataStr(conversationId)}'`);
    const data = await gGet(token, `/me/messages?$filter=${filter}&$select=id`);
    await Promise.all((data.value || []).map(m =>
      gPatch(token, `/me/messages/${m.id}`, {
        flag: { flagStatus: star ? "flagged" : "notFlagged" }
      }).catch(() => {})
    ));
    return true;
  },

  // ── Move to folder ────────────────────────────────────────────────────────────
  async archive(token, conversationId) {
    const filter = encodeURIComponent(`conversationId eq '${odataStr(conversationId)}'`);
    const data = await gGet(token, `/me/messages?$filter=${filter}&$select=id`);
    await Promise.all((data.value || []).map(m =>
      gPost(token, `/me/messages/${m.id}/move`, { destinationId: "archive" }).catch(() => {})
    ));
    return true;
  },

  async trash(token, conversationId) {
    const filter = encodeURIComponent(`conversationId eq '${odataStr(conversationId)}'`);
    const data = await gGet(token, `/me/messages?$filter=${filter}&$select=id`);
    await Promise.all((data.value || []).map(m =>
      gPost(token, `/me/messages/${m.id}/move`, { destinationId: "deleteditems" }).catch(() => {})
    ));
    return true;
  },

  // ── Send ──────────────────────────────────────────────────────────────────────
  async send(token, { to, cc, bcc, subject, body, html, inReplyTo, attachments }) {
    const toRecips  = (to  || '').split(',').map(a => ({ emailAddress: { address: a.trim() } })).filter(r => r.emailAddress.address);
    const ccRecips  = (cc  || '').split(',').map(a => ({ emailAddress: { address: a.trim() } })).filter(r => r.emailAddress.address);
    const bccRecips = (bcc || '').split(',').map(a => ({ emailAddress: { address: a.trim() } })).filter(r => r.emailAddress.address);

    // Map base64 attachments to Graph fileAttachment format
    const graphAttachments = (attachments || []).map(a => ({
      "@odata.type": "#microsoft.graph.fileAttachment",
      name: a.filename,
      contentType: a.contentType || "application/octet-stream",
      contentBytes: a.data,          // already base64
    }));

    const msgBody  = { contentType: html ? "HTML" : "Text", content: html || body || "" };
    const msgShape = {
      subject: subject || "(no subject)",
      body: msgBody,
      toRecipients: toRecips,
      ...(ccRecips.length  ? { ccRecipients:  ccRecips  } : {}),
      ...(bccRecips.length ? { bccRecipients: bccRecips } : {}),
      ...(graphAttachments.length ? { attachments: graphAttachments } : {}),
    };

    // If replying, find the original message by its Internet Message-ID and use
    // Graph's /reply endpoint — this keeps the conversation thread intact.
    // KNOWN LIMITATION: Graph's /reply MERGES msgShape's recipients with the
    // original message's recipients rather than replacing them — so a reply
    // that narrows the To list or drops a CC recipient will not be honoured
    // for Outlook accounts the way it is for Gmail/IMAP. No workaround short
    // of switching this to sendMail (which would break threading) — flagging
    // only.
    if (inReplyTo) {
      try {
        const filter = encodeURIComponent(`internetMessageId eq '${odataStr(inReplyTo)}'`);
        const search = await gGet(token, `/me/messages?$filter=${filter}&$select=id&$top=1`);
        const orig = search.value?.[0];
        if (orig) {
          await gPost(token, `/me/messages/${orig.id}/reply`, { message: msgShape });
          return;
        }
      } catch (e) { console.error("Graph reply-by-id failed:", e.message); }
    }
    // Fall back to sendMail
    await gPost(token, "/me/sendMail", { message: msgShape, saveToSentItems: true });
  },

  // ── Mark all as read in a Graph mail folder ───────────────────────────────────
  async markAllRead(token, folder = 'inbox') {
    let skip = 0, total = 0;
    while (true) {
      const filter = encodeURIComponent('isRead eq false');
      const path = `/me/mailFolders/${folder}/messages?$filter=${filter}&$select=id&$top=50&$skip=${skip}`;
      const data = await gGet(token, path);
      const msgs = data.value || [];
      if (!msgs.length) break;
      await Promise.all(msgs.map(m => gPatch(token, `/me/messages/${m.id}`, { isRead: true }).catch(() => {})));
      total += msgs.length;
      if (!data['@odata.nextLink']) break;
      skip += 50;
    }
    return { count: total };
  },

  // ── Permanently delete all messages in Deleted Items ─────────────────────────
  async emptyTrash(token) {
    let skip = 0, total = 0;
    while (true) {
      const path = `/me/mailFolders/deleteditems/messages?$select=id&$top=50&$skip=${skip}`;
      const data = await gGet(token, path);
      const msgs = data.value || [];
      if (!msgs.length) break;
      await Promise.all(msgs.map(m =>
        graphRequest(token, 'DELETE', `/me/messages/${m.id}`, null).catch(() => {})
      ));
      total += msgs.length;
      if (!data['@odata.nextLink']) break;
      skip += 50;
    }
    return { count: total };
  },

  // ── Save draft ─────────────────────────────────────────────────────────────
  async saveDraft(token, { to, subject, body, html }) {
    const draft = await gPost(token, "/me/messages", {
      subject: subject || "(no subject)",
      body: html ? { contentType: "HTML", content: html } : { contentType: "Text", content: body || "" },
      toRecipients: to ? [{ emailAddress: { address: to } }] : [],
      isDraft: true,
    });
    return draft.id;
  },
};
