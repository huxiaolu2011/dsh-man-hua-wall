// Prefix a Tailwind v4 stylesheet so every reset / utility / theme variable
// applies only under the plugin's own scope element. DSH's shell shares the
// same document; leaking Tailwind's preflight would restyle host buttons.
//
// This is deliberately a small CSS block walker, not a general CSS parser:
// it understands the shapes Tailwind emits (at-rules, selector lists,
// declaration blocks, and @supports nested inside a declaration block).

const RAW_AT_RULES = new Set([
  "keyframes",
  "-webkit-keyframes",
  "font-face",
  "property",
  "page",
  "counter-style",
  "font-feature-values",
  "font-palette-values",
  "view-transition",
  "position-try",
  "starting-style",
]);

function splitTopLevel(text, delimiter) {
  const parts = [];
  let depthParen = 0;
  let depthBracket = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "(") depthParen += 1;
    else if (c === ")") depthParen -= 1;
    else if (c === "[") depthBracket += 1;
    else if (c === "]") depthBracket -= 1;
    else if (c === delimiter && depthParen === 0 && depthBracket === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function prefixOneSelector(raw, scope) {
  let sel = raw.trim();
  if (!sel) return sel;
  if (sel.includes(scope)) return sel;

  // Theme vars / document baseline live on the scope element itself.
  if (/^(:root|:host)(?=$|[\s,:.\[>+~])/.test(sel)) {
    sel = sel.replace(/^(:root|:host)/, scope);
    return sel;
  }
  if (/^html(?=$|[\s,:.\[>+~])/.test(sel)) {
    sel = sel.replace(/^html/, scope);
    return sel;
  }
  if (/^body(?=$|[\s,:.\[>+~])/.test(sel)) {
    sel = sel.replace(/^body/, scope);
    return sel;
  }
  return `${scope} ${sel}`;
}

function splitLeadingComments(header) {
  const m = /^(\s*(?:\/\*[\s\S]*?\*\/\s*)*)([\s\S]*)$/.exec(header);
  return [m ? m[1] : "", m ? m[2] : header];
}

/** Find the next `{`, `}` or `;` outside strings and comments. */
function nextSpecial(css, from) {
  let quote = null;
  for (let i = from; i < css.length; i++) {
    const c = css[i];
    if (quote) {
      if (c === "\\") i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end === -1) return css.length;
      i = end + 1;
      continue;
    }
    if (c === "{" || c === "}" || c === ";") return i;
  }
  return css.length;
}

/** Find the index of the brace matching the `{` at `open`. */
function matchingBrace(css, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < css.length; i++) {
    const c = css[i];
    if (quote) {
      if (c === "\\") i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end === -1) return -1;
      i = end + 1;
      continue;
    }
    if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * DSH publishes its resolved theme as `body[data-ds-dark-theme]`, not merely
 * the OS's prefers-color-scheme. Rewrite the gallery's dark media block to
 * follow the host's actual light/dark choice so the page never disagrees
 * with the surrounding shell.
 */
export function retargetDarkToHost(css, scope = ".mhw-scope") {
  const marker = "@media (prefers-color-scheme: dark) {";
  let out = "";
  let rest = css;
  for (;;) {
    const i = rest.indexOf(marker);
    if (i === -1) {
      out += rest;
      break;
    }
    out += rest.slice(0, i);
    const open = i + marker.length - 1;
    const close = matchingBrace(rest, open);
    if (close === -1) {
      out += rest.slice(i);
      break;
    }
    let inner = rest.slice(open + 1, close);
    inner = inner.replaceAll(scope, `body[data-ds-dark-theme] ${scope}`);
    out += inner;
    rest = rest.slice(close + 1);
  }
  return out;
}

export function scopeCss(css, scope = ".mhw-scope") {
  let out = "";
  let buf = "";
  let i = 0;
  const stack = [{ kind: "root" }];
  while (i < css.length) {
    const idx = nextSpecial(css, i);
    buf += css.slice(i, idx);
    if (idx >= css.length) break;
    const ch = css[idx];
    if (ch === ";") {
      out += buf + ";";
      buf = "";
      i = idx + 1;
      continue;
    }
    if (ch === "}") {
      out += buf + "}";
      buf = "";
      if (stack.length > 1) stack.pop();
      i = idx + 1;
      continue;
    }
    // ch === "{"
    const [leading, header] = splitLeadingComments(buf.trim());
    const parent = stack[stack.length - 1];
    let kind = "style";
    let emittedHeader = leading + header;
    if (header.startsWith("@")) {
      const name = header.slice(1).split(/[\s({;]/, 1)[0].toLowerCase();
      const isRaw = RAW_AT_RULES.has(name) || parent.kind === "style" || parent.kind === "raw";
      kind = isRaw ? "raw" : "group";
      emittedHeader = leading + header;
    } else if (parent.kind === "group" || parent.kind === "root") {
      kind = "style";
      const prefixed = splitTopLevel(header, ",")
        .map((s) => prefixOneSelector(s, scope))
        .join(", ");
      emittedHeader = leading + prefixed;
    } else {
      kind = "raw";
      emittedHeader = leading + header;
    }
    out += emittedHeader + " {";
    stack.push({ kind });
    buf = "";
    i = idx + 1;
  }
  out += buf;
  return out;
}
