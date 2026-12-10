# Development guide

[Back to the README](../README.en.md) · [简体中文](development.md)

## Run locally

Use Node.js 22.12 or later and pnpm 10. From the repository root, run

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open the local URL in Chromium or Safari. On the first run, the Node.js preparation script downloads two PaddleOCR ONNX models, verifies their SHA-256 digests, and caches the files under `public/models/`. Subsequent runs reuse verified files. The browser loads the models from the site and runs inference locally. Recordings, screenshots, and recognition evidence are stored in the browser's IndexedDB.

For an offline build, put the two original tar archives in one directory and run `pnpm prepare:models --archive-dir /path/to/archives` before starting the dev server or building. The archive names and digests are in the [model manifest](../src/model-assets.json).

## How recognition works

1. **Decode frames.** Mediabunny reads the local video track and WebCodecs delivers frames in display order. A screenshot supplies one frame. The scheduler distributes frames to the available workers and saves results in batches. Each piece of evidence identifies its file, frame number, and timestamp.
2. **Read names.** PP-OCRv5 Mobile detects text regions across the frame. Perspective cropping, batched recognition, and CTC decoding produce text. The first inference worker prefers WebGPU and falls back to WebAssembly on the CPU. Additional workers use the CPU. Each worker reuses its model sessions and takes the next available frame when idle.
3. **Match entries.** The matcher normalizes text, filters placeholders, UI controls, and headings next to progress counts, then tries exact and edit-distance matches. A recognized category heading can narrow the candidates. A line becomes evidence for an entry when it identifies a single candidate.
4. **Detect collected icons.** The icon region is inferred from the text boxes and row spacing. The app compares HSV values with the surrounding background and checks the spatial distribution of colored pixels in pale icons. By default, a unique match above 50% text confidence can supply evidence. Above 65%, a colored icon can mark the entry as collected. Both thresholds are adjustable.

The catalog and its images come from the same Wiki commit, and each project pins its catalog version at creation. The model files and dictionaries are checked against their manifest. [Recognition code](../src/recognition/) · [Model manifest](../src/model-assets.json) · [Catalog sync](../scripts/sync-catalog.mjs)

## Journal format

The journal’s `version` field identifies its file format and `dataVersion` identifies the catalog data. Entries map to Wiki categories and string IDs, including recipe IDs for dishes and plant IDs for crop variants and flowers. Importing preserves wishlists, crafting quantities, creature stars, and entries absent from the project catalog for subsequent exports. [Wiki journal format](https://github.com/jesongit/planet_wiki/blob/main/src/lib/journal-backup.ts)

## Build and deploy

In the GitHub repository, select **Settings → Pages → Build and deployment → Source → GitHub Actions**. Pushing to `main` runs the tests, prepares the models, builds the site, and publishes `dist/`. Open the site URL in the workflow's `deploy` job. To redeploy, choose **Actions → Deploy to GitHub Pages → Run workflow** and select `main`. [Pages workflow](../.github/workflows/pages.yml)

The build reads the base path from Pages. Project URLs use hash routing, for example `/planet-recognition/#/projects/<project-id>`. Opening or refreshing a project URL loads the site and reads the project from that browser's local storage.

To build and preview locally, run

```sh
pnpm run build
pnpm run preview
```

Use HTTPS for deployment or `localhost` for development. Startup checks the secure context, WebCodecs, workers, OffscreenCanvas, IndexedDB, and inference support. Video playback also depends on the device's available codecs.

## Development and tests

The tests are written in TypeScript and run with Vitest. Unit tests exercise the production name matcher and model preparation code. Browser integration tests use Playwright to drive Chromium through IndexedDB quota rollback, journal exchange, live results, and worker recovery. The repository includes a synthetic three-frame video for the recovery tests.

```sh
pnpm typecheck                                 # Strict type checks for the app, configs, and tests
pnpm format                                    # Format project code with Biome
pnpm lint                                      # Run static analysis
pnpm check                                     # Run the same formatting, import and lint checks as CI
pnpm check:fix                                 # Apply formatting and safe automatic fixes
pnpm test:unit                                 # Unit tests
pnpm test:watch                                # Re-run unit tests while editing
pnpm exec playwright-core install chromium     # Install Chromium once
pnpm test                                      # All public tests
pnpm test:browser                               # Browser integration tests only
```

On Linux, use `pnpm exec playwright-core install --with-deps chromium` if system libraries are missing. Set `CHROMIUM_PATH` to use an existing Chromium executable. Pull requests targeting `main` and pushes to `main` run both suites and a production build that includes TypeScript checking. CI then runs both OCR models on the synthetic clip.

### Local recording tests

To test frame decoding, model inference, and timestamp-based evidence retrieval on your own recording, run

```sh
pnpm prepare:models
RECORDING_PATH=/path/to/clip.mp4 pnpm test:recordings foundation
```

The fixed-frame OCR, category counts, and UI review checks use annotations from a specific reference recording. Maintainers with that recording can put it at `input/PixPin_2026-12-08_16-49-03.mp4` with its matching `.expected.json` file, or set `RECORDING_PATH` and `EXPECTED_PATH`. Run `pnpm build` followed by `pnpm test:recordings`. Append a filename to select a suite, for example `pnpm test:recordings recognition`. UI, background, and real-media recovery tests use FFmpeg. Set `FFMPEG_PATH` to select an executable. Keep private recordings, screenshots, and journals on your own machine.

For segmented acceptance runs, use a dedicated directory to retain intermediate evidence. The example uses a POSIX shell. Segment indices start at zero.

```sh
export EVIDENCE_DIR=/path/to/work/parts
pnpm test:evidence task-parts                         # Prepare segments and verify pixels and timestamps
PARTS=0,1 pnpm test:evidence task-parts               # Repeat for all segment indices in the manifest
PARTS=progress pnpm test:evidence task-parts          # Inspect completed frames
PARTS=summary pnpm test:evidence task-parts           # Compare totals once all frames are available
FRAMES_OUTPUT=/path/to/reference.json pnpm test:recordings recognition
REFERENCE_FRAMES=/path/to/reference.json REPLAY_DIR=/path/to/new-output pnpm test:evidence task-colors
```

Run `pnpm sync:catalog` to update the upstream catalog snapshot.

## Releases and offline updates

For a release, set the three-part numeric version in `package.json` and prepend its date and player-facing changes to `src/pwa/releases.json`. Keep previous entries so players can see every change since their last version. The build validates the ordering and generates a small announcement in `version.json` and a separate resource manifest with SHA-256 digests.

Test the production build over HTTPS or localhost. After initialization, My Projects → About shows offline readiness. The app, catalog and inference resources are prepared for offline use. Catalog thumbnails are cached as players view them. Subsequent launches check the announcement. The running version switches after the player accepts and verification finishes. Models are reused by model version and project data stays in IndexedDB.
