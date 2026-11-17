import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { docsSchema } from '@astrojs/starlight/schema';

/**
 * The documentation set lives in the repository's root `docs/` folder (the same
 * folder that used to be part of the engine repository), not in Starlight's
 * default `src/content/docs`. This registers the `docs` collection Starlight
 * renders and points the glob loader at that folder.
 *
 * The trade-off is `lastModified` dates, which Starlight can only compute for
 * files under its default content folder; they are disabled in astro.config.mjs.
 */
export const collections = {
  docs: defineCollection({
    loader: glob({
      pattern: ['**/*.md', '**/*.mdx', '!**/_*'],
      base: './docs',
    }),
    schema: docsSchema(),
  }),
};