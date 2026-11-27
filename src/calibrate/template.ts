interface BlindRankingItem {
  id: string;
  codeHtml: string;
  lineCount: number;
  startLine: number;
}

interface BlindRankingMeta {
  roundId: string;
  title?: string;
}

const themeKey = "crapload:quiz:theme";
const darkColors = `
  --page: #171b1c;
  --panel: #212829;
  --ink: #e8efed;
  --muted: #b3c2be;
  --border: #73817e;
  --accent: #83e0cd;
  --on-accent: #102723;
  --keyword: #f6b5d7;
  --string: #acd28c;
  --number: #ffbf8a;
  --type: #a9cdff;
`;

function escapeText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** codeHtml must be sanitized syntax highlighting markup for the exact source slice. */
export function renderBlindRankingHtml(
  items: readonly BlindRankingItem[],
  meta: BlindRankingMeta,
): string {
  const title = escapeText(meta.title ?? "Blind code rating");
  const payload = JSON.stringify({
    roundId: meta.roundId,
    items: items.map(({ id, codeHtml, lineCount, startLine }) => ({ id, codeHtml, lineCount, startLine })),
  }).replaceAll("<", "\\u003c");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${title}</title>
  <script>
    try {
      const theme = localStorage.getItem(${JSON.stringify(themeKey)});
      if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
    } catch { /* Local files can have storage disabled. */ }
  </script>
  <style>
    :root {
      color-scheme: light dark;
      --page: #f3f5f2;
      --panel: #ffffff;
      --ink: #1d2926;
      --muted: #4d615b;
      --border: #75847e;
      --accent: #006452;
      --on-accent: #ffffff;
      --keyword: #9b225c;
      --string: #406700;
      --number: #8b4000;
      --type: #244e8e;
      font-family: system-ui, sans-serif;
      color: var(--ink);
      background: var(--page);
      accent-color: var(--accent);
    }
    :root[data-theme="light"] { color-scheme: light; }
    :root[data-theme="dark"] { color-scheme: dark; ${darkColors} }
    @media (prefers-color-scheme: dark) {
      :root:not([data-theme="light"]) { ${darkColors} }
    }
    *, *::before, *::after { box-sizing: border-box; }
    body { margin: 0; }
    main { max-inline-size: 72rem; margin-inline: auto; padding: clamp(1rem, 4vw, 3rem); }
    h1 { margin-block: 0 0.5rem; font-size: clamp(1.5rem, 4vw, 2.25rem); }
    p { margin-block: 0; }
    header, .controls, .export { display: flex; flex-wrap: wrap; gap: 0.75rem 1rem; align-items: end; }
    header, .controls { justify-content: space-between; }
    .settings { display: grid; gap: 0.25rem; }
    label, .hint { color: var(--muted); font-size: 0.875rem; }
    button, select, input {
      min-block-size: 2.75rem;
      border: 1px solid var(--border);
      border-radius: 0.375rem;
      padding: 0.5rem 0.75rem;
      color: var(--ink);
      background: var(--panel);
      font: inherit;
    }
    input { max-inline-size: 100%; }
    button { cursor: pointer; }
    button:hover:not([aria-disabled="true"]) { border-color: var(--accent); }
    button[aria-pressed="true"], #download { background: var(--accent); color: var(--on-accent); }
    button[aria-disabled="true"] { cursor: default; color: var(--muted); }
    #download[aria-disabled="true"] { background: var(--panel); color: var(--muted); }
    :focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
    progress { display: block; inline-size: 100%; margin-block-start: 0.75rem; }
    pre {
      display: grid;
      grid-template-columns: max-content minmax(0, 1fr);
      margin-block: 1.25rem 0.75rem;
      overflow: auto;
      max-block-size: 60vh;
      border: 1px solid var(--border);
      border-radius: 0.5rem;
      padding: 1rem;
      background: var(--panel);
      font: 0.9375rem/1.55 ui-monospace, monospace;
      tab-size: 2;
    }
    code { font: inherit; }
    #line-numbers { text-align: end; user-select: none; padding-inline-end: 1rem; color: var(--muted); }
    .tok-keyword, .tok-jsx-tag { color: var(--keyword); }
    .tok-string { color: var(--string); }
    .tok-number { color: var(--number); }
    .tok-type { color: var(--type); }
    .tok-comment, .tok-operator, .tok-punctuation { color: var(--muted); }
    .tok-identifier { color: var(--ink); }
    .ratings, .navigation { display: flex; flex-wrap: wrap; gap: 0.5rem; }
    .ratings button { min-inline-size: 2.75rem; }
    .controls, .export { margin-block-start: 0.75rem; }
    #storage-status { margin-block-start: 0.5rem; }
    [hidden] { display: none !important; }
  </style>
</head>
<body>
  <main>
    <header>
      <div>
        <h1>${title}</h1>
        <p id="progress-text" role="status"></p>
      </div>
      <div class="settings">
        <label for="theme">Appearance</label>
        <select id="theme">
          <option value="system">System</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
      </div>
    </header>
    <section id="quiz" aria-label="Code rating" hidden>
      <progress id="progress" aria-label="Ratings completed" value="0" max="1"></progress>
      <pre id="snippet" tabindex="0" aria-label="Source code"><span id="line-numbers" aria-hidden="true"></span><code id="source"></code></pre>
      <p id="shortcuts" class="hint">Rate from 1 (easiest) to 5 (hardest). With focus on a rating or navigation button, use 1–5 to rate and ←/→ or J/K to move.</p>
      <div id="controls" class="controls" role="group" aria-label="Quiz controls" aria-describedby="shortcuts">
        <div class="ratings" role="group" aria-label="Difficulty rating">
          ${[1, 2, 3, 4, 5].map((n) => `<button type="button" id="rate-${n}" aria-label="Rate ${n} of 5" aria-pressed="false">${n}</button>`).join("\n          ")}
        </div>
        <div class="navigation">
          <button type="button" id="previous">Previous</button>
          <button type="button" id="next">Next</button>
        </div>
      </div>
      <div class="export">
        <div class="settings">
          <label for="rater">Rater name (optional)</label>
          <input type="text" id="rater" autocomplete="off">
        </div>
        <button type="button" id="download" aria-disabled="true">Download ratings JSON</button>
      </div>
      <p id="storage-status" class="hint" role="status"></p>
    </section>
    <noscript>Enable JavaScript to rate snippets and download your ratings.</noscript>
  </main>
  <script id="round-data" type="application/json">${payload}</script>
  <script>
    (() => {
      const element = (id) => document.getElementById(id);
      const themeKey = ${JSON.stringify(themeKey)};
      const theme = element('theme');
      const root = document.documentElement;
      theme.value = root.dataset.theme ?? 'system';
      function setTheme(value) {
        if (value === 'light' || value === 'dark') root.dataset.theme = value;
        else delete root.dataset.theme;
        theme.value = root.dataset.theme ?? 'system';
      }
      theme.addEventListener('change', () => {
        setTheme(theme.value);
        try {
          if (theme.value === 'system') localStorage.removeItem(themeKey);
          else localStorage.setItem(themeKey, theme.value);
        } catch { /* The manual preference still applies in this tab. */ }
      });
      window.addEventListener('storage', (event) => {
        if (event.key === themeKey) setTheme(event.newValue);
      });

      const { roundId, items } = JSON.parse(element('round-data').textContent);
      const progressText = element('progress-text');
      if (items.length === 0) {
        progressText.textContent = 'No snippets to rate.';
        return;
      }

      const ratingKey = 'crapload:quiz:ratings:' + roundId;
      const storageStatus = element('storage-status');
      const rater = element('rater');
      const ratings = new Map();
      const buttons = [1, 2, 3, 4, 5].map((rating) => element('rate-' + rating));
      const previous = element('previous');
      const next = element('next');
      const download = element('download');
      const progress = element('progress');
      progress.max = items.length;

      function showStorageFailure() {
        storageStatus.textContent = 'Progress stays in this tab. Download your ratings before closing it.';
      }

      let saved;
      try {
        saved = localStorage.getItem(ratingKey);
      } catch {
        showStorageFailure();
      }
      if (saved) {
        try {
          const file = JSON.parse(saved);
          if (file?.schemaVersion === 1 && Array.isArray(file.ratings)) {
            const ids = new Set(items.map(({ id }) => id));
            for (const entry of file.ratings) {
              if (ids.has(entry?.id) && Number.isInteger(entry.rating) && entry.rating >= 1 && entry.rating <= 5) {
                ratings.set(entry.id, entry.rating);
              }
            }
            if (typeof file.rater === 'string') rater.value = file.rater;
          }
        } catch { /* Invalid or outdated saved data can be replaced by new ratings. */ }
      }

      function ratingsFile() {
        const name = rater.value.trim();
        return {
          schemaVersion: 1,
          ...(name ? { rater: name } : {}),
          ratings: items.filter(({ id }) => ratings.has(id)).map(({ id }) => ({ id, rating: ratings.get(id) })),
        };
      }

      function persist() {
        try {
          localStorage.setItem(ratingKey, JSON.stringify(ratingsFile()));
          storageStatus.textContent = '';
        } catch {
          showStorageFailure();
        }
      }

      let index = 0;
      function updateProgress() {
        const selected = ratings.get(items[index].id);
        buttons.forEach((button, offset) => button.setAttribute('aria-pressed', String(selected === offset + 1)));
        progress.value = ratings.size;
        progressText.textContent = 'Snippet ' + (index + 1) + ' of ' + items.length + ' · ' + ratings.size + ' rated';
        download.setAttribute('aria-disabled', String(ratings.size === 0));
      }

      function showItem(position) {
        index = position;
        const { codeHtml, lineCount, startLine } = items[index];
        const source = element('source');
        source.innerHTML = codeHtml.replaceAll('\\0', '<span data-source-null></span>');
        // HTML parsing drops null characters. Restore them as DOM text.
        if (codeHtml.includes('\\0')) {
          for (const marker of source.querySelectorAll('[data-source-null]')) {
            marker.replaceWith(document.createTextNode('\\0'));
          }
        }
        element('line-numbers').textContent = Array.from({ length: lineCount }, (_, offset) => startLine + offset).join('\\n');
        element('snippet').scrollTop = 0;
        element('snippet').scrollLeft = 0;
        previous.setAttribute('aria-disabled', String(index === 0));
        next.setAttribute('aria-disabled', String(index === items.length - 1));
        updateProgress();
      }

      function move(offset) {
        const position = index + offset;
        if (position >= 0 && position < items.length) showItem(position);
      }

      function rate(rating) {
        ratings.set(items[index].id, rating);
        persist();
        updateProgress();
      }

      buttons.forEach((button, offset) => button.addEventListener('click', () => rate(offset + 1)));
      previous.addEventListener('click', () => move(-1));
      next.addEventListener('click', () => move(1));
      rater.addEventListener('input', persist);
      download.addEventListener('click', () => {
        if (ratings.size === 0) return;
        const blob = new Blob([JSON.stringify(ratingsFile(), null, 2) + '\\n'], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'ratings.json';
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      });

      element('controls').addEventListener('keydown', (event) => {
        if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.target?.isContentEditable || event.target?.matches?.('input, textarea, select')) return;
        const key = event.key.toLowerCase();
        if (/^[1-5]$/.test(key) && !event.repeat) rate(Number(key));
        else if (['arrowleft', 'arrowup', 'k'].includes(key)) move(-1);
        else if (['arrowright', 'arrowdown', 'j'].includes(key)) move(1);
        else return;
        event.preventDefault();
      });

      const firstUnrated = items.findIndex(({ id }) => !ratings.has(id));
      showItem(firstUnrated === -1 ? 0 : firstUnrated);
      element('quiz').hidden = false;
    })();
  </script>
</body>
</html>`;
}
