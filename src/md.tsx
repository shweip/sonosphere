import { lazy, Suspense, useMemo, type ComponentProps, type ReactNode } from "react";
import { t } from "./i18n";
import { Spinner } from "./icons";
import { inline, line, type Inline } from "./md-parse";
import { USERNAME_FONTS } from "../shared/username-fonts";
import { ProfileFontText } from "./ui/username";
export { BARE_URL } from "./md-parse";

function nodes(list: Inline[], key = ""): ReactNode[] {
  return list.map((n, i) => {
    const k = key + i;
    switch (n.t) {
      case "text":
        return n.s;
      case "code":
        return <code key={k}>{n.s}</code>;
      case "b":
        return <strong key={k}>{nodes(n.kids, k)}</strong>;
      case "i":
        return <em key={k}>{nodes(n.kids, k)}</em>;
      case "u":
        return <u key={k}>{nodes(n.kids, k)}</u>;
      case "s":
        return <s key={k}>{nodes(n.kids, k)}</s>;
      case "link":
        return (
          <a key={k} href={n.url} target="_blank" rel="nofollow noopener noreferrer">
            {nodes(n.kids, k)}
          </a>
        );
      case "auto":
        return (
          <a key={k} href={n.url} target="_blank" rel="nofollow noopener noreferrer">
            {n.url.replace(/^https?:\/\//, "")}
          </a>
        );
    }
  });
}

function styledLine(text: string, key: string, typography: boolean) {
  if (!typography) return nodes(inline(text), key);
  const out: ReactNode[] = [];
  let align: "left" | "center" | "right" | undefined;
  let font: string | undefined;
  let start = 0;
  const emit = (end: number) => {
    if (end === start) return;
    const id = `${key}-${start}`;
    const content = nodes(inline(text.slice(start, end)), id);
    const styled = font ? (
      <ProfileFontText key={id} font={font}>
        {content}
      </ProfileFontText>
    ) : (
      content
    );
    if (align)
      out.push(
        <span key={id} style={{ display: "block", textAlign: align }}>
          {styled}
        </span>
      );
    else if (font) out.push(styled);
    else out.push(...content);
  };
  for (const match of text.matchAll(/`[^`\n]+`|\[(reset|align=(left|center|right)|font=([^\]\n]+))\](?!\()/gi)) {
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
      align = match[2].toLowerCase() as typeof align;
    } else if (choice) {
      font = choice.id;
    }
  }
  emit(text.length);
  return out;
}

const breaks = (rows: string[], key: string, typography: boolean) =>
  rows.flatMap((r, i) => {
    const row = styledLine(r, `${key}-${i}-`, typography);
    return i ? [<br key={`${key}b${i}`} />, ...row] : row;
  });

function blocks(text: string, typography: boolean): ReactNode[] {
  const lines = String(text || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((row) => line(typography ? row.replace(/^(#{1,3})(?=\[(?:align|font)=)/i, "$1 ") : row));
  const out: ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    const k = "l" + i;
    if (l.kind === "blank") {
      i++;
      continue;
    }
    if (l.kind === "h") {
      const H = (["h2", "h3", "h4"] as const)[l.level - 1];
      out.push(<H key={k}>{styledLine(l.text, k, typography)}</H>);
      i++;
      continue;
    }
    const kind = l.kind;
    const run: string[] = [];
    while (i < lines.length) {
      const c = lines[i];
      if (c.kind !== kind || !("text" in c)) break;
      run.push(c.text);
      i++;
    }
    if (kind === "p") {
      out.push(<p key={k}>{breaks(run, k, typography)}</p>);
    } else if (kind === "quote") {
      out.push(<blockquote key={k}>{breaks(run, k, typography)}</blockquote>);
    } else {
      const L = kind === "ul" ? "ul" : "ol";
      out.push(
        <L key={k}>
          {run.map((r, j) => (
            <li key={j}>{styledLine(r, `${k}-${j}-`, typography)}</li>
          ))}
        </L>
      );
    }
  }
  return out;
}

type Parsed = { parts: string[] } | { body: ReactNode[] };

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
  const parsed: Parsed = useMemo(
    () =>
      images
        ? { parts: text.split(/(!\[[^\]\n]*\]\((?:https?:\/\/[^\s)]+|\/api\/image\/[a-f0-9]{32})\))/g) }
        : { body: blocks(text, typography) },
    [images, text, typography]
  );
  if ("parts" in parsed) {
    return (
      <div className={className}>
        {parsed.parts.map((part, index) => {
          if (!part) return null;
          const image = /^!\[([^\]\n]*)\]\(([^\s)]+)\)$/.exec(part);
          if (image && !/^\/api\/image\/[a-f0-9]{32}$/.test(image[2]!))
            return (
              <span key={index}>{t("common.mdUploadToDisplay", { alt: image[1] || t("common.mdExternalImage") })}</span>
            );
          return image ? (
            <img
              key={index}
              src={image[2]}
              alt={image[1]}
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              className="block max-w-full h-auto my-3"
            />
          ) : (
            <Markdown key={index} text={part} className="md" typography={typography} />
          );
        })}
      </div>
    );
  }
  return <div className={`${className} md`}>{parsed.body}</div>;
}

const PLAIN_CACHE_MAX = 64;
const plainCache = new Map<string, string>();

/** The text with the markup taken out, for one-line previews and excerpts. */
export function plainMd(text: string): string {
  const source = String(text || "");
  const cached = plainCache.get(source);
  if (cached !== undefined) return cached;
  const flat = (list: Inline[]): string =>
    list
      .map((n) => {
        if (n.t === "text" || n.t === "code") return n.s;
        if (n.t === "auto") return n.url;
        return flat(n.kids);
      })
      .join("");
  const plain = source
    .split("\n")
    .map((s) => {
      const l = line(s);
      return l.kind === "blank" ? "" : flat(inline(l.text));
    })
    .join("\n");
  if (plainCache.size >= PLAIN_CACHE_MAX) {
    const oldest = plainCache.keys().next().value;
    if (oldest !== undefined) plainCache.delete(oldest);
  }
  plainCache.set(source, plain);
  return plain;
}

const inlineText = (n: Inline): string =>
  n.t === "text" || n.t === "code" ? n.s : n.t === "auto" ? n.url : n.kids.map(inlineText).join("");

/** Keeps the first `chars` characters of text, splitting a node where the count runs out. */
function clip(list: Inline[], chars: number): Inline[] {
  const out: Inline[] = [];
  let left = chars;
  for (const n of list) {
    if (left <= 0) break;
    const size = inlineText(n).length;
    if (size <= left) out.push(n);
    else if (n.t === "text" || n.t === "code") out.push({ ...n, s: n.s.slice(0, left) });
    else if (n.t !== "auto") out.push({ ...n, kids: clip(n.kids, left) });
    left -= size;
  }
  return out;
}

/** The first `max` characters as one paragraph's worth of inline markup, cut at a word. */
export function excerptMd(text: string, max: number): { body: ReactNode[]; cut: boolean } {
  const list: Inline[] = [];
  for (const l of String(text || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map(line)) {
    if (l.kind === "blank") continue;
    if (list.length) list.push({ t: "text", s: " " });
    list.push(...inline(l.text));
  }
  const plain = list.map(inlineText).join("");
  if (plain.length <= max) return { body: nodes(list), cut: false };
  return { body: nodes(clip(list, plain.slice(0, max).replace(/\s+\S*$/, "").length)), cut: true };
}

const Editor = lazy(() => import("./md-editor"));

export function MdEditor(props: ComponentProps<typeof Editor>) {
  return (
    <Suspense fallback={<Spinner />}>
      <Editor {...props} />
    </Suspense>
  );
}
