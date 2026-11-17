# whale-website

Whale documentation and website.

The whole documentation set lives in [`docs/`](./docs) — 213 pages covering the
renderer, simulation, pipeline, tooling and design notes. The site is built with
[Astro](https://astro.build) and [Starlight](https://starlight.astro.build).

## Build

```bash
npm install
npm run build      # output in dist/
npm run dev        # local preview at http://localhost:4321
```

## How it is laid out

| Path | What it is |
|---|---|
| `docs/` | Every documentation page, plus the landing page at `docs/index.md` |
| `src/components/` | The landing page hero and the site footer |
| `src/content.config.ts` | Registers Starlight's `docs` collection, pointed at `docs/` |
| `astro.config.mjs` | Site config and the sidebar |
| `scripts/prepare-docs.mjs` | Adds front matter and rewrites links; run before every build |

The docs were moved here from the engine repository, so they arrived as plain
GitHub-flavoured Markdown with no front matter. `scripts/prepare-docs.mjs` runs
before every build (via the `prebuild` script in `package.json`) and is
idempotent: it gives every page a `title` and rewrites `[x](page.md)` links to
site URLs. Re-run it by hand with `npm run prepare-docs`.

## Licence

Engine code is under [MIT](./LICENSE-MIT). Documentation is under
[CC BY 4.0](./LICENSE-DOCS).