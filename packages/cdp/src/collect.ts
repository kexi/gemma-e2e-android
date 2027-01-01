/**
 * The source evaluated inside the page to produce a {@link RawTree}.
 *
 * A string rather than a function serialised with `toString()`: this never runs
 * in this process, so the bundler must not touch it, and reading it as source
 * is the only way to see what actually reaches the browser. It collects and
 * measures; it interprets nothing, because everything it could interpret is
 * testable without a browser and this is not (see `toUiNode`).
 *
 * *Why not `Accessibility.getFullAXTree`:* the AX tree carries no geometry, so
 * every node would need a `DOM.getBoxModel` round trip or a second
 * `DOMSnapshot.captureSnapshot` joined on `backendDOMNodeId`. Both are
 * experimental, the join is fiddly, and `getBoundingClientRect` hands us the
 * coordinates alongside the semantics in one evaluation.
 *
 * NOTE: no backticks below, not even in a comment -- one would close this
 * template literal and truncate the source Chrome receives. Template strings
 * inside the collector are out for the same reason; use concatenation.
 */
export const COLLECT_JS = String.raw`(() => {
  const SKIP_TAGS = new Set(["script", "style", "noscript", "template", "head", "link", "meta"]);
  const CLICKABLE_ROLES = new Set(["button", "link", "checkbox", "radio", "tab", "menuitem", "switch", "option"]);

  const elements = [];
  const roots = [];

  const labelOf = (el) =>
    el.getAttribute("aria-label") ||
    el.getAttribute("placeholder") ||
    el.getAttribute("title") ||
    el.getAttribute("alt") ||
    el.getAttribute("role") ||
    "";

  /**
   * Own text only: a parent repeating its children's words doubles the prompt.
   *
   * A field's text is its current value, which lives in a property rather than
   * in a child node. Without this an <input> reads as empty however much has
   * been typed into it, and the model cannot see what it just entered -- nor
   * tell a filled field from a blank one.
   */
  const ownText = (el, tag) => {
    if (tag === "input" || tag === "textarea") {
      return (el.value || "").replace(/\s+/g, " ").trim();
    }
    // A select's value is the option's value attribute, which is often a code
    // the user never sees ("us", "1"). The model reads the screen, so it needs
    // the label the screen shows.
    if (tag === "select") {
      const chosen = el.selectedOptions && el.selectedOptions[0];
      return ((chosen ? chosen.textContent : "") || "").replace(/\s+/g, " ").trim();
    }
    let out = "";
    for (const child of el.childNodes) {
      if (child.nodeType === 3) out += child.nodeValue;
    }
    return out.replace(/\s+/g, " ").trim();
  };

  // Cut to the viewport, as uiautomator cuts to the screen: a tap goes to the
  // centre of this box, and the centre of an element hanging over the edge can
  // lie outside the page, where a click reaches nothing.
  const visiblePart = (rect) => {
    const left = Math.max(rect.left, 0);
    const top = Math.max(rect.top, 0);
    return {
      x: left,
      y: top,
      width: Math.min(rect.right, innerWidth) - left,
      height: Math.min(rect.bottom, innerHeight) - top,
    };
  };

  const isEditable = (el, tag) => {
    if (tag === "textarea") return true;
    if (el.isContentEditable) return true;
    if (tag !== "input") return false;
    // Buttons and checkboxes are <input> too, but nothing is typed into them.
    const type = (el.getAttribute("type") || "text").toLowerCase();
    return !["button", "submit", "reset", "checkbox", "radio", "file", "image", "hidden"].includes(type);
  };

  const isClickable = (el, tag, style) => {
    if (["button", "select", "summary"].includes(tag)) return true;
    if (tag === "a" && el.hasAttribute("href")) return true;
    if (tag === "input") return true;
    // A label that already contains its control is not a target of its own:
    // numbering both spends two refs on one field and lets the model tap the
    // wrapper, which focuses the field only by accident of layout. A label
    // pointing elsewhere by its "for" attribute is a real target, since
    // nothing else on screen stands for that control.
    if (tag === "label") {
      return el.htmlFor !== "" && el.querySelector("input, textarea, select") === null;
    }
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (CLICKABLE_ROLES.has(role)) return true;
    if (el.hasAttribute("onclick") || el.tabIndex >= 0) return true;
    // A pointer cursor is only a hint, and it inherits: the spans inside a
    // button all compute to pointer, so trusting it alone numbers a button and
    // each of its labels as separate targets that do the same thing.
    //
    // The element that owns the cursor is the outermost one showing it, so an
    // element qualifies only when its parent does not. That keeps a
    // <div style="cursor:pointer"> with a JS listener -- which matches no tag
    // and no attribute -- while still collapsing a button's children onto the
    // button. Matching against a list of clickable tags instead would drop the
    // div, which was the bug this replaces.
    if (style.cursor !== "pointer") return false;
    const parent = el.parentElement;
    return parent === null || getComputedStyle(parent).cursor !== "pointer";
  };

  const checkedOf = (el, tag) => {
    const aria = el.getAttribute("aria-checked");
    if (aria === "true") return true;
    if (aria === "false") return false;
    if (tag !== "input") return undefined;
    const type = (el.getAttribute("type") || "").toLowerCase();
    return type === "checkbox" || type === "radio" ? el.checked : undefined;
  };

  const selectedOf = (el, tag) => {
    const aria = el.getAttribute("aria-selected");
    if (aria === "true") return true;
    if (aria === "false") return false;
    return tag === "option" ? el.selected : undefined;
  };

  // Only the element's own overflow counts, and only with somewhere to go: a
  // box styled overflow:auto that fits its content cannot be scrolled, and
  // reporting it would send the model swiping at nothing. The page itself
  // scrolls on the root, which this walk never reports.
  const SCROLLING_OVERFLOW = new Set(["auto", "scroll", "overlay"]);
  const isScrollable = (el, style) => {
    const scrollsY = SCROLLING_OVERFLOW.has(style.overflowY) && el.scrollHeight > el.clientHeight;
    const scrollsX = SCROLLING_OVERFLOW.has(style.overflowX) && el.scrollWidth > el.clientWidth;
    return scrollsY || scrollsX;
  };

  /**
   * Reports the element and returns its index, or -1 when it is not worth
   * reporting. Children are walked even when the parent is skipped, so a
   * wrapper never hides what is inside it.
   */
  const visit = (el, into) => {
    const tag = el.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag)) return;
    if (el.getAttribute("aria-hidden") === "true") return;

    const style = getComputedStyle(el);
    // display:none removes the subtree outright; the others hide this element
    // while its children may still be painted, so only it is skipped.
    if (style.display === "none") return;
    const isHidden = style.visibility === "hidden" || style.opacity === "0";

    const rect = el.getBoundingClientRect();
    const editable = isEditable(el, tag);
    const clickable = !editable && isClickable(el, tag, style);
    const text = ownText(el, tag);
    const label = labelOf(el);

    // Off-screen elements are dropped rather than reported at their real
    // coordinates: an action against one would land outside the viewport, and
    // the model cannot see them either.
    const onScreen =
      rect.width > 0 &&
      rect.height > 0 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < innerHeight &&
      rect.left < innerWidth;

    const carriesInformation = text !== "" || label !== "" || clickable || editable;
    const worthReporting = onScreen && !isHidden && carriesInformation;

    let index = -1;
    let childrenInto = into;
    if (worthReporting) {
      index = elements.length;
      const entry = {
        tag,
        id: el.id || "",
        label,
        text,
        rect: visiblePart(rect),
        clickable,
        editable,
        disabled: el.disabled === true || el.getAttribute("aria-disabled") === "true",
        focused: document.activeElement === el,
        children: [],
      };
      const checked = checkedOf(el, tag);
      if (checked !== undefined) entry.checked = checked;
      const selected = selectedOf(el, tag);
      if (selected !== undefined) entry.selected = selected;
      if (tag === "input") entry.password = (el.getAttribute("type") || "").toLowerCase() === "password";
      entry.scrollable = isScrollable(el, style);
      elements.push(entry);
      into.push(index);
      childrenInto = entry.children;
    }

    for (const child of el.children) visit(child, childrenInto);
  };

  // A document mid-navigation, or an XML one, has no body. Reporting an empty
  // tree lets the loop's readiness poll wait it out; throwing would surface as
  // "the page returned nothing" and end the case.
  //
  // Blind spots, both deliberate: an open shadow root is not descended into,
  // and an iframe's document is a separate target that needs its own session.
  // Neither is reachable in the app under test; both would need widening
  // before this drives a page that uses them.
  const body = document.body;
  if (body) {
    for (const child of body.children) visit(child, roots);
  }
  return { elements, roots };
})()`;
