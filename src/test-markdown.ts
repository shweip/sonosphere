import { mock } from "bun:test";
import createDOMPurify from "dompurify";
import { JSDOM } from "jsdom";

// Markdown is sanitized with DOMPurify, which needs a window. Tests have none, so it gets jsdom's without making
// `window` global for the code under test. Built before mocking: the mock replaces the imported binding too.
const purify = createDOMPurify(new JSDOM("").window as never);
mock.module("dompurify", () => ({ default: () => purify }));
