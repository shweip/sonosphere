import "./test-markdown";
import { expect, test } from "bun:test";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { BARE_URL, excerptMd, Markdown, MdEditor, plainMd } from "./md";
import { t } from "./i18n";

function render(text: string, opts: { images?: boolean; typography?: boolean } = {}) {
  return load(renderToStaticMarkup(<Markdown text={text} {...opts} />));
}

test("About me typography supports aligned headings, font names, and resets", () => {
  const $ = render("##[align=left]Heading\n\n[align=right][font=Honeb]**Hello**[reset]Meow", {
    images: true,
    typography: true,
  });
  expect($("h3 > span").attr("style")).toContain("text-align:left");
  expect($("p > span").attr("style")).toContain("text-align:right");
  expect($("p > span > span").attr("style")).toContain("Font_HONEB___");
  expect($("p strong").text()).toBe("Hello");
  expect($("p").text()).toBe("HelloMeow");
  expect(render("[font=Unknown]Hello", { typography: true }).text().trim()).toBe("[font=Unknown]Hello");
  expect(render("[align=right]Hello").text().trim()).toBe("[align=right]Hello");
});

test("renders headings, paragraphs, quotes and lists", () => {
  const $ = render("# One\n\nTwo\nlines\n\n> quoted\n\n- one\n- two\n\n1. first\n2. second");
  expect($("h2").text()).toBe("One");
  expect($("p").first().text()).toBe("Twolines");
  expect($("p").first().find("br").length).toBe(1);
  expect($("blockquote").text().trim()).toBe("quoted");
  expect(
    $("ul li")
      .map((_, li) => $(li).text())
      .get()
  ).toEqual(["one", "two"]);
  expect(
    $("ol li")
      .map((_, li) => $(li).text())
      .get()
  ).toEqual(["first", "second"]);
});

test("maps heading levels onto h2 to h4", () => {
  const $ = render("## Two\n\n### Three");
  expect($("h3").text()).toBe("Two");
  expect($("h4").text()).toBe("Three");
  expect($("h1").length).toBe(0);
});

test("renders inline styles and safe external links", () => {
  const $ = render("**bold** *italic* __under__ ~~gone~~ `code` [link](https://example.com) https://bare.example/a.");
  expect($("strong").text()).toBe("bold");
  expect($("em").text()).toBe("italic");
  expect($("u").text()).toBe("under");
  expect($("s").text()).toBe("gone");
  expect($("code").text()).toBe("code");
  const links = $("a");
  expect(links.map((_, a) => $(a).attr("href")).get()).toEqual(["https://example.com", "https://bare.example/a"]);
  expect(links.first().attr("target")).toBe("_blank");
  expect(links.first().attr("rel")).toBe("nofollow noopener noreferrer");
  expect(links.last().text()).toBe("bare.example/a");
});

test("leaves image markup inert unless images are enabled", () => {
  const $ = render("before ![Alt](https://example.com/image.png) after");
  expect($("img").length).toBe(0);
  expect($.text()).toContain("!Alt");
  expect($("a").attr("href")).toBe("https://example.com/image.png");
});

test("renders uploaded images and warns about external ones", () => {
  const id = "a".repeat(32);
  const internal = render(`before ![Alt](/api/image/${id}) after`, { images: true });
  const image = internal("img");
  expect(image.length).toBe(1);
  expect(image.attr("src")).toBe(`/api/image/${id}`);
  expect(image.attr("alt")).toBe("Alt");
  expect(image.attr("loading")).toBe("lazy");
  expect(image.attr("decoding")).toBe("async");
  expect(image.attr("referrerpolicy")).toBe("no-referrer");
  expect(internal.text()).toContain("before");
  expect(internal.text()).toContain("after");

  const external = render("![Remote](https://example.com/image.png)", { images: true });
  expect(external("img").length).toBe(0);
  expect(external.text().trim()).toBe(t("common.mdUploadToDisplay", { alt: "Remote" }));
});

test("renders normal markdown alongside image parts", () => {
  const $ = render("**bold** and ![Alt](/api/image/0123456789abcdef0123456789abcdef)", { images: true });
  expect($("strong").text()).toBe("bold");
  expect($("img").length).toBe(1);
});

test("keeps the syntax it has always had, and shows look-alikes as typed", () => {
  const $ = render(
    "• dot\n• list\n\n#### four\n\n<b>tag</b> ~one~ www.example.com\n\n| a | b |\n|---|---|\n\n    indented\n\n[1]: https://example.com"
  );
  expect(
    $("ul li")
      .map((_, li) => $(li).text())
      .get()
  ).toEqual(["dot", "list"]);
  expect($("h2, h3, h4, h5, b, s, table, pre, hr").length).toBe(0);
  expect($.text()).toContain("#### four");
  expect($.text()).toContain("<b>tag</b> ~one~ www.example.com");
  expect($.text()).toContain("| a | b |");
  expect($.text()).toContain("[1]: example.com");
  expect($("a").length).toBe(1);
});

test("strips unsafe links and attributes", () => {
  const $ = render("[x](javascript:alert(1)) [y](https://ok.example)");
  expect($("a").first().attr("href")).toBeUndefined();
  expect($("a").last().attr("href")).toBe("https://ok.example");
  expect($("script, [onerror]").length).toBe(0);
});

test("plainMd removes markup for previews", () => {
  expect(plainMd("Hello **world** and `code`")).toBe("Hello world and code");
  expect(plainMd("[Link](https://example.com) https://bare.example")).toBe("Link https://bare.example");
  expect(plainMd("# Heading\n> quote\n- item\n\nParagraph")).toBe("Heading\nquote\nitem\nParagraph");
  expect(plainMd("**unclosed")).toBe("**unclosed");
  expect(plainMd("")).toBe("");
  expect(plainMd(undefined as never)).toBe("");
});

test("excerptMd keeps inline styles and joins lines into one paragraph", () => {
  const { html, cut } = excerptMd(
    "**DONDA**, founded by **Ye**.\n\n# History\n- *Named* after [Donda](https://example.com)",
    200
  );
  const $ = load(`<p>${html}</p>`);
  expect(cut).toBe(false);
  expect(
    $("strong")
      .map((_, el) => $(el).text())
      .get()
  ).toEqual(["DONDA", "Ye"]);
  expect($("em").text()).toBe("Named");
  expect($("a").attr("href")).toBe("https://example.com");
  expect($("p").text()).toBe("DONDA, founded by Ye. History Named after Donda");
  expect($("h2, ul").length).toBe(0);
});

test("excerptMd cuts at a word, even inside a styled run", () => {
  const { html, cut } = excerptMd("Intro **bold words that run on** after", 18);
  const $ = load(`<p>${html}</p>`);
  expect(cut).toBe(true);
  expect($("p").text()).toBe("Intro bold words");
  expect($("strong").text()).toBe("bold words");
});

test("plainMd is stable across repeated calls", () => {
  const text = "**bold** [link](https://example.com)";
  expect(plainMd(text)).toBe(plainMd(text));
});

test("re-exports the bare URL matcher used by the editor", () => {
  expect(BARE_URL.test("https://example.com")).toBe(true);
  expect(MdEditor).toBeTypeOf("function");
});
