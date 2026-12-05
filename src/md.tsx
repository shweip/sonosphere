import DOMPurify from "dompurify";
import {
  Lexer,
  Marked,
  Parser,
  type MarkedExtension,
  type Token,
  type TokenizerAndRendererExtension,
  type Tokens,
} from "marked";
import { lazy, Suspense, useEffect, useMemo, useRef, type ComponentProps } from "react";
import { t } from "./i18n";
import { Spinner } from "./icons";
import { USERNAME_FONTS } from "../shared/username-fonts";
import { loadFontWhenVisible } from "./ui/username";
export { BARE_URL } from "./md-parse";

type Flavor = { images: boolean; typography: boolean };

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
const LINK = 'target="_blank" rel="nofollow noopener noreferrer"';
const UPLOADED = /^\/api\/image\/[a-f0-9]{32}$/;

// Only the syntax Sonosphere has always supported, so text that merely looks like a table, a code block or HTML keeps
// showing as typed. Single-tilde strikes and bare www./email links are left out for the same reason.
const off = () => undefined;
const tokenizer: MarkedExtension["tokenizer"] = {
  code: off,
  fences: off,
  hr: off,
  table: off,
  lheading: off,
  def: off,
  html: off,
  tag: off,
  del: (src) => (src.startsWith("~~") ? false : undefined),
  url: (src) => (/^https?:\/\//i.test(src) ? false : undefined),
};

// `__text__` has always been underline here, where Markdown would make it bold.
const underline: TokenizerAndRendererExtension = {
  name: "underline",
  level: "inline",
  start: (src: string) => src.indexOf("__"),
  tokenizer(src: string) {
    const m = /^__([^\n]+?)__(?!_)/.exec(src);
    if (m) return { type: "underline", raw: m[0], tokens: this.lexer.inlineTokens(m[1]!) };
  },
  renderer(token) {
    return `<u>${this.parser.parseInline(token.tokens ?? [])}</u>`;
  },
};

const TAGS = /`[^`\n]+`|\[(reset|align=(left|center|right)|font=([^\]\n]+))\](?!\()/gi;

/** One line of an About me, where [align=…], [font=…] and [reset] style the rest of the line. */
function styledRow(md: Marked, text: string): string {
  let out = "";
  let align: string | undefined;
  let font: (typeof USERNAME_FONTS)[number] | undefined;
  let start = 0;
  const emit = (end: number) => {
    if (end === start) return;
    let html = md.parseInline(text.slice(start, end)) as string;
    if (font) {
      const style = font.family ? ` style="font-family:'${esc(font.family)}', var(--font-body, sans-serif)"` : "";
      html = `<span data-md-font="${font.id}"${style}>${html}</span>`;
    }
    if (align) html = `<span style="display:block;text-align:${align}">${html}</span>`;
    out += html;
  };
  for (const match of text.matchAll(TAGS)) {
    if (!match[1]) continue;
    const name = match[3]?.trim().toLowerCase();
    const choice = name && USERNAME_FONTS.find((entry) => entry.id === name || entry.label.toLowerCase() === name);
    if (match[3] !== undefined && !choice) continue;
    emit(match.index);
    start = match.index + match[0].length;
    if (match[1].toLowerCase() === "reset") {
      align = undefined;
      font = undefined;
    } else if (match[2]) {
      align = match[2].toLowerCase();
    } else if (choice) {
      font = choice;
    }
  }
  emit(text.length);
  return out;
}

const styled = (md: Marked, text: string) =>
  text
    .split("\n")
    .map((row) => styledRow(md, row))
    .join("<br>");

function renderer(flavor: Flavor, md: () => Marked): MarkedExtension["renderer"] {
  return {
    heading({ tokens, depth, text }) {
      const body = flavor.typography ? styled(md(), text) : this.parser.parseInline(tokens);
      return depth > 3 ? `<p>${"#".repeat(depth)} ${body}</p>` : `<h${depth + 1}>${body}</h${depth + 1}>`;
    },
    paragraph({ text }) {
      return flavor.typography ? `<p>${styled(md(), text)}</p>` : false;
    },
    listitem({ text }) {
      return flavor.typography ? `<li>${styled(md(), text)}</li>` : false;
    },
    del({ tokens }) {
      return `<s>${this.parser.parseInline(tokens)}</s>`;
    },
    link({ href, tokens, text }) {
      const label = href === text ? esc(href.replace(/^https?:\/\//, "")) : this.parser.parseInline(tokens);
      return `<a href="${esc(href)}" ${LINK}>${label}</a>`;
    },
    image({ href, text }) {
      if (!flavor.images) return `!<a href="${esc(href)}" ${LINK}>${esc(text)}</a>`;
      if (!UPLOADED.test(href)) {
        return `<span>${esc(t("common.mdUploadToDisplay", { alt: text || t("common.mdExternalImage") }))}</span>`;
      }
      return `<img src="${href}" alt="${esc(text)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" class="block max-w-full h-auto my-3">`;
    },
  };
}

const instances = new Map<string, Marked>();

function markdown(flavor: Flavor): Marked {
  const key = `${flavor.images}:${flavor.typography}`;
  let md = instances.get(key);
  if (!md) {
    md = new Marked({
      gfm: true,
      breaks: true,
      tokenizer,
      renderer: renderer(flavor, () => md!),
      extensions: [underline],
    });
    instances.set(key, md);
  }
  return md;
}

const PLAIN: Flavor = { images: false, typography: false };

function prepare(text: string, flavor: Flavor): string {
  const source = String(text || "")
    .replace(/\r\n?/g, "\n")
    .replace(/^(\s*)•\s+/gm, "$1- ");
  return flavor.typography ? source.replace(/^(#{1,3})(?=\[(?:align|font)=)/gim, "$1 ") : source;
}

let purify: ReturnType<typeof DOMPurify> | undefined;

function clean(html: string): string {
  purify ??= DOMPurify(globalThis.window);
  if (!purify.isSupported) throw new Error("Markdown needs a DOM to sanitize its HTML");
  return purify.sanitize(html, { ADD_ATTR: ["target", "loading", "decoding", "referrerpolicy"] });
}

function renderMd(text: string, flavor: Flavor = PLAIN): string {
  return clean(markdown(flavor).parse(prepare(text, flavor), { async: false }));
}

export function Markdown({
  text,
  className = "prose",
  images = false,
  typography = false,
}: {
  text: string;
  className?: string;
  images?: boolean;
  typography?: boolean;
}) {
  const html = useMemo(() => renderMd(text, { images, typography }), [images, text, typography]);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const fonts = ref.current?.querySelectorAll<HTMLElement>("[data-md-font]") ?? [];
    const stops = [...fonts].map((el) => loadFontWhenVisible(el, el.dataset.mdFont!));
    return () => stops.forEach((stop) => stop?.());
  }, [html]);
  return <div ref={ref} className={`${className} md`} dangerouslySetInnerHTML={{ __html: html }} />;
}

const lex = (text: string) => Lexer.lex(prepare(text, PLAIN), markdown(PLAIN).defaults);

const tokenText = (tok: Token): string => {
  if (tok.type === "br") return "\n";
  if (tok.type === "image") return "";
  if ("tokens" in tok && tok.tokens) return tok.tokens.map(tokenText).join("");
  return "text" in tok ? String(tok.text) : "";
};

/** The inline runs of each block in order: a paragraph or heading, each list item, each quoted paragraph. */
function runs(tokens: Token[]): Token[][] {
  return tokens.flatMap((tok): Token[][] => {
    if (tok.type === "list") return (tok as Tokens.List).items.flatMap((item) => runs(item.tokens));
    if (tok.type === "blockquote") return runs((tok as Tokens.Blockquote).tokens);
    return "tokens" in tok && tok.tokens ? [tok.tokens] : [];
  });
}

const PLAIN_CACHE_MAX = 64;
const plainCache = new Map<string, string>();

/** The text with the markup taken out, one line per block, for one-line previews and excerpts. */
export function plainMd(text: string): string {
  const source = String(text || "");
  const cached = plainCache.get(source);
  if (cached !== undefined) return cached;
  const plain = runs(lex(source))
    .map((run) => run.map(tokenText).join(""))
    .join("\n");
  if (plainCache.size >= PLAIN_CACHE_MAX) {
    const oldest = plainCache.keys().next().value;
    if (oldest !== undefined) plainCache.delete(oldest);
  }
  plainCache.set(source, plain);
  return plain;
}

const space = (): Tokens.Text => ({ type: "text", raw: " ", text: " " });

/** Keeps the first `chars` characters of text, splitting a token where the count runs out. */
function clip(list: Token[], chars: number): Token[] {
  const out: Token[] = [];
  let left = chars;
  for (const tok of list) {
    if (left <= 0) break;
    const size = tokenText(tok).length;
    if (size <= left) out.push(tok);
    else if (tok.type === "link" && tok.href === tok.text) break;
    else if ("tokens" in tok && tok.tokens) out.push({ ...tok, tokens: clip(tok.tokens, left) } as Token);
    else if ("text" in tok)
      out.push({ ...tok, raw: String(tok.text).slice(0, left), text: String(tok.text).slice(0, left) } as Token);
    left -= size;
  }
  return out;
}

/** The first `max` characters as one paragraph's worth of inline markup, cut at a word. */
export function excerptMd(text: string, max: number): { html: string; cut: boolean } {
  const list: Token[] = [];
  for (const run of runs(lex(text))) {
    if (list.length) list.push(space());
    for (const tok of run) if (tok.type !== "image") list.push(tok.type === "br" ? space() : tok);
  }
  const plain = list.map(tokenText).join("");
  const cut = plain.length > max;
  const kept = cut ? clip(list, plain.slice(0, max).replace(/\s+\S*$/, "").length) : list;
  return { html: clean(Parser.parseInline(kept, markdown(PLAIN).defaults)), cut };
}

const Editor = lazy(() => import("./md-editor"));

export function MdEditor(props: ComponentProps<typeof Editor>) {
  return (
    <Suspense fallback={<Spinner />}>
      <Editor {...props} />
    </Suspense>
  );
}
