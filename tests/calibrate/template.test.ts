import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { renderBlindRankingHtml } from "../../src/calibrate/template.js";
import type { CalibrateRatingsFile } from "../../src/types.js";

const items = [
  { id: "item-42-1", codeHtml: '<span class="tok-keyword">return</span> 1;\n', lineCount: 2, startLine: 7 },
  { id: "item-42-2", codeHtml: '<span class="tok-comment">// second</span>', lineCount: 1, startLine: 17 },
];

type EventData = {
  key?: string;
  newValue?: string | null;
  target?: QuizElement;
  ctrlKey?: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  preventDefault?: () => void;
};

class QuizElement {
  attributes = new Map<string, string>();
  listeners = new Map<string, (event: EventData) => void>();
  textContent = "";
  innerHTML = "";
  value = "";
  dataset: Record<string, string> = {};

  constructor(readonly tag = "", public hidden = false) {}

  addEventListener(type: string, listener: (event: EventData) => void) {
    this.listeners.set(type, listener);
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  dispatch(type: string, event: EventData = {}) {
    this.listeners.get(type)?.(event);
  }

  matches(selector: string) {
    return selector.split(", ").includes(this.tag);
  }
}

function getRoundData(html: string) {
  return html.match(/<script id="round-data" type="application\/json">([\s\S]*?)<\/script>/)?.[1];
}

function openQuiz(html: string, saved = new Map<string, string>(), storageDenial?: "access" | "write") {
  const elements = new Map(
    Array.from(html.matchAll(/<([a-z]+)\b[^>]* id="([^"]+)"([^>]*)>/g), ([, tag, id, attributes]) => [
      id, new QuizElement(tag, /(?:^|\s)hidden(?:\s|$)/.test(attributes)),
    ]),
  );
  function get(id: string) {
    const element = elements.get(id);
    if (!element) throw new Error("Element missing from quiz HTML: " + id);
    return element;
  }
  get("round-data").textContent = getRoundData(html) ?? "";
  const root = new QuizElement("html");
  const window = new QuizElement();
  const downloads: { filename: string; blob: Blob }[] = [];
  const urls = new Map<string, Blob>();
  const timers: (() => void)[] = [];
  const document = {
    getElementById: get,
    documentElement: root,
    body: { append() {} },
    createElement(tag: string) {
      if (tag !== "a") throw new Error("Unexpected element: " + tag);
      return {
        href: "",
        download: "",
        click() {
          const blob = urls.get(this.href);
          if (!blob) throw new Error("Missing blob for download");
          downloads.push({ filename: this.download, blob });
        },
        remove() {},
      };
    },
  };
  const context = {
    document,
    window,
    Blob,
    URL: {
      createObjectURL(blob: Blob) {
        const url = "blob:ratings";
        urls.set(url, blob);
        return url;
      },
      revokeObjectURL(url: string) { urls.delete(url); },
    },
    setTimeout(callback: () => void) { timers.push(callback); },
    get localStorage() {
      if (storageDenial === "access") throw new Error("Storage denied for file URL");
      return {
        getItem: (key: string) => saved.get(key) ?? null,
        setItem(key: string, value: string) {
          if (storageDenial === "write") throw new Error("Storage write denied");
          saved.set(key, value);
        },
        removeItem: (key: string) => saved.delete(key),
      };
    },
  };
  for (const [, script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    runInNewContext(script, context);
  }

  return {
    get,
    root,
    window,
    click: (id: string) => get(id).dispatch("click"),
    key(key: string, target = "rate-1", fields: EventData = {}) {
      const event = {
        key,
        target: get(target),
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        ...fields,
      };
      get("controls").dispatch("keydown", event);
      return event.defaultPrevented;
    },
    async download() {
      get("download").dispatch("click");
      for (const timer of timers.splice(0)) timer();
      expect(urls.size).toBe(0);
      const result = downloads.pop();
      if (!result) return undefined;
      expect(result.filename).toBe("ratings.json");
      expect(result.blob.type.split(";", 1)[0]).toBe("application/json");
      const file: CalibrateRatingsFile = JSON.parse(await result.blob.text());
      return file;
    },
  };
}

describe("renderBlindRankingHtml", () => {
  it("projects the quiz fields, escapes the title and protects the JSON script boundary", () => {
    const hostileText = '</ScRiPt><script src="outside.js">';
    const item = {
      ...items[0],
      id: "item-" + hostileText,
      codeHtml: '<span class="tok-string">&lt;/script&gt;&amp;</span>',
      name: "SECRET_UNIT",
      path: "SECRET_PATH",
      bucket: "SECRET_BUCKET",
      score: "SECRET_SCORE",
      rawComplexity: "SECRET_COMPLEXITY",
    };
    const meta = { title: "Round <1> & " + hostileText, roundId: hostileText, root: "SECRET_ROOT" };
    const html = renderBlindRankingHtml([item], meta);
    expect(html).toContain("<title>Round &lt;1&gt; &amp;");
    expect(html).not.toContain(hostileText);
    expect(html).not.toContain("SECRET_");
    expect(html).not.toMatch(/<(?:link|script)\b[^>]*\b(?:src|href)=/i);
    expect(JSON.parse(getRoundData(html) ?? "")).toEqual({
      roundId: meta.roundId,
      items: [{ id: item.id, codeHtml: item.codeHtml, lineCount: item.lineCount, startLine: item.startLine }],
    });
    expect(openQuiz(html).get("source").innerHTML).toBe(item.codeHtml);
  });

  it("rates, revises and navigates via scoped shortcuts and visible controls", async () => {
    const quiz = openQuiz(renderBlindRankingHtml(items, { roundId: "round-a" }));
    expect(quiz.get("quiz").hidden).toBe(false);
    expect(quiz.get("progress-text").textContent).toBe("Snippet 1 of 2 · 0 rated");
    expect(quiz.get("line-numbers").textContent).toBe("7\n8");
    expect(quiz.get("previous").attributes.get("aria-disabled")).toBe("true");
    expect(await quiz.download()).toBeUndefined();
    expect(quiz.key("4", "rate-1", { ctrlKey: true })).toBe(false);
    expect(quiz.key("3", "rater")).toBe(false);
    expect(quiz.key("5", "rate-1", { repeat: true })).toBe(false);
    quiz.get("rater").dispatch("keydown", { key: "2" });
    expect(quiz.get("progress-text").textContent).toBe("Snippet 1 of 2 · 0 rated");
    expect(quiz.key("3")).toBe(true);
    expect(quiz.get("rate-3").attributes.get("aria-pressed")).toBe("true");
    expect(quiz.key("ArrowRight")).toBe(true);
    expect(quiz.get("source").innerHTML).toBe(items[1].codeHtml);
    expect(quiz.get("next").attributes.get("aria-disabled")).toBe("true");
    quiz.click("next");
    expect(quiz.get("line-numbers").textContent).toBe("17");
    quiz.click("rate-5");
    expect(quiz.key("k")).toBe(true);
    expect(quiz.get("rate-3").attributes.get("aria-pressed")).toBe("true");
    quiz.click("rate-1");
    expect(quiz.get("rate-3").attributes.get("aria-pressed")).toBe("false");
    expect(quiz.key("j")).toBe(true);
    expect(quiz.get("progress-text").textContent).toBe("Snippet 2 of 2 · 2 rated");
    quiz.get("rater").value = "  Reviewer  ";
    quiz.get("rater").dispatch("input");
    expect(await quiz.download()).toEqual({
      schemaVersion: 1,
      rater: "Reviewer",
      ratings: [{ id: items[0].id, rating: 1 }, { id: items[1].id, rating: 5 }],
    } satisfies CalibrateRatingsFile);
  });

  it("resumes at the first unrated snippet and isolates ratings and rater names by round", async () => {
    const storage = new Map<string, string>();
    const html = renderBlindRankingHtml(items, { roundId: "round-a" });
    const quiz = openQuiz(html, storage);
    quiz.get("rater").value = "A";
    quiz.get("rater").dispatch("input");
    quiz.click("rate-2");

    const otherRound = openQuiz(renderBlindRankingHtml(items, { roundId: "round-b" }), storage);
    expect(otherRound.get("progress-text").textContent).toBe("Snippet 1 of 2 · 0 rated");
    expect(otherRound.get("rater").value).toBe("");
    otherRound.click("rate-5");

    const resumed = openQuiz(html, storage);
    expect(resumed.get("progress-text").textContent).toBe("Snippet 2 of 2 · 1 rated");
    expect(resumed.get("rate-2").attributes.get("aria-pressed")).toBe("false");
    expect(resumed.get("rater").value).toBe("A");
    expect(await resumed.download()).toEqual({
      schemaVersion: 1,
      rater: "A",
      ratings: [{ id: items[0].id, rating: 2 }],
    } satisfies CalibrateRatingsFile);
  });

  it("ignores malformed or out-of-round saved ratings", async () => {
    const html = renderBlindRankingHtml(items, { roundId: "round-a" });
    const key = "crapload:quiz:ratings:round-a";
    const storage = new Map([[key, "{ broken"]]);
    expect(openQuiz(html, storage).get("progress-text").textContent).toBe("Snippet 1 of 2 · 0 rated");
    storage.set(key, JSON.stringify({
      schemaVersion: 1,
      rater: 42,
      ratings: [null, { id: "unknown", rating: 1 }, { id: items[0].id, rating: "5" }, { id: items[1].id, rating: 6 }],
    }));
    const quiz = openQuiz(html, storage);
    expect(quiz.get("progress-text").textContent).toBe("Snippet 1 of 2 · 0 rated");
    expect(quiz.get("rater").value).toBe("");
    expect(await quiz.download()).toBeUndefined();
  });

  it.each(["access", "write"] as const)("supports rating, export and theme changes when storage denies %s", async (denial) => {
    const quiz = openQuiz(renderBlindRankingHtml(items, { roundId: "round-a" }), new Map(), denial);
    quiz.get("theme").value = "dark";
    quiz.get("theme").dispatch("change");
    expect(quiz.root.dataset.theme).toBe("dark");
    quiz.click("rate-4");
    expect(quiz.get("storage-status").textContent).toContain("Download your ratings");
    expect(await quiz.download()).toEqual({
      schemaVersion: 1,
      ratings: [{ id: items[0].id, rating: 4 }],
    } satisfies CalibrateRatingsFile);
  });

  it("follows the system by default and restores or clears a manual theme", () => {
    const html = renderBlindRankingHtml(items, { roundId: "round-a" });
    const storage = new Map<string, string>();
    const quiz = openQuiz(html, storage);
    expect(quiz.get("theme").value).toBe("system");
    expect(html).toContain("@media (prefers-color-scheme: dark)");
    quiz.get("theme").value = "light";
    quiz.get("theme").dispatch("change");
    const reopened = openQuiz(html, storage);
    expect(reopened.root.dataset.theme).toBe("light");
    reopened.get("theme").value = "system";
    reopened.get("theme").dispatch("change");
    expect(reopened.root.dataset.theme).toBeUndefined();
    expect(openQuiz(html, storage).get("theme").value).toBe("system");
  });

  it("shows a message for an empty round", () => {
    const quiz = openQuiz(renderBlindRankingHtml([], { roundId: "empty" }));
    expect(quiz.get("quiz").hidden).toBe(true);
    expect(quiz.get("progress-text").textContent).toBe("No snippets to rate.");
  });
});
