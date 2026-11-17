// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

/**
 * Whale documentation site.
 *
 * Every page lives in the root `docs/` folder: that folder is the single source of
 * truth for the documentation set (it is the exact folder that used to live in the
 * engine repository). Starlight's own loader is pinned to `src/content/docs`, so
 * this config registers the `docs` collection itself and points it at `./docs`.
 *
 * Images referenced from the markdown are resolved and optimised by Astro's own
 * image pipeline (they end up under `/_astro/`), so no extra asset copying is
 * needed.
 */

export default defineConfig({
  site: 'https://uskilyx.github.io',
  base: '/whale-website',
  trailingSlash: 'always',
  integrations: [
    starlight({
      title: 'Whale',
      description:
        'Whale is a C++23 game engine: a multi-backend RHI, deferred renderer, ' +
        'GPU-driven visibility, animation, physics, navigation, audio, networking ' +
        'and a headless test lane.',
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/uskilyx/whale',
        },
      ],
      editLink: {
        // Starlight appends the page's path within the collection, which here is
        // already prefixed with `docs/`.
        baseUrl: 'https://github.com/uskilyx/whale-website/edit/main/',
      },
      lastUpdated: false,
      customCss: ['./src/styles/theme.css'],
      components: {
        // The landing page uses its own hero, so the default splash chrome is replaced.
        Hero: './src/components/Hero.astro',
        Footer: './src/components/Footer.astro',
      },
      sidebar: [
        { label: 'Start here', collapsed: false, items: [
          { label: 'What is Whale', link: '/', slug: 'index' },
          { label: 'Getting started', link: '/guides/getting-started/' },
          { label: 'Project layout', link: '/guides/project-layout/' },
          { label: 'Your first scene', link: '/guides/first-scene/' },
          { label: 'Testing and CI', link: '/testing/' },
          { label: 'Conventions', link: '/conventions/' },
          { label: 'Known gaps and limits', link: '/known-gaps/' },
        ] },
        { label: 'Rendering', collapsed: true, items: [
          { label: 'Architecture', link: '/architecture/' },
          { label: 'RHI hardening', link: '/rhi-hardening/' },
          { label: 'RHI v2 seam', link: '/rhi-v2/' },
          { label: 'RHI v11', link: '/rhi-v11/' },
          { label: 'Deferred lighting', link: '/deferred/' },
          { label: 'Screen space', link: '/screen-space/' },
          { label: 'Shadows', link: '/pcss-shadows/' },
          { label: 'Lux importance / shadows', link: '/lux/' },
          { label: 'Strata visibility', link: '/strata/' },
          { label: 'Strata HZB', link: '/strata-hzb/' },
          { label: 'Strata geometry pages', link: '/strata-pages/' },
          { label: 'Glint probes', link: '/glint/' },
          { label: 'Glint world', link: '/glint-world/' },
          { label: 'Rivet temporal', link: '/rivet/' },
          { label: 'Toon / NPR', link: '/toon/' },
          { label: 'Sky atmosphere', link: '/sky-atmosphere/' },
          { label: 'Volumetric clouds', link: '/volumetric-clouds/' },
          { label: 'Local fog volumes', link: '/local-fog-volumes/' },
          { label: 'Lightmaps', link: '/lightmaps/' },
          { label: 'Ambient volumes', link: '/ambient-volumes/' },
          { label: 'Ray tracing', link: '/raytracing/' },
          { label: 'Virtual texturing', link: '/virtual-texturing/' },
          { label: 'Frame graph / MRT', link: '/framegraph-mrt/' },
        ] },
        { label: 'Simulation', collapsed: true, items: [
          { label: 'ECS', link: '/ecs/' },
          { label: 'Animation', link: '/animation/' },
          { label: 'Animation graph editor', link: '/animation-graph-editor/' },
          { label: 'Control rig', link: '/control-rig/' },
          { label: 'Visage / faces', link: '/visage/' },
          { label: 'Cloth', link: '/cloth/' },
          { label: 'Physics', link: '/physics/' },
          { label: 'Destruction', link: '/destruction/' },
          { label: 'Vehicles', link: '/vehicles/' },
          { label: 'Navigation', link: '/navigation/' },
          { label: 'Behavior trees', link: '/behavior-trees/' },
          { label: 'Keystone slots', link: '/keystone/' },
          { label: 'ECS', link: '/ecs/' },
          { label: 'World streaming', link: '/mosaic/' },
          { label: 'Terrain heightfield', link: '/terrain-heightfield/' },
        ] },
        { label: 'Audio, net, scripting', collapsed: true, items: [
          { label: 'Audio', link: '/audio/' },
          { label: 'Audio DSP', link: '/audio-dsp/' },
          { label: 'Audio spatial', link: '/audio-spatial/' },
          { label: 'Audio cadence', link: '/audio-cadence/' },
          { label: 'Networking', link: '/networking/' },
          { label: 'Replication', link: '/networking-replication/' },
          { label: 'Lag compensation', link: '/networking-lagcomp/' },
          { label: 'Relay', link: '/relay/' },
          { label: 'Replay', link: '/replay/' },
          { label: 'Scripting host', link: '/scripting-host/' },
          { label: 'Script VM', link: '/script-vm/' },
          { label: 'Gameplay scripting', link: '/gameplay-scripting/' },
          { label: 'MCP bridge', link: '/mcp/' },
          { label: 'Game MCP', link: '/game-mcp/' },
        ] },
        { label: 'Tools and pipeline', collapsed: true, items: [
          { label: 'Editor', link: '/editor/' },
          { label: 'Asset import', link: '/asset-import/' },
          { label: 'Asset reload', link: '/asset-reload/' },
          { label: 'Runtime assets', link: '/runtime-assets/' },
          { label: 'Cooked format', link: '/cooked-format/' },
          { label: 'Cooker', link: '/cooker/' },
          { label: 'Texture upload', link: '/texture-upload/' },
          { label: 'Content generation', link: '/contentgen/' },
          { label: 'Localization', link: '/localization/' },
          { label: 'Color pipeline', link: '/color-pipeline/' },
          { label: 'Quality presets', link: '/quality-presets/' },
          { label: 'Golden images', link: '/golden-images/' },
          { label: 'Verification', link: '/verification/' },
          { label: 'Crash telemetry', link: '/crash-telemetry/' },
          { label: 'Rust tools', link: '/rust-tools/' },
          { label: 'Plugin ABI', link: '/plugin-abi/' },
          { label: 'Same-scene harness', link: '/same-scene/' },
        ] },
        { label: 'Design notes and ADRs', collapsed: true, items: [
          { autogenerate: { directory: 'design' } },
        ] },
        { label: 'Guides', collapsed: true, items: [
          { autogenerate: { directory: 'guides' } },
        ] },
        { label: 'Architecture decisions', collapsed: true, items: [
          { autogenerate: { directory: 'adr' } },
        ] },
      ],
    }),
  ],
});