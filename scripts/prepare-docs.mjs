/**
 * Normalises the documentation set for the website.
 *
 * The docs came from the engine repository as plain GitHub-flavoured Markdown:
 * no frontmatter, links written as `[x](other-page.md)`, images written as
 * relative paths. This script is run by `npm run prepare-docs` (and before every
 * build) and makes the minimum changes the site needs:
 *
 * 1. every `.md`/`.mdx` page gets a frontmatter block with a `title`, taken from
 *    the page's own first `#` heading or derived from its filename;
 * 2. every `[x](page.md)` and `![x](page.md)` reference is rewritten to the
 *    Starlight URL for that page (`/whale-website/page/`), so links resolve.
 *
 * It is idempotent: running it twice changes nothing the second time. It also
 * prints what it did, so a review can see the diff it caused.
 *
 * Image references (`screenshots/foo.png`) are deliberately left untouched:
 * the `copyDocsAssets` integration in astro.config.mjs copies the whole docs
 * tree into the build output, so those relative paths resolve as written.
 */
import { readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative, dirname, basename, extname } from 'node:path';

const DOCS = new URL('../docs/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const BASE = '/whale-website';

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else if (/\.mdx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** `foo-bar-baz.md` -> `Foo Bar Baz` */
function titleFromFilename(name) {
  return name
    .replace(/\.mdx?$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

/** The page's own first `# ` heading, if it has one outside a code fence. */
function headingTitle(body) {
  let inFence = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^#\s+(.+?)\s*$/.exec(line);
    if (m) return m[1].replace(/\s+$/, '');
  }
  return null;
}

function splitFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { frontmatter: null, body: text, raw: '' };
  return { frontmatter: m[1], body: text.slice(m[0].length), raw: m[0] };
}

function hasTitle(frontmatter) {
  return frontmatter !== null && /^title\s*:/m.test(frontmatter);
}

const files = await walk(DOCS);
const stats = { titled: 0, linked: 0 };

for (const file of files) {
  const original = await readFile(file, 'utf8');
  let { frontmatter, body } = splitFrontmatter(original);
  let changed = false;

  // 1. title
  if (!hasTitle(frontmatter)) {
    const title = headingTitle(body) ?? titleFromFilename(basename(file));
    const escaped = title.replace(/"/g, '\\"');
    const block = frontmatter === null ? `title: "${escaped}"\n` : `${frontmatter}\ntitle: "${escaped}"\n`;
    // Rebuild: frontmatter (if any) + title, then the original body.
    const newText = `---\n${block}---\n${body}`;
    await writeFile(file, newText, 'utf8');
    stats.titled++;
    changed = true;
    // Re-split so the link pass below sees the updated text.
    ({ frontmatter, body } = splitFrontmatter(await readFile(file, 'utf8')));
  }

  // 2. page links: [x](page.md) and [x](./page.md) and [x](../page.md)
  let text = changed ? await readFile(file, 'utf8') : original;
  const rewritten = text.replace(
    /(!?\[[^\]]*?\])(\([^)]+\.mdx?\))/g,
    (match, label, target) => {
      // Only page links: skip images (they keep their relative path) and any
      // link that already points at the built site.
      if (label.startsWith('![')) return match;
      if (/\(\s*<?(https?:|\/whale-website\/|#)/.test(target)) return match;

      const [path, anchor] = target.slice(1, -1).split('#');
      const clean = path.replace(/^\.\//, '');
      const slug = clean
        .replace(/\.mdx?$/, '')
        .replace(/\/index$/, '')
        .replace(/^index$/, '');
      const url = slug === '' ? `${BASE}/` : `${BASE}/${slug}/`;

      // The visible text was written for a Markdown reader ("see cooked-format.md");
      // on a site it should read "see cooked-format".
      const newLabel = label.replace(/\.mdx?(?=[\])])/g, '');
      return `${newLabel}(${url}${anchor ? `#${anchor}` : ''})`;
    }
  );
  if (rewritten !== text) {
    await writeFile(file, rewritten, 'utf8');
    stats.linked++;
  }

  // 3. Fix image references that pointed outside the docs tree when the set lived
  //    in the engine repository. `screenshots/` now sits at the docs root, so a
  //    page *at the root* that wrote `../screenshots/x.png` (meaning its repo
  //    sibling) must become `screenshots/x.png`; pages in a subdirectory keep
  //    their `../screenshots/` path, which already resolves. The golden baseline
  //    that lived in tests/golden/ has been copied in as
  //    `screenshots/golden-pbr-headless.png`.
  let text2 = stats.linked > 0 || changed ? await readFile(file, 'utf8') : original;
  let fixed = text2;
  const depth = relative(DOCS, file).split(/[\\/]/).length - 1;
  if (depth === 0) {
    fixed = fixed.replace(/!\[([^\]]*)\]\(\.\.\/screenshots\//g, '![$1](screenshots/');
  }
  fixed = fixed.replace(/!\[([^\]]*)\]\(\.\.\/tests\/golden\/pbr_headless\.png\)/g,
    '![$1](screenshots/golden-pbr-headless.png)');
  if (fixed !== text2) {
    await writeFile(file, fixed, 'utf8');
    stats.linked++;
  }

  // 4. second pass (idempotent): strip a leftover ".md" from the visible text of
  //    links already rewritten on a previous run.
  const text3 = stats.linked > 0 || changed ? await readFile(file, 'utf8') : original;
  const labelsFixed = text3.replace(
    /(!?\[[^\]]*?\])(\(\s*\/whale-website\/[^)]*\))/g,
    (match, label, target) => `${label.replace(/\.mdx?(?=[\])])/g, '')}${target}`
  );
  if (labelsFixed !== text3) {
    await writeFile(file, labelsFixed, 'utf8');
    stats.linked++;
  }

  // 5. Links the docs write to a top-level page whose file actually lives in a
  //    subdirectory. `guides/` holds the walkthroughs, so a link to
  //    `/whale-website/project-layout/` must be `/whale-website/guides/project-layout/`.
  const knownSubdirs = ['guides', 'design', 'adr', 'bench'];
  const text4 = stats.linked > 0 || changed ? await readFile(file, 'utf8') : original;
  const moved = text4.replace(
    /\]\(\/whale-website\/([^)\s]*)\)/g,
    (match, slug) => {
      const clean = slug.replace(/\/+$/, '');
      if (clean.startsWith('guides/') || clean.startsWith('design/') ||
          clean.startsWith('adr/') || clean.startsWith('bench/')) return match;
      // Only move a slug that is a real page in one of those folders.
      for (const sub of knownSubdirs) {
        if (existsSync(join(DOCS, sub, `${clean}.md`)) ||
            existsSync(join(DOCS, sub, `${clean}.mdx`))) {
          return match.replace(`](/whale-website/`, `](/whale-website/${sub}/`);
        }
      }
      return match;
    }
  );
  if (moved !== text4) {
    await writeFile(file, moved, 'utf8');
    stats.linked++;
  }
}

console.log(
  `prepare-docs: ${files.length} pages scanned, ` +
    `${stats.titled} titles added, ${stats.linked} pages had links rewritten.`
);