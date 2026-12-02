// i18n-ignore-file markdown syntax, no UI text
/**
 * Minimal markdown for the assistant's replies, built as DOM nodes with
 * textContent only. NEVER innerHTML: a reply can quote document text (feature
 * names from a STEP file, enveloped ⟦untrusted:…⟧), and the model's own words
 * are not trusted markup either.
 *
 * Covered: paragraphs, line breaks, `- ` / `* ` / `1. ` lists, ``` fences,
 * `code`, **bold**, *italic*. Links are shown as text, not made clickable.
 */

export function renderMarkdown(src: string, frag: HTMLElement, doc: Document = document): void {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  let para: string[] = [];
  const flush = () => {
    if (!para.length) return;
    const p = doc.createElement("p");
    para.forEach((line, k) => {
      if (k) p.appendChild(doc.createElement("br"));
      inline(line, p, doc);
    });
    frag.appendChild(p);
    para = [];
  };
  while (i < lines.length) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      flush();
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i]!)) body.push(lines[i++]!);
      i++; // the closing fence (or the end)
      const pre = doc.createElement("pre");
      const code = doc.createElement("code");
      code.textContent = body.join("\n");
      pre.appendChild(code);
      frag.appendChild(pre);
      continue;
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      flush();
      const list = doc.createElement(bullet ? "ul" : "ol");
      while (i < lines.length) {
        const m = (bullet ? /^\s*[-*]\s+(.*)$/ : /^\s*\d+[.)]\s+(.*)$/).exec(lines[i]!);
        if (!m) break;
        const li = doc.createElement("li");
        inline(m[1]!, li, doc);
        list.appendChild(li);
        i++;
      }
      frag.appendChild(list);
      continue;
    }
    const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const p = doc.createElement("p");
      const b = doc.createElement("strong");
      inline(heading[1]!, b, doc);
      p.appendChild(b);
      frag.appendChild(p);
      i++;
      continue;
    }
    if (!line.trim()) flush();
    else para.push(line);
    i++;
  }
  flush();
}

/** `code`, **bold**, *italic*, as nodes. Unclosed markers stay as text. */
function inline(text: string, into: HTMLElement, doc: Document): void {
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*\s][^*]*)\*/g;
  let at = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > at) into.appendChild(doc.createTextNode(text.slice(at, m.index)));
    const el = doc.createElement(m[1] !== undefined ? "code" : m[2] !== undefined ? "strong" : "em");
    el.textContent = m[1] ?? m[2] ?? m[3] ?? "";
    into.appendChild(el);
    at = m.index + m[0].length;
  }
  if (at < text.length) into.appendChild(doc.createTextNode(text.slice(at)));
}
