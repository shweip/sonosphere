import { Suspense, useEffect, useImperativeHandle, useRef, useState, type ComponentProps } from "react";
import { pixelCollection } from "../../shared/pixel-cosmetics";
import { PixelSprite } from "./pixel-sprite";
import { USERNAME_FONTS, type UserAppearance } from "../../shared/username-fonts";
import { useApi, useAuth } from "../lib";

type NamedUser = UserAppearance & { username: string | null };

const GLYPHS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#$%&@?";

const visibleNames = new Map<Element, () => void>();
let fontObserver: IntersectionObserver | undefined;

function whenNameVisible(element: Element, load: () => void) {
  if (typeof IntersectionObserver === "undefined") {
    load();
    return;
  }
  fontObserver ??= new IntersectionObserver((entries, observer) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      observer.unobserve(target);
      visibleNames.get(target)?.();
      visibleNames.delete(target);
    }
  });
  visibleNames.set(element, load);
  const observer = fontObserver;
  observer.observe(element);
  return () => {
    observer.unobserve(element);
    visibleNames.delete(element);
  };
}

function registerFont(selected: (typeof USERNAME_FONTS)[number]) {
  const id = `username-font-${selected.id}`;
  if (document.getElementById(id)) return;
  const url = "url" in selected ? selected.url : `https://cdn.fonts.coollabs.io/${selected.id}/normal/400-latin.woff2`;
  const format = "format" in selected ? selected.format : "woff2";
  const style = document.createElement("style");
  style.id = id;
  style.textContent = `@font-face{font-family:'${selected.family}';src:url('${url}') format('${format}');font-display:swap}`;
  document.head.append(style);
}

/** Loads a profile font once `element` scrolls into view; returns the cleanup. */
export function loadFontWhenVisible(element: Element, font: string) {
  const selected = USERNAME_FONTS.find((entry) => entry.id === font);
  if (selected?.family) return whenNameVisible(element, () => registerFont(selected));
}

function scrambled(text: string) {
  let changed = 0;
  return Array.from(text)
    .map((char, i) => {
      if (changed >= 2 || i % 3 !== 1 || !/[a-z0-9]/i.test(char)) return char;
      changed += 1;
      return GLYPHS[(char.charCodeAt(0) + i * 7) % GLYPHS.length];
    })
    .join("");
}

function ResolvedUsername({ name }: { name: string }) {
  const appearance = useApi<UserAppearance>(`/user/appearance?name=${encodeURIComponent(name)}`);
  return <Username user={{ username: name, ...appearance.data }} font={appearance.data?.usernameFont ?? "default"} />;
}

export function Username({
  user,
  name,
  font,
  style,
  ref,
  ...props
}: Omit<ComponentProps<"span">, "children"> & {
  user?: NamedUser;
  name?: string | null;
  font?: string | null;
}) {
  const text = name ?? user?.username;
  const { me } = useAuth();
  const known = font ?? user?.usernameFont ?? (text === me?.username ? me?.usernameFont : undefined);
  const resolve = text && (known === undefined || (font === undefined && user?.cosmetics === undefined));
  const selected = resolve ? undefined : USERNAME_FONTS.find((entry) => entry.id === known);
  const family = selected?.family;
  const target = useRef<HTMLSpanElement>(null);
  useImperativeHandle(ref, () => target.current!, []);
  const [activeFamily, setActiveFamily] = useState<string>();
  useEffect(() => {
    if (!family || !selected || !target.current) return;
    return whenNameVisible(target.current, () => {
      registerFont(selected);
      setActiveFamily(family);
    });
  }, [family, selected]);
  const nameEffect = user?.cosmetics?.find((c) => c.slot === "name_fx");
  const pixel = nameEffect && pixelCollection(nameEffect.id);
  return (
    <span
      {...props}
      ref={target}
      data-name-fx={nameEffect?.id.replace("name.", "")}
      data-name-palette={nameEffect?.options.color}
      style={
        family && family === activeFamily
          ? { fontSizeAdjust: "from-font", ...style, fontFamily: `"${family}", var(--font-body, sans-serif)` }
          : style
      }
    >
      {resolve ? (
        <Suspense fallback={text}>
          <ResolvedUsername name={text} />
        </Suspense>
      ) : pixel && text ? (
        <>
          {Array.from(text).map((letter, index) => (
            <span
              className="cos-pixel-letter"
              key={index}
              style={{ "--letter": index % 14 } as import("react").CSSProperties}
            >
              <span>{letter}</span>
              <i aria-hidden="true" />
            </span>
          ))}
          <span className="cos-pixel-name">
            <PixelSprite art={pixel} part="name" />
          </span>
        </>
      ) : (nameEffect?.id === "name.bounce" ||
          nameEffect?.id === "name.cascade" ||
          nameEffect?.id === "name.marquee") &&
        text ? (
        <>
          {Array.from(text).map((letter, i) => (
            <span key={i} style={{ "--letter": i } as import("react").CSSProperties}>
              {letter}
            </span>
          ))}
        </>
      ) : nameEffect?.id === "name.decrypt" && text ? (
        <>
          <span className="cos-decrypt-real">{text}</span>
          <span className="cos-decrypt-scramble" aria-hidden="true">
            {scrambled(text)}
          </span>
        </>
      ) : nameEffect?.id === "name.eq" ? (
        <>
          {text}
          <span className="cos-eq" aria-hidden="true">
            {[0, 1, 2, 3, 4, 5, 6, 7].map((bar) => (
              <i key={bar} style={{ "--bar-index": bar } as import("react").CSSProperties} />
            ))}
          </span>
        </>
      ) : (
        text
      )}
      {text && ["name.sparkle", "name.frost", "name.fire"].includes(nameEffect?.id ?? "") && (
        <span className="cos-name-particles" aria-hidden="true">
          {Array.from({ length: 9 }, (_, i) => (
            <i key={i} style={{ "--particle": i } as import("react").CSSProperties} />
          ))}
        </span>
      )}
    </span>
  );
}
