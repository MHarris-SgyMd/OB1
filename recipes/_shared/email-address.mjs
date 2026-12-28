/**
 * email-address.mjs — RFC 2822 address parsing for email correspondents,
 * shared by recipes/gmail-smart-pull (its pull-time correspondents) and
 * recipes/atomizer (lib/entity-resolver.mjs, which promotes them to entities).
 * Both recipes kept a copy until SMD-4723. Parsing only: no I/O.
 *
 * One email address = one canonical_email. Multi-address identity resolution
 * (alice@personal vs alice@work) is intentionally out of scope — leave that to
 * a dedicated entity-resolution pass.
 */

/** A plausible bare address: one `@`, a dot after it, no white space, < or >. */
export const EMAIL_RE = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/;

/**
 * Split a header value into its addresses, respecting quoted strings, <>
 * brackets and (comments). Handles the forms seen in real Gmail headers:
 *   "Alice Example" <alice@example.com>
 *   Alice Example <alice@example.com>
 *   alice@example.com
 *   alice@example.com (Alice Example)                  (comment form)
 *   Alice <alice@example.com>, Bob <bob@example.com>   (comma list)
 *   "Doe, Alice" <alice@example.com>                   (quoted comma)
 *   Team: bob@example.com, carol@example.com;          (group: its members)
 *   undisclosed-recipients:;                           (empty group: nothing)
 *
 * A group (RFC 5322 `display-name ":" [mailbox-list] ";"`) is read as its
 * members: the text before an unquoted ":" is the group's name and is
 * dropped, and an unquoted ";" ends a member as a "," does, so neither stays
 * on an address (SMD-5440). A comment's ",", ":" or ";" is its own text.
 */
function splitAddressList(raw) {
  if (!raw || typeof raw !== "string") return [];
  const parts = [];
  let buf = "";
  let inQuote = false;
  let inAngle = false;
  let commentDepth = 0;
  const flush = () => {
    if (buf.trim()) parts.push(buf.trim());
    buf = "";
  };
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if ((inQuote || commentDepth > 0) && c === "\\" && i + 1 < raw.length) {
      buf += c + raw[++i]; // a quoted pair: the next character is text
      continue;
    }
    if (inQuote) {
      if (c === '"') inQuote = false;
    } else if (commentDepth > 0) {
      if (c === "(") commentDepth++;
      else if (c === ")") commentDepth--;
    } else if (c === '"') inQuote = true;
    else if (c === "(") commentDepth = 1;
    else if (inAngle) {
      if (c === ">") inAngle = false;
    } else if (c === "<") inAngle = true;
    else if (c === "," || c === ";") {
      flush();
      continue;
    } else if (c === ":") {
      buf = ""; // a group's name: its members follow
      continue;
    }
    buf += c;
  }
  flush();
  return parts;
}

/**
 * Lift a part's (comments) out of it: the text with each comment replaced by
 * a space; `at`, each of the text's characters' index in the part, so a place
 * in the text maps back to the part; and the comments' own text, unescaped,
 * nested parentheses kept. A parenthesis inside a quoted string is text, not
 * a comment.
 */
function liftComments(s) {
  let text = "";
  const at = [];
  let comment = "";
  const comments = [];
  let depth = 0;
  let inQuote = false;
  const keep = (i) => {
    text += s[i];
    at.push(i);
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (depth > 0) {
      if (c === "\\" && i + 1 < s.length) {
        comment += s[++i];
        continue;
      }
      if (c === "(") depth++;
      else if (c === ")" && --depth === 0) {
        comments.push(comment.trim());
        comment = "";
        text += " ";
        at.push(i);
        continue;
      }
      comment += c;
      continue;
    }
    if (inQuote) {
      if (c === "\\" && i + 1 < s.length) {
        keep(i);
        keep(++i);
        continue;
      }
      if (c === '"') inQuote = false;
    } else if (c === '"') inQuote = true;
    else if (c === "(") {
      depth = 1;
      continue;
    }
    keep(i);
  }
  if (depth > 0) comments.push(comment.trim()); // an unclosed comment runs to the end
  return { text, at, comments: comments.filter(Boolean) };
}

/**
 * Parse a single address into {displayName, email}. Returns null when no
 * plausible email could be extracted (group syntax, garbage). A comment is
 * the display name when the address has no other: `alice@example.com (Alice
 * Example)` is Alice Example's, and so is `<alice@example.com> (Alice
 * Example)`; `Alice <alice@example.com> (work)` is Alice's (SMD-5440).
 */
export function parseAddress(part) {
  if (!part || typeof part !== "string") return null;
  const trimmed = part.trim();
  if (!trimmed || trimmed.endsWith(":;")) return null; // group syntax like "recipients:;"

  const { text, at, comments } = liftComments(trimmed);
  const angleMatch = text.match(/^(.*?)<([^>]+)>\s*$/);
  let displayName = "";
  let email = "";
  if (angleMatch) {
    // The name as the header writes it, up to the "<" this match opens the address with, mapped back to the part:
    // a comment in the name is kept, and a "<" in a quoted name ("A <b> C" <a@x.com>) is the name's, as before SMD-5440.
    displayName = trimmed.slice(0, at[angleMatch[1].length]).trim().replace(/^["']|["']$/g, "").trim();
    email = angleMatch[2].trim();
  } else {
    email = text.trim();
  }

  if (!EMAIL_RE.test(email)) return null;
  return { displayName: displayName || comments.join(" ").replace(/\s+/g, " ").trim(), email };
}

/**
 * Parse a full header value into an array of {displayName, email}.
 */
export function parseRfc2822Address(raw) {
  return splitAddressList(raw)
    .map(parseAddress)
    .filter(Boolean);
}

/**
 * Canonical-form email for entity lookup.
 *
 * Preserves +tag addressing (alice+news@x.com stays distinct from
 * alice@x.com) because we don't want to collapse intentional aliases at
 * ingest time. A future resolver pass can decide when same-local-part-
 * different-tag should merge.
 */
export function normalizeEmail(email) {
  if (!email || typeof email !== "string") return null;
  return email.trim().toLowerCase();
}
