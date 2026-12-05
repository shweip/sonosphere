import "../test-i18n";
import { afterAll, afterEach, expect, jest, mock, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import * as lib from "../lib";
import type { Me } from "../../shared/auth";
import type { DmEvent, DmUser } from "../../shared/dm";
import type { LiveEvent } from "../lib";
import type { Notification, NotificationEvent } from "../../shared/notifications";
import { setupDom, teardownDom } from "./test-dom";

let live: ((event: LiveEvent) => void) | null = null;
const request = mock(async (_path: string, _options: unknown) => ({ ok: true }));

mock.module("../lib", () => ({
  ...lib,
  api: request,
  useApi: () => ({ data: null, error: null, loading: false, reload: () => {}, setData: () => {} }),
  useLive: (fn: (event: LiveEvent) => void) => {
    live = fn;
  },
}));

const { Hud } = await import("./hud");
const { useReportScrobbleReceipt } = await import("./scrobble-receipt");

function ReportReceipt() {
  const report = useReportScrobbleReceipt();
  return (
    <button
      type="button"
      onClick={() => report({ deleted: 8, receipt: { id: "receipt", expiresAt: Date.now() + 60000, removed: 8 } })}
    >
      Report receipt
    </button>
  );
}

const viewer = {
  id: 1,
  username: "viewer",
  notifyPopups: true,
  image: null,
  cosmetics: [],
  usernameFont: "default",
} as unknown as Me;

const bob: DmUser = {
  id: 2,
  username: "bob",
  realname: "Bob",
  image: null,
  cosmetics: [],
  usernameFont: "default",
};

const thread = {
  id: 9,
  user: bob,
  status: "active" as const,
  incoming: false,
  last: null,
  at: 0,
  unread: 0,
  seen: 0,
  left: null,
};

const message = (id: number, from = bob.id, body = "hello") => ({
  id,
  from,
  body,
  at: 1700000000,
  deleted: false,
  reactions: [],
});

const notification = (overrides: Partial<Notification> = {}): Notification => ({
  id: 5,
  type: "follow",
  data: {},
  read: false,
  createdAt: 1700000000,
  actor: bob,
  ...overrides,
});

let root: Root | null = null;

async function mount({ me = viewer, path = "/home" } = {}) {
  const { document } = setupDom();
  root = createRoot(document.getElementById("root")!);
  await act(async () =>
    root!.render(
      <lib.AuthContext.Provider value={{ me, setMe: mock(), refresh: mock() }}>
        <MemoryRouter initialEntries={[path]}>
          <Hud />
          <ReportReceipt />
        </MemoryRouter>
      </lib.AuthContext.Provider>
    )
  );
  return { document };
}

async function fire(event: LiveEvent) {
  await act(async () => live?.(event));
}

async function click(element: Element) {
  await act(async () => element.dispatchEvent(new Event("click", { bubbles: true })));
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  live = null;
});

afterAll(() => mock.restore());
afterAll(teardownDom);

test("a bulk receipt is visible with notification popups off and can be undone", async () => {
  const { document } = await mount({ me: { ...viewer, notifyPopups: false } });
  await click(document.querySelector("#root > button")!);
  expect(document.querySelector(".hud-body")?.textContent).toBe("Scrobbles deleted: 8");
  await click(document.querySelector(".hud button")!);
  expect(request).toHaveBeenCalledWith("/scrobbles/undo", { body: { id: "receipt" } });
  expect(document.querySelector(".hud-body")?.textContent).toBe("Scrobble change undone");
  expect(document.querySelector(".hud button")).toBeNull();
});

test("adds a notification popup only for the inbox-visible, signed-in viewer", async () => {
  let page = await mount({ me: { ...viewer, notifyPopups: false } as Me });
  await fire({ t: "notification", notification: notification(), unread: 1 } as NotificationEvent);
  expect(page.document.querySelector(".hud")).toBeNull();
  await act(async () => root?.unmount());
  root = null;

  page = await mount({ path: "/inbox" });
  await fire({ t: "notification", notification: notification(), unread: 1 } as NotificationEvent);
  expect(page.document.querySelector(".hud")).toBeNull();
  await act(async () => root?.unmount());
  root = null;

  page = await mount();
  await fire({
    t: "notification",
    notification: notification({ actor: { ...bob, username: null } }),
    unread: 1,
  } as NotificationEvent);
  expect(page.document.querySelector(".hud")).toBeNull();
  await fire({ t: "notification", notification: notification(), unread: 1 } as NotificationEvent);

  const items = page.document.querySelectorAll(".hud-item");
  expect(items.length).toBe(1);
  expect(items[0].textContent).toContain("bob started following you.");
  expect(page.document.querySelector<HTMLAnchorElement>(".hud-body a")?.getAttribute("href")).toBe("/user/bob");
  expect(page.document.querySelector<HTMLButtonElement>(".hud-x")?.getAttribute("aria-label")).toBe("Dismiss");
});

test("a popup stays open while either hovered or keyboard-focused", async () => {
  const { document } = await mount();
  jest.useFakeTimers();
  try {
    await fire({ t: "notification", notification: notification(), unread: 1 });
    const dismiss = document.querySelector<HTMLButtonElement>(".hud-x")!;
    const event = (type: string) => dismiss.dispatchEvent(new Event(type, { bubbles: true }));
    const expire = () => act(async () => jest.advanceTimersByTime(6100));

    await act(async () => {
      event("mouseover");
      event("focusin");
      event("mouseout");
    });
    await expire();
    expect(dismiss.isConnected).toBe(true);

    await act(async () => {
      event("mouseover");
      event("focusout");
    });
    await expire();
    expect(dismiss.isConnected).toBe(true);

    await act(async () => {
      event("mouseout");
    });
    await expire();
    expect(dismiss.isConnected).toBe(false);
  } finally {
    jest.useRealTimers();
  }
});

test("direct messages link to the thread and ignore the viewer's own messages", async () => {
  const { document } = await mount();
  await fire({
    t: "dm",
    thread,
    message: message(7),
    counts: { unread: 1, requests: 0 },
  } as unknown as DmEvent);
  const item = document.querySelector(".hud-item");
  expect(item?.textContent).toContain("bob");
  expect(item?.textContent).toContain("hello");
  expect(document.querySelector<HTMLAnchorElement>("a.hud-body")?.getAttribute("href")).toBe("/messages/9");

  await fire({
    t: "dm",
    thread,
    message: message(8, viewer.id),
    counts: { unread: 1, requests: 0 },
  } as unknown as DmEvent);
  expect(document.querySelectorAll(".hud-item").length).toBe(1);

  await click(document.querySelector(".hud-x")!);
  expect(document.querySelectorAll(".hud-item").length).toBe(0);
});

test("group messages need a toast payload and name the group", async () => {
  const { document } = await mount();
  await fire({
    t: "dm-group",
    groupId: 4,
    message: { ...message(1), name: "Studio", event: null },
    counts: { unread: 1, requests: 0 },
    unread: 1,
  } as unknown as DmEvent);
  expect(document.querySelectorAll(".hud-item").length).toBe(0);

  await fire({
    t: "dm-group",
    groupId: 4,
    message: { ...message(2), name: "Studio", event: null },
    counts: { unread: 1, requests: 0 },
    unread: 1,
    toast: { from: bob, name: "Studio" },
  } as unknown as DmEvent);
  const item = document.querySelector(".hud-item");
  expect(item?.textContent).toContain("bob in Studio");
  expect(item?.textContent).toContain("hello");
  expect(document.querySelector<HTMLAnchorElement>("a.hud-body")?.getAttribute("href")).toBe("/messages/g/4");

  await fire({
    t: "dm-group",
    groupId: 4,
    message: { ...message(3), name: "Studio", event: "join" },
    counts: { unread: 1, requests: 0 },
    unread: 1,
    toast: { from: bob, name: "Studio" },
  } as unknown as DmEvent);
  expect(document.querySelectorAll(".hud-item").length).toBe(1);
});

test("omits a thread that is already open", async () => {
  const { document } = await mount({ path: "/messages/9" });
  await fire({
    t: "dm",
    thread,
    message: message(1),
    counts: { unread: 1, requests: 0 },
  } as unknown as DmEvent);
  expect(document.querySelectorAll(".hud-item").length).toBe(0);
});

test("keeps the newest three popups", async () => {
  const { document } = await mount();
  for (let id = 1; id <= 5; id += 1) {
    await fire({
      t: "dm",
      thread,
      message: message(id, bob.id, `hello ${id}`),
      counts: { unread: id, requests: 0 },
    } as unknown as DmEvent);
  }
  const items = [...document.querySelectorAll(".hud-item")];
  expect(items.length).toBe(3);
  expect(items[0].textContent).toContain("hello 3");
  expect(items[2].textContent).toContain("hello 5");
});
