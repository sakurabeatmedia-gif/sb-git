// Minimal Markdown renderer (headings, code fences, lists, bold/italic,
// links, inline code, blockquotes, task lists). No dependencies.
function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function inline(s: string): string {
  let out = esc(s);
  out = out.replace(/`([^`]+)`/g, '<code class="md-code">$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  out = out.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noreferrer">$1</a>');
  return out;
}

export function renderMarkdown(src: string): string {
  if (!src) return '';
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const html: string[] = [];
  let inCode = false;
  let codeLang = '';
  let inList = false;
  let inOl = false;
  const closeLists = () => {
    if (inList) { html.push('</ul>'); inList = false; }
    if (inOl) { html.push('</ol>'); inOl = false; }
  };
  for (const line of lines) {
    const fence = line.match(/^```(\w*)\s*$/);
    if (fence) {
      if (inCode) { html.push('</code></pre>'); inCode = false; }
      else { closeLists(); codeLang = fence[1]; html.push(`<pre class="md-pre"><code data-lang="${esc(codeLang)}">`); inCode = true; }
      continue;
    }
    if (inCode) { html.push(esc(line)); continue; }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { closeLists(); html.push(`<h${h[1].length} class="md-h${h[1].length}">${inline(h[2])}</h${h[1].length}>`); continue; }
    if (/^---+$/.test(line.trim()) || /^\*\*\*+$/.test(line.trim())) { closeLists(); html.push('<hr class="md-hr"/>'); continue; }
    const bq = line.match(/^>\s?(.*)$/);
    if (bq) { closeLists(); html.push(`<blockquote class="md-bq">${inline(bq[1])}</blockquote>`); continue; }
    const ul = line.match(/^[-*]\s+(.*)$/);
    if (ul) {
      if (inOl) { html.push('</ol>'); inOl = false; }
      if (!inList) { html.push('<ul class="md-ul">'); inList = true; }
      const task = ul[1].match(/^\[([ xX])\]\s+(.*)$/);
      if (task) html.push(`<li class="md-li"><input type="checkbox" disabled ${task[1].toLowerCase() === 'x' ? 'checked' : ''}/> ${inline(task[2])}</li>`);
      else html.push(`<li class="md-li">${inline(ul[1])}</li>`);
      continue;
    }
    const ol = line.match(/^\d+\.\s+(.*)$/);
    if (ol) {
      if (inList) { html.push('</ul>'); inList = false; }
      if (!inOl) { html.push('<ol class="md-ol">'); inOl = true; }
      html.push(`<li class="md-li">${inline(ol[1])}</li>`);
      continue;
    }
    if (line.trim() === '') { closeLists(); continue; }
    closeLists();
    html.push(`<p class="md-p">${inline(line)}</p>`);
  }
  if (inCode) html.push('</code></pre>');
  closeLists();
  return html.join('\n');
}
