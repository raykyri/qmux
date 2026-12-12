const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

function key(target: Element, key: string, init: KeyboardEventInit = {}) {
  target.dispatchEvent(
    new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, ...init }),
  );
}

async function until(check: () => boolean, description: string) {
  const start = performance.now();
  while (!check()) {
    if (performance.now() - start > 10000) throw Error("Timed out waiting for " + description);
    await frame();
  }
  await frame();
}

export async function checkInteractions(host: HTMLElement, size: number, mixed: boolean) {
  const windowed = Boolean(host.querySelector(".turn-window"));
  const cards = () => Array.from(host.querySelectorAll<HTMLElement>(".turn-card"));
  const card = (index: number) =>
    host.querySelector<HTMLElement>('[data-turn-index="' + index + '"]');
  const visible = (node: Element | null) => {
    if (!node) return false;
    const rect = node.getBoundingClientRect();
    const box = host.getBoundingClientRect();
    return rect.bottom > box.top && rect.top < box.bottom;
  };
  let peakScrollRows = 0;
  const scroll = async (fraction: number) => {
    host.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: fraction ? 500 : -500 }));
    host.scrollTop = fraction * (host.scrollHeight - host.clientHeight);
    await frame();
    await frame();
    await until(() => cards().some(visible), "visible content at " + fraction);
    const mounted = host.querySelectorAll("[data-window-index]").length;
    peakScrollRows = Math.max(peakScrollRows, mounted);
    if (windowed && mounted > 100) throw Error("Excessive mounted rows " + mounted);
    const indices = cards().map((row) => Number(row.dataset.turnIndex));
    if (indices.some((n, i) => i > 0 && indices[i - 1] >= n)) throw Error("Invalid row order");
  };
  await scroll(0);
  if (!visible(card(0))) throw Error("First row unreachable");
  const tool = host.querySelector<HTMLDetailsElement>("details.tool-block");
  if (mixed && !tool) throw Error("Missing tool");
  if (tool) {
    tool.open = true;
    await frame();
    await frame();
  }
  for (const fraction of [0.25, 0.8, 0.45, 1, 0]) await scroll(fraction);
  if (mixed && !host.querySelector("details.tool-block[open]"))
    throw Error("Tool collapsed on remount");
  if (mixed) return { peakScrollRows };

  host.focus({ preventScroll: true });
  key(host, "ArrowRight");
  await until(() => visible(card(2)), "next user");
  for (let i = 0; i < 20; i++) {
    key(host, "ArrowRight");
    await frame();
  }
  await until(() => visible(card(40)), "keyboard navigation outside the original window");
  if (
    Math.abs(
      card(40)!.getBoundingClientRect().top -
        host.getBoundingClientRect().top -
        parseFloat(getComputedStyle(host).paddingTop),
    ) > 1
  )
    throw Error(
      "User cursor lost its row " +
        JSON.stringify({
          top: host.scrollTop,
          row: card(40)!.getBoundingClientRect().top,
          host: host.getBoundingClientRect().top,
          pad: getComputedStyle(host).paddingTop,
          first: cards().find(visible)?.dataset.turnIndex,
        }),
    );

  await scroll(0);
  const first = card(0)!.querySelector(".turn-text")!;
  const next = card(2)!.querySelector(".turn-text")!;
  const selection = window.getSelection()!;
  selection.setBaseAndExtent(next, next.childNodes.length, first, 0);
  const quote = selection.toString();
  await scroll(1);
  if (!quote.includes("Question 0") || selection.toString() !== quote)
    throw Error("Selection changed during scroll");
  selection.removeAllRanges();
  await frame();
  await frame();
  if (windowed && card(0)) throw Error("Released selection retained first row");

  const target = Math.floor(size / 4) * 2;
  key(host, "f", { metaKey: true, ctrlKey: false });
  await until(() => !!document.querySelector(".pane-search-input"), "find input");
  const input = document.querySelector<HTMLInputElement>(".pane-search-input")!;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  const start = performance.now();
  let last = start;
  let findMaxFrameMs = 0;
  const sample = () => {
    const now = performance.now();
    findMaxFrameMs = Math.max(findMaxFrameMs, now - last);
    last = now;
    sampleId = requestAnimationFrame(sample);
  };
  let sampleId = requestAnimationFrame(sample);
  set.call(input, "Question " + target);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await until(
    () =>
      document.querySelector(".pane-search-count")?.textContent === "1/1" && visible(card(target)),
    "offscreen search match",
  );
  const findMs = performance.now() - start;
  cancelAnimationFrame(sampleId);
  if (size === 1000) {
    document.querySelector<HTMLButtonElement>('[title="Use regular expression"]')!.click();
    set.call(input, "^Question (0|500)$");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await until(
      () => document.querySelector(".pane-search-count")?.textContent === "2/2",
      "regex search",
    );
    key(input, "Enter");
    await until(() => visible(card(0)), "wrapping to first match");
    key(input, "Enter", { shiftKey: true });
    await until(() => visible(card(target)), "returning to second match");
  }
  const top = card(target)!.getBoundingClientRect().top;
  key(input, "Escape");
  await until(
    () =>
      !document.querySelector(".pane-search-input") &&
      (!windowed || !!host.querySelector(".turn-window-spacer")),
    "find dismissal",
  );
  await frame();
  if (!visible(card(target)) || Math.abs(card(target)!.getBoundingClientRect().top - top) > 1)
    throw Error("Closing Find moved the match");
  if (windowed) await until(() => !card(0), "released Find rows");
  if (size <= 1000) {
    host.focus({ preventScroll: true });
    // Synthetic events do not invoke WebKit's default Select All action.
    if (windowed) key(host, "a", { metaKey: true });
    else selection.selectAllChildren(host);
    if (
      !selection.toString().includes("Question 0") ||
      !selection.toString().includes("Question " + (size - 2))
    )
      throw Error("Incomplete Select All");
    selection.removeAllRanges();
    if (windowed)
      await until(() => Boolean(host.querySelector(".turn-window-spacer")), "selection release");
  }
  return { findMs, findMaxFrameMs, peakScrollRows };
}

export async function checkLayouts(
  host: HTMLElement,
  configure: (mode: "floating" | "split" | "expanded" | "replace") => void,
) {
  const windowed = !!host.querySelector(".turn-window");
  const long = () => host.querySelector<HTMLButtonElement>(".long-user-message-toggle");
  const tag = () => host.querySelector<HTMLButtonElement>(".tagged-user-instruction-toggle");
  const move = async (end: boolean) => {
    host.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: end ? 500 : -500 }));
    host.scrollTop = end ? host.scrollHeight : 0;
    await frame();
    await frame();
    await frame();
  };
  configure("floating");
  await move(false);
  await until(() => !!long() && !!tag(), "long prompt and tagged instructions");
  tag()!.click();
  long()!.click();
  await frame();
  long()!.focus({ preventScroll: true });
  await move(true);
  if (!long() || document.activeElement !== long()) throw Error("Focus lost outside the window");
  host.focus({ preventScroll: true });
  if (windowed) {
    await frame();
    await frame();
    if (long())
      throw Error(
        "Retained focused row " +
          JSON.stringify({
            focus: document.activeElement?.className,
            top: host.scrollTop,
            height: host.scrollHeight,
            selected: window.getSelection()?.toString().length,
            rows: host.querySelectorAll("[data-window-index]").length,
          }),
      );
  }
  await move(true);
  const sticky = host.querySelector<HTMLElement>(".is-sticky-user-message")!;
  await until(() => sticky.classList.contains("is-stuck"), "sticky prompt over tall reply");
  const height = host.clientHeight;
  configure("split");
  await until(() => host.clientHeight < height, "split composer");
  await frame();
  if (host.scrollHeight - host.clientHeight - host.scrollTop > 3) throw Error("Split lost tail");
  configure("expanded");
  await move(false);
  await until(() => !!long(), "remount prompt");
  if (long()!.getAttribute("aria-expanded") !== "true")
    throw Error("Prompt collapsed after remount");
  long()!.click();
  await until(() => !!tag(), "tagged instruction after prompt collapse");
  if (tag()!.getAttribute("aria-expanded") !== "true")
    throw Error("Instruction collapsed after remount");
  const table = host.querySelector("table");
  if (!table || !table.getBoundingClientRect().width) throw Error("Missing expanded table");
  long()!.click();
  await frame();
  configure("replace");
  await until(
    () => long()?.getAttribute("aria-expanded") === "false",
    "same-ID replacement closes stale prompt",
  );
}

export async function checkMiddleRow(host: HTMLElement) {
  const card = host.querySelector<HTMLElement>('[data-turn-index="500"]')!;
  if (!card) throw Error("Restored wrong middle row");
  if (host.querySelector(".turn-window")) {
    const before = host.querySelector<HTMLElement>('[data-turn-index="490"]')!;
    const y = card.getBoundingClientRect().top;
    // Force a late intrinsic height change above the reading anchor, as
    // happens when a diagram resolves or an attachment finishes decoding.
    before.style.minHeight = "250px";
    await frame();
    await frame();
    await until(() => Math.abs(card.getBoundingClientRect().top - y) <= 1, "late resize anchor");
    before.style.removeProperty("min-height");
    await frame();
    await frame();
    await until(() => Math.abs(card.getBoundingClientRect().top - y) <= 1, "shrink anchor");

    host.focus({ preventScroll: true });
    key(host, "Tab");
    if (host.querySelector(".turn-window-spacer")) throw Error("Incomplete tab order");
    host.blur();
    await until(() => !!host.querySelector(".turn-window-spacer"), "release of tab order");
  }
  const text = card.querySelector(".turn-text")!;
  window.getSelection()!.selectAllChildren(text);
  await until(() => !!document.querySelector(".sb-sel-hint"), "selection branch action");
  document.querySelector<HTMLButtonElement>(".sb-sel-hint")!.click();
  await frame();
}
