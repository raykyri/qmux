import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import TranscriptMarkdown, {
  parseCodexVisualizationReference,
  TranscriptLinkActionsProvider,
  transcriptMathPluginsReady,
  type LinkActions,
} from "../src/components/TranscriptMarkdown";

await transcriptMathPluginsReady;

const actions: LinkActions = {
  openLink: () => undefined,
  openLinkMenu: () => undefined,
  openCodexInlineVisualization: () => undefined,
  openCodexVisualizationReference: () => undefined,
};

function render(text: string, artifactLinks = true) {
  return renderToStaticMarkup(
    createElement(
      TranscriptLinkActionsProvider,
      { actions },
      createElement(TranscriptMarkdown, { text, artifactLinks }),
    ),
  );
}

function artifactButtonCount(html: string) {
  return html.match(/class="turn-markdown-artifact-open"/gu)?.length ?? 0;
}

test("research file links allow relative targets without enabling artifact controls", () => {
  const html = renderToStaticMarkup(createElement(
    TranscriptLinkActionsProvider, { actions: { ...actions, fileLinks: true } },
    createElement(TranscriptMarkdown, {
      text: "[Report](reports/result.html#summary) [File](file:///tmp/report%23final.html) `report.html`",
      artifactLinks: false,
    }),
  ));
  assert.match(html, /href="qmux-file:reports\/result.html#summary"/u);
  assert.match(html, /href="qmux-file:\/tmp\/report%23final.html"/u);
  assert.match(html, /<code>report.html<\/code>/u);
  assert.equal(artifactButtonCount(html), 0);
});

test("plain loopback HTML URLs receive an adjacent launch button", () => {
  const html = render("Preview http://127.0.0.1:8631/mockup-1-unified.html now.");
  assert.equal(artifactButtonCount(html), 1);
  assert.match(html, /href="http:\/\/127\.0\.0\.1:8631\/mockup-1-unified\.html"/u);
  assert.doesNotMatch(html, />Open local HTML in browser</u);
});

test("transcript file links omit source positions and sentence periods from the href", () => {
  const withPosition = render("[source](/tmp/example.html:4)");
  assert.match(withPosition, /href="qmux-file:\/tmp\/example\.html"/u);
  assert.doesNotMatch(withPosition, /href="[^"]*example\.html:4/u);

  const withRange = render("[source](/tmp/example.ts:760-843)");
  assert.match(withRange, />source</u);
  assert.match(withRange, /href="qmux-file:\/tmp\/example\.ts"/u);
  assert.doesNotMatch(withRange, /href="[^"]*example\.ts:760/u);

  const withPeriod = render("[preview](/tmp/example.html.)");
  assert.match(withPeriod, /href="qmux-file:\/tmp\/example\.html"/u);
  assert.doesNotMatch(withPeriod, /href="[^"]*example\.html\./u);
});

test("sibling and home links work as Markdown and backtick paths, including directories and source positions", () => {
  for (const [input, path] of [
    ["~/Code/other-proj", "~/Code/other-proj"],
    ["../other-proj", "../other-proj"],
    ["~/Code/other-proj/report.html", "~/Code/other-proj/report.html"],
    ["../other-proj/src/main.ts:42", "../other-proj/src/main.ts"],
    ["src/main.ts:42", "src/main.ts"],
    ["main.ts:42:7", "main.ts"],
    ["/Users/me/Code/other-proj/src/main.ts:42:7", "/Users/me/Code/other-proj/src/main.ts"],
  ]) {
    const html = render("[go](" + input + ") `" + input + "`");
    assert.equal(html.split('href="qmux-file:' + path + '"').length - 1, 2, html);
    assert.ok(html.includes(">" + input + "</a>"));
  }
});

test("relative transcript links cannot expose the dummy parsing origin", () => {
  const html = render("[docs](/docs/intro) [guide](guide/intro)");
  assert.doesNotMatch(html, /qmux\.invalid/u);
  assert.doesNotMatch(html, /<a\b/u);
  assert.match(html, />docs<\/span>/u);
  assert.match(html, />guide<\/span>/u);
});

test("Devin ref tags render as file and line-number links", () => {
  const snippet =
    '<ref_snippet file="/Users/raymond/Code/multitool/.claude/worktrees/foks-experiment/foks-ui/src/screens/write-workflows.tsx" lines="760-843" />';
  const snippetHtml = render(snippet);
  assert.match(snippetHtml, />write-workflows\.tsx:760-843</u);
  assert.match(
    snippetHtml,
    /href="qmux-file:\/Users\/raymond\/Code\/multitool\/\.claude\/worktrees\/foks-experiment\/foks-ui\/src\/screens\/write-workflows\.tsx"/u,
  );
  assert.doesNotMatch(snippetHtml, /ref_snippet/u);

  const fileHtml = render('<ref_file file="/tmp/project/config.json" />');
  assert.match(fileHtml, />config\.json</u);
  assert.match(fileHtml, /href="qmux-file:\/tmp\/project\/config\.json"/u);
  assert.doesNotMatch(fileHtml, /ref_file/u);
});

test("filename-like inline code ending in .html or .md renders as a file link", () => {
  const html = render("See `dev/mock.html` and `docs/readme.md`.");
  assert.match(html, /href="qmux-file:dev\/mock\.html"/u);
  assert.match(html, />dev\/mock\.html</u);
  assert.doesNotMatch(html, /<code>dev\/mock\.html<\/code>/u);
  assert.match(html, /href="qmux-file:docs\/readme\.md"/u);
  assert.doesNotMatch(html, /<code>docs\/readme\.md<\/code>/u);

  const relative = render("`./dev/mock.html` `../out/index.html` `README.md`");
  assert.match(relative, /href="qmux-file:\.\/dev\/mock\.html"/u);
  assert.match(relative, /href="qmux-file:\.\.\/out\/index\.html"/u);
  assert.match(relative, /href="qmux-file:README\.md"/u);

  const absolute = render("`/tmp/preview.html`");
  assert.match(absolute, /href="qmux-file:\/tmp\/preview\.html"/u);
  assert.doesNotMatch(absolute, /<code>\/tmp\/preview\.html<\/code>/u);

  // Research documents and other no-pane surfaces share this renderer but
  // have no cwd, so filename-like inline code stays literal there.
  const withoutArtifacts = render("See `dev/mock.html`.", false);
  assert.match(withoutArtifacts, /<code>dev\/mock\.html<\/code>/u);
  assert.doesNotMatch(withoutArtifacts, /href="qmux-file:dev\/mock\.html"/u);
});

test("filename-like inline code inside a markdown link does not nest anchors", () => {
  const html = render("[`dev/mock.html`](https://example.com/page)");
  assert.match(html, /href="https:\/\/example\.com\/page"/u);
  assert.match(html, /<code>dev\/mock\.html<\/code>/u);
  assert.doesNotMatch(html, /href="qmux-file:dev\/mock\.html"/u);
  assert.doesNotMatch(html, /<a[\s\S]*<a/u);

  const local = render("[`dev/mock.html`](/tmp/dev/mock.html)");
  assert.match(local, /href="qmux-file:\/tmp\/dev\/mock\.html"/u);
  assert.match(local, /<code>dev\/mock\.html<\/code>/u);
  assert.doesNotMatch(local, /<a[\s\S]*<a/u);
});

test("inline code that is not a strict filename stays literal", () => {
  assert.match(render("`foo bar.html`"), /<code>foo bar\.html<\/code>/u);
  assert.match(render("`example.com/foo.html`"), /<code>example\.com\/foo\.html<\/code>/u);
  assert.match(render("`foo.ts`"), /<code>foo\.ts<\/code>/u);
  assert.match(render("`open dev/mock.html`"), /<code>open dev\/mock\.html<\/code>/u);
  assert.match(render("`foo.mdx`"), /<code>foo\.mdx<\/code>/u);
  assert.match(render("`foo.htm`"), /<code>foo\.htm<\/code>/u);
  assert.doesNotMatch(render("```\ndev/mock.html\n```"), /href="qmux-file:dev\/mock\.html"/u);
});

test("inline web URLs keep selectable code and add one icon link", () => {
  for (const url of ["http://localhost/mockup.html", "https://qmux-lab.fly.dev/"]) {
    const html = render("Committed and deployed to `" + url + "`.");
    assert.ok(html.includes(`<code>${url}<a class="turn-markdown-code-url"`));
    assert.ok(html.includes(`href="${url}"><svg`));
    assert.equal(artifactButtonCount(html), 0);
  }
});

test("only standalone inline web URLs in pane transcripts get an icon", () => {
  const url = "https://example.org/";
  for (const text of [`\`\`\`\n${url}\n\`\`\``, `[\`${url}\`](https://other.org/)`,
    "`https://example.org/ more`", "`https://user:pass@example.org/`", "`https://`",
    "`javascript:alert(1)`", "`file:///tmp/a.html`", "`//example.org/`"]) {
    assert.doesNotMatch(render(text), /turn-markdown-code-url/u);
  }
  assert.doesNotMatch(render(`\`${url}\``, false), /turn-markdown-code-url/u);
});

test("inline URL icons use the transcript opener and link context menu", async () => {
  const dom = new JSDOM("<div id='root'></div>");
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
  Object.assign(globalThis, globals);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  const url = "https://qmux-lab.fly.dev/?tab=one#deploy";
  const calls: unknown[][] = [];
  try {
    await act(() => root.render(createElement(TranscriptLinkActionsProvider, { actions: {
      openLink: (...args) => calls.push(args),
      openLinkMenu: (...args) => calls.push(args),
    } }, createElement(TranscriptMarkdown, { text: `\`${url}\``, artifactLinks: true }))));
    const link = document.querySelector("code a")!;
    assert.equal(link.parentElement!.textContent, url);
    for (const init of [{}, { metaKey: true }, { ctrlKey: true }]) {
      link.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, ...init }));
      assert.equal(link.dispatchEvent(new dom.window.MouseEvent("click", {
        detail: 1, bubbles: true, cancelable: true,
      })), false);
    }
    assert.equal(link.dispatchEvent(new dom.window.MouseEvent("contextmenu", {
      clientX: 10, clientY: 20, bubbles: true, cancelable: true,
    })), false);
    assert.deepEqual(calls, [[url, link, false], [url, link, true], [url, link, true], [url, 10, 20, link]]);
  } finally {
    await act(() => root.unmount());
    dom.window.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("fenced code and non-exact inline code do not receive launch buttons", () => {
  assert.equal(
    artifactButtonCount(render("```\nhttp://localhost/mockup.html\n```")),
    0,
  );
  assert.equal(
    artifactButtonCount(render("`open http://localhost/mockup.html`")),
    0,
  );
});

test("only a standalone valid codex-inline-vis directive receives a launch button", () => {
  const directive = '::codex-inline-vis{file="artifact-tray-options.html"}';
  assert.equal(artifactButtonCount(render(directive)), 1);
  assert.equal(artifactButtonCount(render(`Open ${directive}`)), 0);
  assert.equal(artifactButtonCount(render(`\`${directive}\``)), 0);
  assert.equal(artifactButtonCount(render(`\`\`\`\n${directive}\n\`\`\``)), 0);
  assert.equal(
    artifactButtonCount(render('::codex-inline-vis{file="../artifact.html"}')),
    0,
  );
});

test("a current Codex visualization reference renders as a native attachment", () => {
  const reference =
    'visualize{"path":"/tmp/recent-activity-design.fragment.html"}';
  const html = render(reference);
  assert.match(html, /class="turn-visualization-attachment"/u);
  assert.match(html, /data-open-state="idle"/u);
  assert.match(html, /aria-busy="false"/u);
  assert.match(html, />Recent activity design</u);
  assert.match(html, />Interactive visualization</u);
  assert.doesNotMatch(html, /visualize/u);
  assert.doesNotMatch(html, /\/tmp\/recent-activity/u);
});

test("visualization references support title and wide display metadata", () => {
  const reference =
    'visualize{"path":"/tmp/design.html","mode":"wide","title":"Activity system"}';
  const parsed = parseCodexVisualizationReference(reference);
  assert.deepEqual(parsed, {
    path: "/tmp/design.html",
    mode: "wide",
    title: "Activity system",
  });
  const html = render(reference);
  assert.match(html, />Activity system</u);
  assert.match(html, />Interactive visualization</u);
});

test("visualization references stay literal outside exact supported contexts", () => {
  const reference = 'visualize{"path":"/tmp/design.html"}';
  assert.doesNotMatch(render(reference, false), /turn-visualization-attachment/u);
  assert.doesNotMatch(render(`Open ${reference}`), /turn-visualization-attachment/u);
  assert.doesNotMatch(render(`\`${reference}\``), /turn-visualization-attachment/u);
  assert.doesNotMatch(
    render('visualize{"path":"/tmp/design.svg"}'),
    /turn-visualization-attachment/u,
  );
  assert.doesNotMatch(
    render('visualize{"path":"relative/design.html"}'),
    /turn-visualization-attachment/u,
  );
  assert.doesNotMatch(
    render('visualize{"path":"/tmp/design.html","mode":"giant"}'),
    /turn-visualization-attachment/u,
  );
});

test("explicit markdown labels and non-loopback HTML do not gain buttons", () => {
  assert.equal(
    artifactButtonCount(render("[preview](http://localhost/mockup.html)")),
    0,
  );
  assert.equal(artifactButtonCount(render("https://example.com/mockup.html")), 0);
});

test("artifact controls stay scoped to transcript renderers that opt in", () => {
  assert.equal(
    artifactButtonCount(render("http://localhost/mockup.html", false)),
    0,
  );
});

test("pane transcripts expose relative Markdown artifact links with fragments", () => {
  const html = render("[Report](out/report.html#results) [PDF](report.pdf)");
  assert.match(html, /href="qmux-file:out\/report.html#results"/u);
  assert.match(html, /href="qmux-file:report.pdf"/u);
  assert.doesNotMatch(render("[Report](out/report.html)", false), /href="qmux-file:out/u);
});

test("file URLs survive Markdown sanitization only as guarded transcript links", () => {
  assert.match(render("[Report](file:///home/dev/my%20report.pdf#page=2)"), /href="qmux-file:\/home\/dev\/my%20report.pdf#page=2"/u);
  assert.doesNotMatch(render("[Bad](javascript:alert%281%29)"), /href=/u);
  assert.doesNotMatch(render("![Bad](file:///home/dev/secret.png)"), /src="file:/u);
});
