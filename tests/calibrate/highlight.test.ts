import { describe, expect, it } from "vitest";
import { highlightClassMemberToHtml, highlightTypeScriptToHtml } from "../../src/calibrate/highlight.js";

const decoded: Record<string, string> = {
  "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#13;": "\r",
};

function textOf(html: string): string {
  return html.replace(/<[^>]*>/g, "").replace(/&[^;]+;/g, (entity) => decoded[entity] ?? entity);
}

describe("highlightTypeScriptToHtml", () => {
  it("highlights comments, class members, generics, and literal expressions", () => {
    const source = [
      "/** Formatter for boxed values. */",
      "class Box<T extends model.Item> {",
      "  // Keep the fallback short.",
      "  public render(value: T): string { return `${value.count + 10} items`; }",
      "}",
    ].join("\n");
    const html = highlightTypeScriptToHtml(source);
    expect(textOf(html)).toBe(source);
    expect(html).toContain('<span class="tok-comment">/** Formatter for boxed values. */</span>');
    expect(html).toContain('<span class="tok-comment">// Keep the fallback short.</span>');
    expect(html).toContain('<span class="tok-keyword">class</span>');
    expect(html).toContain('<span class="tok-keyword">public</span>');
    expect(html).toContain('<span class="tok-type">Box</span>');
    expect(html).toContain('<span class="tok-type">Item</span>');
    expect(html).toContain('<span class="tok-type">string</span>');
    expect(html).toContain('<span class="tok-identifier">render</span>');
    expect(html).toContain('<span class="tok-operator">+</span>');
    expect(html).toContain('<span class="tok-number">10</span>');
    expect(html).toContain('<span class="tok-punctuation">;</span>');
  });

  it("parses an extracted generic method and its regular expressions in context", () => {
    const source = [
      "/** Test the input. */",
      "async check<T>(value: T, total: number, ...rest: string[]) {",
      '  return /[/*]\\/x/gi.test(`${value} / ${total / 2}: ${rest[0]}`);',
      "}",
    ].join("\n");
    const html = highlightTypeScriptToHtml(source);
    expect(textOf(html)).toBe(source);
    expect(html).toContain('<span class="tok-keyword">async</span>');
    expect(html.match(/<span class="tok-type">T<\/span>/g)).toHaveLength(2);
    expect(html).toContain('<span class="tok-string">/[/*]\\/x/gi</span>');
    expect(html).toContain('<span class="tok-string">`${</span>');
    expect(html).toContain('<span class="tok-string">} / ${</span>');
    expect(html).toContain('<span class="tok-operator">/</span>');
    expect(html).toContain('<span class="tok-string">}`</span>');
  });

  it("recovers the class context for extracted function-valued properties", () => {
    const source = "private readonly stop: (value: Box) => Result = (value) => value.stop();";
    const html = highlightTypeScriptToHtml(source);
    expect(textOf(html)).toBe(source);
    expect(html).toContain('<span class="tok-type">Box</span>');
    expect(html).toContain('<span class="tok-type">Result</span>');
  });

  it("uses member context when an extracted property can also parse as a labeled statement", () => {
    const source = "onReady: Handler = () => true;";
    const html = highlightClassMemberToHtml(source);
    expect(textOf(html)).toBe(source);
    expect(html).toContain('<span class="tok-type">Handler</span>');
    expect(highlightTypeScriptToHtml(source)).toContain('<span class="tok-identifier">Handler</span>');
  });

  it("highlights value expressions in heritage clauses as identifiers", () => {
    const source = "class Box extends mixin(values.Base, option) implements types.Widget {}";
    const html = highlightTypeScriptToHtml(source);
    expect(textOf(html)).toBe(source);
    expect(html).toContain('<span class="tok-identifier">option</span>');
    expect(html).toContain('<span class="tok-type">Widget</span>');
  });

  it("distinguishes import types from type queries and generic value expressions", () => {
    const source = [
      'type Shape = import("./schema").ImportedShape;',
      'type FactoryType = typeof import("./schema").createShape;',
      'const configure = configureShape<Shape>;',
    ].join("\n");
    const html = highlightTypeScriptToHtml(source);
    expect(textOf(html)).toBe(source);
    expect(html).toContain('<span class="tok-type">ImportedShape</span>');
    expect(html).toContain('<span class="tok-identifier">createShape</span>');
    expect(html).toContain('<span class="tok-identifier">configureShape</span>');
  });

  it("recognizes JSX tag names and leaves literal JSX text alone", () => {
    const source = `return <><UI.Button title="a &amp; b">  /* text */ {1}</UI.Button><svg:path /></>;`;
    const html = highlightTypeScriptToHtml(source, true);
    expect(textOf(html)).toBe(source);
    expect(html.match(/<span class="tok-jsx-tag">Button<\/span>/g)).toHaveLength(2);
    expect(html).toContain('<span class="tok-jsx-tag">svg</span>');
    expect(html).toContain('<span class="tok-jsx-tag">path</span>');
    expect(html).toContain('<span class="tok-string">&quot;a &amp;amp; b&quot;</span>');
    expect(html).toContain('  /* text */ <span class="tok-punctuation">{</span>');
    expect(html).toContain('<span class="tok-number">1</span>');
    expect(highlightTypeScriptToHtml("const value = <Item>input;")).not.toContain("tok-jsx-tag");
  });

  it.each([
    ["empty", ""],
    ["trivia only", "\t/** one */\r\n// two\r\n\u00a0"],
    ["literal null", "const text = 'a\0b';"],
    ["incomplete syntax", "function broken(???\r\n   // EOF"],
    ["malformed type", "const x: A B = 1;"],
    ["markup and entity spellings", '\ufeff\r\nconst π = "<img src=x> &lt; &amp; &#13; \'";\r\n// </span></script>\r'],
  ])("round-trips %s without emitting source markup", (_, source) => {
    const html = highlightTypeScriptToHtml(source);
    expect(textOf(html)).toBe(source);
    expect(html).not.toContain("\r");
    for (const [tag] of html.matchAll(/<[^>]*>/g)) {
      expect(tag).toMatch(/^<span class="tok-[a-z-]+">$|^<\/span>$/);
    }
  });
});
