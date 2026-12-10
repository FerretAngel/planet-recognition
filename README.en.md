# Planet Recognition · 星布谷地图鉴助手

![Planet Recognition turns screenshots and recordings into a collection checklist in your browser, with no media uploads.](docs/project-banner.png)

Turn a recording or screenshots of your in-game catalog in 星布谷地 into a checklist of items you’ve collected. Capture a few rows of a single category and add more to the same project later. Recognition runs in your browser.

**[Open the web app](https://ferretangel.github.io/planet-recognition/)** · [Getting started](#getting-started) · [简体中文](README.md)

![The drinks section of the in-game dishes catalog, with a blue box around the name 馥郁瓜果茶.](docs/recognition-example.png)

Keep the icons and names in view when recording. After recognition, select **结果** on an item’s card to see the original frame. Here the blue box marks the name the app read: 馥郁瓜果茶.

## Getting started

1. **Capture the entries you want to track.** Browse the in-game catalog and keep each item’s name and icon visible together. You can start partway down the list or take a screenshot. The app covers creatures, plants, dishes, furniture, clothing, and miscellaneous items.
2. **Add your media and start recognition.** The web app opens an initial project (初始项目). Choose **添加素材** to add recordings or screenshots, then **全部开始** to start. Add future captures to this project, or create another under **我的项目** for a different save.
3. **Review your collection.** Under the **全部** (all) category, select **已收集** to see your collection. You can also look up entries by name or category. If an icon was obscured or a result looks wrong, open **结果** to see the source frame. Use **收集** to mark the item or **取消收集** to unmark it. Your edits take precedence over later recognition results.

Open My Projects → About to see the installed version, release notes and installation options. After the first online launch, wait until About shows that offline recognition is ready. You can then reopen projects and process recordings offline. Catalog thumbnails are cached as you browse.

## How recognition works

OCR reads the text and assigns it a confidence score. The app normalizes the text, filters out placeholders and interface labels, then looks up each name in the catalog. For example, if OCR reads 龙舌兰丛 as 龙舌兰从, an exact lookup fails, but fuzzy matching can still find the catalog name one character away. The candidate keeps the original OCR confidence score.

```mermaid
flowchart TD
    read["Read text and confidence from a frame or screenshot"] --> exact{"Exact match for<br/>the normalized name?"}
    exact -->|Yes| color["Check the icon color above each candidate name"]
    exact -->|No| fuzzy["Find the closest names by edit distance"]
    fuzzy -->|Candidates found| color
    fuzzy -->|No candidates| skip["Skip this match"]
    color --> accept{"Above the low threshold<br/>with one candidate in context?"}
    accept -->|No| skip
    accept -->|Yes| record["Link the source frame to the entry"]
    record -->|Above the high threshold with a colored icon| mark["Mark as collected"]
```

Fuzzy matching applies only to names made up of at least two Chinese characters. It allows one insertion, deletion, or substitution for OCR text of 2–5 characters and up to two edits for longer text. Ties are kept. If the category visible in the frame cannot resolve a tie, the app skips that match. Exact and fuzzy matches use the same thresholds: by default, a unique match above **50%** text confidence counts as evidence. Automatic collection requires confidence above **65%** and a colored icon. Both thresholds are adjustable in recognition settings.

## Save and exchange progress

Projects stay in the browser you used to create them. After a refresh or close, interrupted tasks resume from their saved frames when you reopen the app. Keep the original media in the project to revisit source frames. Open **空间管理** to see what’s taking up space and choose what to remove.

To move your checklist to another device or exchange progress with the [Wiki journal](https://github.com/jesongit/planet_wiki), choose **导出数据** to save a JSON file. In the destination project, choose **导入数据** and review the counts of entries to add and remove before confirming. The app imports v3 and v4 journals and exports v4. A journal carries collection progress. Recordings, screenshots, and frame evidence stay in the original browser. Keep a separate copy of any source files you need before clearing site data.

## Local development

From the repository root, use Node.js 22.12 or later and pnpm 10 to run:

```sh
pnpm install --frozen-lockfile
pnpm dev
```

The [development guide](docs/development.en.md) covers recognition, model preparation, builds, deployment, and recording tests. The project code is available under the [MIT License](LICENSE).
