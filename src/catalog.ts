/** 读取发布包中的 Wiki 快照，并在 IndexedDB 保留任务引用的各版本。 */
import { openDB } from "idb";

/** 游戏图鉴的首版分类键。 */
export type Category = "plants" | "creatures" | "materials" | "cooking";

/** Wiki 快照中供校对和统计使用的图鉴。 */
export interface CatalogItem {
  /** Wiki 物品 ID。 */
  id: number;
  /** 游戏内原名。 */
  name: string;
  /** 大分类键。 */
  category: Category;
  /** 同版本专题数据或分组记录提供的小分类。 */
  subcategory: string;
  /** 发布包中的相对图标路径。 */
  icon: string;
}

/** 同一次提交生成的完整识别词库与展示数据。 */
export interface Catalog {
  /** 来源 Git 提交。 */
  sha: string;
  /** 分类键及 Wiki 展示名。 */
  categories: Array<{ key: Category; name: string }>;
  /** 识别范围内的有效条目。 */
  items: CatalogItem[];
  /** 分组标题对应的有效成员总数。 */
  groupTotals: Record<string, number[]>;
}

/** 按提交读取词库；新任务使用部署资源声明的版本，历史任务可指定旧版本。
 * @param {string} requestedSha 历史任务引用的提交，可省略。
 * @returns {Promise<Catalog>} 完整校验并缓存的图鉴快照。
 */
export async function loadCatalog(requestedSha?: string): Promise<Catalog> {
  const db = await openDB("planet-catalog", 1, {
    upgrade(database) {
      database.createObjectStore("versions", { keyPath: "sha" });
      database.createObjectStore("settings");
    },
  });
  try {
    let sha = requestedSha;
    if (!sha) {
      try {
        const current = await fetch(import.meta.env.BASE_URL + "catalog/current.json", { cache: "no-cache" });
        if (!current.ok) throw new Error("无法读取图鉴版本");
        sha = (await current.json()).sha;
      } catch (error) {
        sha = await db.get("settings", "current");
        if (!sha) throw error;
      }
    }
    if (!sha || !/^[0-9a-f]{40}$/.test(sha)) throw new Error("图鉴版本标识无效");
    const cached: Catalog | undefined = await db.get("versions", sha);
    if (cached) {
      if (!requestedSha) await db.put("settings", sha, "current");
      return cached;
    }
    const response = await fetch(import.meta.env.BASE_URL + "catalog/" + sha + "/catalog.json");
    if (!response.ok) throw new Error("无法取得图鉴版本 " + sha);
    const catalog: Catalog = await response.json();
    if (catalog.sha !== sha || !catalog.items?.length || !catalog.categories?.length || !catalog.groupTotals) {
      throw new Error("图鉴资源不完整");
    }
    // 完整快照入库后再切换版本，保留历史任务所用快照。
    const tx = db.transaction(["versions", "settings"], "readwrite");
    await tx.objectStore("versions").put(catalog);
    if (!requestedSha) await tx.objectStore("settings").put(sha, "current");
    await tx.done;
    return catalog;
  } finally {
    db.close();
  }
}
