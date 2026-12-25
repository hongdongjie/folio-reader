import type { Chapter } from "@/contracts/domain";

export type ChapterCheckState = "unchecked" | "indeterminate" | "checked";
export type ChapterViewMode = "tree" | "flat";

export interface ChapterTreeNode {
  chapter: Chapter;
  index: number;
  level: number;
  parentId: string | null;
  childIds: string[];
  subtreeIds: string[];
  subtreeBlockCount: number;
  hasChildren: boolean;
}

export interface ChapterTreeModel {
  nodes: ChapterTreeNode[];
  nodeMap: Map<string, ChapterTreeNode>;
  rootIds: string[];
  hasHierarchy: boolean;
  maxLevel: number;
  inferredFromTitles: boolean;
}

export interface NodeSelectionStats {
  state: ChapterCheckState;
  selectedCount: number;
  totalCount: number;
}

export interface SelectionSummary {
  selectedCount: number;
  totalCount: number;
  totalBlocks: number;
  summarizedSelectedCount: number;
}

const PART_TITLE_RE =
  /^(?:第\s*[零一二三四五六七八九十百千万\d]+\s*(?:部分|部|编|卷|辑|篇)|(?:part|book|volume)\s+[ivxlcdm\d]+)(?=$|[\s:：·\-—.、])/i;

const CHAPTER_TITLE_RE =
  /^(?:第\s*[零一二三四五六七八九十百千万\d]+\s*[章回]|(?:chapter|chap\.?)\s+\d+)(?=$|[\s:：·\-—.、])/i;

const DECIMAL_SECTION_RE = /^(\d+(?:\.\d+)+)(?=$|[\s:：·\-—、\u4e00-\u9fff])/;

const NUMBERED_BODY_CHAPTER_RE =
  /^(?:第\s*[零一二三四五六七八九十百千万\d]+\s*(?:部分|部|编|卷|辑|篇|章|节|回|讲|课|单元)|(?:part|book|volume|chapter|chap\.?|ch\.?|section|sec\.?|unit|lesson)\s+[ivxlcdm\d]+|\d+(?:\.\d+)*(?=\s|[.、:：·\-—]))/i;

const AUTO_SPINE_TITLE_RE = /^第\s*\d+\s*节$/;

const SEP_AFTER = "(?=$|[\\s:：·\\-—–/|(\\[（【])";
const SEP_OR_CONJ_AFTER = "(?=$|[\\s:：·\\-—–/|(\\[（【与及和])";

function spacedCjk(phrase: string): string {
  const chars = Array.from(phrase);
  let out = "";
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    const escaped = ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (i > 0 && /[\u4e00-\u9fff]/.test(chars[i - 1]) && /[\u4e00-\u9fff]/.test(ch)) {
      out += "\\s*";
    }
    out += escaped;
  }
  return out;
}

const CN_EDITION_PREFIX =
  "(?:(?:简体中文版|中文简体版|繁体中文版|中文版|中译本|英文版|英文原版|新版|再版|修订版|增订版|典藏版|精装版|纪念版|普及版|原版|第\\s*[零一二三四五六七八九十\\d]+\\s*版)\\s*)?";
const CN_PREFACE_ROLE_PREFIX =
  "(?:(?:作者|译者|编者|主编|出版|出版社|丛书|推荐|名家|名人|专家|导读|原|总|自|代|译)\\s*)?";
const CN_POSTSCRIPT_ROLE_PREFIX =
  "(?:(?:作者|译者|编者|主编|出版|出版社|译|后)\\s*)?";
const CN_ORDINAL_OPT =
  "(?:\\s*(?:[零一二三四五六七八九十\\d]+|[（(][零一二三四五六七八九十\\d]+[）)]))?";

const CN_AUXILIARY_UNAMBIGUOUS_TERMS = [
  // Praise & endorsements
  "推荐语",
  "各界推荐",
  "各方推荐",
  "名家推荐",
  "名人推荐",
  "专家推荐",
  "大咖推荐",
  "媒体推荐",
  "编辑推荐",
  "重磅推荐",
  "媒体评论",
  "媒体赞誉",
  "各方赞誉",
  "各界赞誉",
  "赞誉",
  "推荐词",
  "推荐辞",
  "荐语",
  "各方好评",
  "好评如潮",
  "精彩书评",
  // Cover, title page, copyright & book metadata
  "封面",
  "封底",
  "封二",
  "封三",
  "内封",
  "护封",
  "环衬",
  "书封",
  "书影",
  "扉页",
  "书名页",
  "题名页",
  "前扉页",
  "主书名页",
  "副书名页",
  "半书名页",
  "彩插",
  "插页",
  "版权页",
  "版权信息",
  "版权声明",
  "版权所有",
  "出版信息",
  "出版说明",
  "出版社说明",
  "版本说明",
  "版本信息",
  "图书在版编目",
  "CIP数据",
  "书目信息",
  "书籍信息",
  "内容简介",
  "内容提要",
  "图书简介",
  "本书简介",
  "作者简介",
  "作者介绍",
  "译者简介",
  "译者介绍",
  "编者简介",
  "编者介绍",
  "关于作者",
  "关于译者",
  "关于本书",
  "关于出版方",
  "关于出版社",
  "编者按",
  "编辑手记",
  "编辑的话",
  "出版者的话",
  "译者按",
  "译者说明",
  "翻译说明",
  "译者注",
  "译者的话",
  "作者的话",
  "作者说明",
  "编者说明",
  "致读者",
  "致中国读者",
  "写给读者",
  "给读者的话",
  "给中国读者的话",
  "阅读指南",
  "本书阅读指南",
  "使用说明",
  "体例说明",
  "凡例",
  "卷首语",
  "题记",
  "献辞",
  "献词",
  "题献",
  "题词",
  "文前",
  "文后",
  "文前辅文",
  "文后辅文",
  "辅文",
  "勘误表",
  "更多好书",
  "精彩试读",
  "图书试读",
  "延伸书单",
  "推荐书单",
  // Acknowledgments
  "致谢",
  "鸣谢",
  "谢辞",
  "谢词",
  "致谢辞",
  "作者致谢",
  "译者致谢",
  // Table of contents & lists
  "目录",
  "总目录",
  "简明目录",
  "详细目录",
  "全书目录",
  "总目",
  "简目",
  "目次",
  "图表目录",
  "插图目录",
  "图片目录",
  "表格目录",
  "图目录",
  "表目录",
  // Glossary & abbreviations
  "名词解释",
  "名词表",
  "常用缩略语",
  "符号说明",
  "专有名词对照表",
  // References, notes & index
  "参考文献",
  "参考书目",
  "参考资料",
  "主要参考文献",
  "本章参考文献",
  "章末参考文献",
  "引用文献",
  "文献目录",
  "延伸阅读",
  "推荐阅读",
  "扩展阅读",
  "拓展阅读",
  "进一步阅读",
  "进阶阅读",
  "相关阅读",
  "尾注",
  "脚注",
  "附注",
  "译注",
  "原注",
  "全书注释",
  "各章注释",
  "章节注释",
  "本章注释",
  "章末注释",
  "文末注释",
  "参考注释",
  "资料来源",
  "出处说明",
  "图片来源",
  "主题索引",
  "人名索引",
  "名词索引",
  "关键词索引",
  "综合索引",
  "中英文索引",
  "总索引",
];

const CN_AUXILIARY_SHORT_TERMS = [
  "版权",
  "术语",
  "注释",
  "索引",
  "书目",
  "感谢",
  "勘误",
  "铭文",
  "广告",
];

const AUXILIARY_TITLE_PATTERNS: readonly RegExp[] = [
  // Chinese preface / foreword /序 (with optional edition, role, and ordinal)
  new RegExp(
    `^${CN_EDITION_PREFIX}${CN_PREFACE_ROLE_PREFIX}(?:前\\s*言|序\\s*言|序)${CN_ORDINAL_OPT}${SEP_AFTER}`,
  ),
  // Chinese postscript / afterword / 译后记 / 跋
  new RegExp(
    `^${CN_EDITION_PREFIX}${CN_POSTSCRIPT_ROLE_PREFIX}(?:后\\s*记|跋)${CN_ORDINAL_OPT}${SEP_OR_CONJ_AFTER}`,
  ),
  // Chinese glossary / terminology / abbreviation / translation tables
  /^[\u4e00-\u9fffA-Za-z0-9\s]{0,12}(?:术\s*语(?:\s*对\s*照)?\s*表|术\s*语\s*对\s*照|词\s*汇(?:\s*对\s*照)?\s*表|缩\s*略\s*[语词]\s*表|缩\s*写\s*表|符\s*号\s*表|译\s*名(?:\s*对\s*照)?\s*表)(?=$|[\s:：·\-—–/|(\[（【与及和])/,
  // Chinese praise phrases such as 各界对《...》的赞誉
  /^(?:各方|各界|媒体|名家|名人|专家|大咖)?对(?:本书|《[^》]+》)的(?:赞誉|推荐|评价)(?=$|[\s:：·\-—–/|(\[（【])/,
  // Combined notes + references
  /^注\s*释\s*[与及和]\s*(?:参\s*考\s*文\s*献|参\s*考\s*书\s*目|资\s*料\s*来\s*源)(?=$|[\s:：·\-—–/|(\[（【])/,
  // Unambiguous Chinese front/back matter headings
  new RegExp(
    `^(?:${CN_AUXILIARY_UNAMBIGUOUS_TERMS.map(spacedCjk).join("|")})${SEP_OR_CONJ_AFTER}`,
    "i",
  ),
  // Shorter Chinese headings requiring clean boundary
  new RegExp(
    `^(?:${CN_AUXILIARY_SHORT_TERMS.map(spacedCjk).join("|")})${SEP_AFTER}`,
  ),
  /^cip(?=$|[\s:：·\-—–/|(\[（【])/i,
  // English front/back matter headings
  /^(?:(?:advance\s+)?praise(?:\s+for\b.*)?|(?:critical\s+)?acclaim(?:\s+for\b.*)?|endorsements?|blurbs?)(?=$|[\s:：·\-—–/|(\[])/i,
  /^(?:(?:front|back|book)\s+)?cover(?=$|[:：·\-—–/|(\[])/i,
  /^(?:half[\s-]?title|title\s*page|titlepage|frontispiece)(?=$|[\s:：·\-—–/|(\[])/i,
  /^(?:copyright(?:\s+(?:page|notice|info(?:rmation)?))?|colophon|imprint|publication\s+data|permissions|(?:illustration|photo|image)\s+credits|credits)(?=$|[:：·\-—–/|(\[]|\s+(?:©|\(c\)|\d{4}))/i,
  /^about\s+(?:the\s+(?:authors?|translators?|editors?|publisher)|this\s+(?:book|edition))(?=$|[\s:：·\-—–/|(\[])/i,
  /^(?:also|other\s+books|books)\s+by\b/i,
  /^(?:dedication|epigraph)(?=$|[:：·\-—–/|(\[])/i,
  /^(?:(?:author'?s|translator'?s|editor'?s|publisher'?s)\s+)?(?:preface|foreword|afterword|postscript)(?=$|[\s:：·\-—–/|(\[])/i,
  /^(?:author'?s|translator'?s|editor'?s|publisher'?s)\s+note(?=$|[\s:：·\-—–/|(\[])/i,
  /^(?:a\s+)?note\s+to\s+the\s+reader(?=$|[\s:：·\-—–/|(\[])/i,
  /^how\s+to\s+(?:use|read)\s+this\s+book(?=$|[\s:：·\-—–/|(\[])/i,
  /^acknowledg(?:e)?ments?(?=$|[\s:：·\-—–/|(\[])/i,
  /^(?:(?:brief|full|detailed)\s+)?(?:table\s+of\s+)?contents(?=$|[:：·\-—–/|(\[])/i,
  /^toc(?=$|[:：·\-—–/|(\[])/i,
  /^list\s+of\s+(?:figures|tables|illustrations|maps|charts|plates|abbreviations|acronyms|symbols)(?=$|[\s:：·\-—–/|(\[])/i,
  /^(?:glossary(?:\s+of\s+terms)?|abbreviations|acronyms|nomenclature)(?=$|[\s:：·\-—–/|(\[])/i,
  /^(?:selected\s+)?(?:references|bibliography|works\s+cited|further\s+reading|suggested\s+reading|recommended\s+reading|reading\s+list)(?=$|[:：·\-—–/|(\[]|\s+and\b)/i,
  /^(?:endnotes|footnotes|chapter\s+notes|notes\s+and\s+references)(?=$|[\s:：·\-—–/|(\[])/i,
  /^notes(?=$|[:：·\-—–/|(\[]|\s+(?:and|to|for)\b)/i,
  /^(?:(?:subject|name|author|general|topic|comprehensive)\s+)?index(?=$|[:：·\-—–/|(\[])/i,
  /^(?:front|back)\s*matter(?=$|[\s:：·\-—–/|(\[])/i,
  /^errata(?=$|[\s:：·\-—–/|(\[])/i,
];

const AUXILIARY_CONTAINER_GUARD_RE =
  /^(?:目\s*录|总\s*目\s*录|简\s*明\s*目\s*录|详\s*细\s*目\s*录|封\s*面|封\s*底|扉\s*页|书\s*名\s*页|版\s*权(?:\s*页|\s*信\s*息)?|(?:(?:front|back|book)\s+)?cover|(?:table\s+of\s+)?contents|toc|title\s*page|copyright(?:\s+page)?)(?=$|[\s:：·\-—–/|(\[（【])/i;

const AUXILIARY_SPINE_STEM_RE =
  /^(?:cover|frontcover|backcover|titlepage|halftitle|title|copyright|colophon|imprint|toc|nav|contents|frontmatter|backmatter|dedication|epigraph|praise|endorsements?|preface|foreword|acknowledg(?:e)?ments?|glossary|bibliography|references|endnotes|footnotes|notes|index|postscript|afterword|aboutauthor|abouttheauthor|errata)$/;

function normalizeTitleForAuxiliaryCheck(title: string): string {
  let normalized = title.replace(/[\u00a0\u3000\s]+/g, " ").trim();
  let prev = "";
  while (normalized && normalized !== prev) {
    prev = normalized;
    normalized = normalized
      .replace(
        /^(?:【([^【】]+)】|\[([^\[\]]+)\]|（([^（）]+)）|\(([^()]+)\)|《([^《》]+)》|<([^<>]+)>)$/,
        "$1$2$3$4$5$6",
      )
      .replace(/^[·•—–\-*★☆❖◆◇]+\s*(.+?)\s*[·•—–\-*★☆❖◆◇]+$/, "$1")
      .trim();
  }
  return normalized;
}

function isAuxiliarySpineHref(spineHref: string): boolean {
  const withoutFragment = spineHref.split(/[?#]/)[0] ?? "";
  const fileName = withoutFragment.split(/[\\/]/).pop() ?? "";
  const withoutExt = fileName.replace(/\.[^.]+$/, "").toLowerCase();
  const stem = withoutExt
    .replace(/(?:[_-]?\d+)+$/, "")
    .replace(/^(?:\d+[_-])+/, "")
    .replace(/[_-]+/g, "");
  return Boolean(stem) && AUXILIARY_SPINE_STEM_RE.test(stem);
}

/**
 * Returns true if a chapter title represents non-body front/back matter
 * (e.g. 推荐语, 扉页, 版权页, 前言, 致谢, 目录, 术语表, 译后记) that should
 * stay unchecked by default when selecting chapters to summarize.
 */
export function isAuxiliaryChapterTitle(title: string): boolean {
  const normalized = normalizeTitleForAuxiliaryCheck(title);
  if (!normalized) return false;
  if (NUMBERED_BODY_CHAPTER_RE.test(normalized)) {
    return false;
  }
  return AUXILIARY_TITLE_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function isAuxiliaryChapter(
  chapter: Pick<Chapter, "title" | "fromToc" | "spineHref">,
): boolean {
  if (isAuxiliaryChapterTitle(chapter.title)) {
    return true;
  }
  if (!chapter.fromToc) {
    const normalized = normalizeTitleForAuxiliaryCheck(chapter.title);
    if (!normalized || AUTO_SPINE_TITLE_RE.test(normalized)) {
      return isAuxiliarySpineHref(chapter.spineHref);
    }
  }
  return false;
}

/**
 * Returns the set of chapter IDs classified as non-body front/back matter.
 * Descendants of an auxiliary parent inherit the auxiliary flag, except when a
 * malformed TOC wraps the entire book or numbered body chapters under a
 * container like 目录 / 封面.
 */
export function getAuxiliaryChapterIds(
  chapters: readonly Chapter[],
  tree?: ChapterTreeModel,
): Set<string> {
  const model = tree ?? buildChapterTree(chapters);
  const directAuxiliary = new Set<string>();
  const auxiliaryIds = new Set<string>();

  for (const node of model.nodes) {
    if (isAuxiliaryChapter(node.chapter)) {
      directAuxiliary.add(node.chapter.id);
      auxiliaryIds.add(node.chapter.id);
    }
  }

  for (const node of model.nodes) {
    if (!directAuxiliary.has(node.chapter.id) || !node.hasChildren) {
      continue;
    }
    // Malformed single-root TOC wrapping the entire book must not exclude body chapters.
    if (node.subtreeIds.length >= model.nodes.length) {
      continue;
    }
    const normalizedTitle = normalizeTitleForAuxiliaryCheck(node.chapter.title);
    if (AUXILIARY_CONTAINER_GUARD_RE.test(normalizedTitle)) {
      let numberedBodyDescendants = 0;
      for (const id of node.subtreeIds) {
        if (id === node.chapter.id) continue;
        const desc = model.nodeMap.get(id);
        if (!desc) continue;
        const descTitle = desc.chapter.title.trim();
        if (PART_TITLE_RE.test(descTitle) || CHAPTER_TITLE_RE.test(descTitle)) {
          numberedBodyDescendants += 1;
        }
      }
      if (numberedBodyDescendants >= 2) {
        continue;
      }
    }
    for (const id of node.subtreeIds) {
      auxiliaryIds.add(id);
    }
  }

  return auxiliaryIds;
}

/**
 * Returns the default chapter IDs to pre-select for summarization:
 * all unsummarized body chapters, excluding non-body front/back matter.
 */
export function getDefaultUnsummarizedChapterIds(
  chapters: readonly Chapter[],
  tree?: ChapterTreeModel,
): string[] {
  const auxiliaryIds = getAuxiliaryChapterIds(chapters, tree);
  return chapters
    .filter((ch) => !ch.summarized && !auxiliaryIds.has(ch.id))
    .map((ch) => ch.id);
}

/**
 * Conservatively infers a structural heading rank from a chapter title when
 * the EPUB TOC has uniform flat depths. Returns null for unnumbered front/back
 * matter so it remains at root level and is never swallowed by an earlier chapter.
 */
export function inferTitleHierarchyRank(title: string): number | null {
  const trimmed = title.trim();
  if (!trimmed) return null;

  if (PART_TITLE_RE.test(trimmed)) {
    return 0;
  }
  if (CHAPTER_TITLE_RE.test(trimmed)) {
    return 1;
  }
  const decimalMatch = trimmed.match(DECIMAL_SECTION_RE);
  if (decimalMatch) {
    const segments = decimalMatch[1].split(".").length;
    if (segments >= 2) {
      return Math.min(segments, 5);
    }
  }
  return null;
}

function buildTreeFromRawDepths(
  chapters: readonly Chapter[],
  rawDepths: readonly number[],
  inferredFromTitles: boolean,
): ChapterTreeModel {
  const nodes: ChapterTreeNode[] = [];
  const nodeMap = new Map<string, ChapterTreeNode>();
  const rootIds: string[] = [];
  const stack: Array<{ node: ChapterTreeNode; rawDepth: number }> = [];

  for (let index = 0; index < chapters.length; index += 1) {
    const chapter = chapters[index];
    const rawDepth = rawDepths[index] ?? 0;

    while (stack.length > 0 && stack[stack.length - 1].rawDepth >= rawDepth) {
      stack.pop();
    }

    const parent = stack.length > 0 ? stack[stack.length - 1].node : null;
    const level = parent ? parent.level + 1 : 0;

    const node: ChapterTreeNode = {
      chapter,
      index,
      level,
      parentId: parent ? parent.chapter.id : null,
      childIds: [],
      subtreeIds: [chapter.id],
      subtreeBlockCount: Math.max(0, chapter.blockCount),
      hasChildren: false,
    };

    if (parent) {
      parent.childIds.push(chapter.id);
      parent.hasChildren = true;
    } else {
      rootIds.push(chapter.id);
    }

    nodes.push(node);
    nodeMap.set(chapter.id, node);
    stack.push({ node, rawDepth });
  }

  let maxLevel = 0;
  let hasHierarchy = false;

  // Propagate subtreeIds and block counts bottom-up in reverse pre-order.
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i];
    if (node.level > maxLevel) {
      maxLevel = node.level;
    }
    if (node.hasChildren) {
      hasHierarchy = true;
      const subtreeIds: string[] = [node.chapter.id];
      let subtreeBlockCount = Math.max(0, node.chapter.blockCount);
      for (const childId of node.childIds) {
        const child = nodeMap.get(childId);
        if (!child) continue;
        subtreeIds.push(...child.subtreeIds);
        subtreeBlockCount += child.subtreeBlockCount;
      }
      node.subtreeIds = subtreeIds;
      node.subtreeBlockCount = subtreeBlockCount;
    }
  }

  return {
    nodes,
    nodeMap,
    rootIds,
    hasHierarchy,
    maxLevel,
    inferredFromTitles,
  };
}

/**
 * Builds a chapter tree from `Chapter.depth`, with a conservative title-numbering
 * fallback when an EPUB's TOC stores flat depths for every chapter.
 */
export function buildChapterTree(chapters: readonly Chapter[]): ChapterTreeModel {
  if (chapters.length === 0) {
    return {
      nodes: [],
      nodeMap: new Map(),
      rootIds: [],
      hasHierarchy: false,
      maxLevel: 0,
      inferredFromTitles: false,
    };
  }

  const firstDepth = chapters[0].depth;
  const hasNativeDepthVariation = chapters.some((ch) => ch.depth !== firstDepth);

  if (hasNativeDepthVariation) {
    return buildTreeFromRawDepths(
      chapters,
      chapters.map((ch) => ch.depth),
      false,
    );
  }

  // Fallback for flat-depth EPUBs: infer structure only when numbered headings form clear groups.
  const ranks = chapters.map((ch) => inferTitleHierarchyRank(ch.title));
  const rawDepths = ranks.map((rank) => (rank === null ? 0 : rank));
  const inferred = buildTreeFromRawDepths(chapters, rawDepths, true);
  const childNodeCount = inferred.nodes.filter((n) => n.parentId !== null).length;

  if (inferred.hasHierarchy && childNodeCount >= 2) {
    return inferred;
  }

  return buildTreeFromRawDepths(
    chapters,
    chapters.map(() => 0),
    false,
  );
}

/**
 * Chooses a sensible initial collapsed state for large hierarchical books so users
 * see the main skeleton (parts / top-level chapters) instead of hundreds of leaf rows.
 */
export function buildDefaultCollapsedIds(
  tree: ChapterTreeModel,
  largeBookThreshold = 40,
): Set<string> {
  const collapsed = new Set<string>();
  if (!tree.hasHierarchy || tree.nodes.length <= largeBookThreshold) {
    return collapsed;
  }

  if (tree.maxLevel >= 2) {
    for (const node of tree.nodes) {
      if (node.hasChildren && node.level >= 1) {
        collapsed.add(node.chapter.id);
      }
    }
    const visibleAfterLevel1 = getVisibleTreeNodes(tree, collapsed, "tree").length;
    if (visibleAfterLevel1 <= 65 && collapsed.size > 0) {
      return collapsed;
    }
  }

  collapsed.clear();
  for (const node of tree.nodes) {
    if (node.hasChildren) {
      collapsed.add(node.chapter.id);
    }
  }
  return collapsed;
}

/**
 * Returns the ordered list of currently visible nodes for rendering, range selection,
 * and keyboard navigation.
 */
export function getVisibleTreeNodes(
  tree: ChapterTreeModel,
  collapsedIds: ReadonlySet<string>,
  viewMode: ChapterViewMode,
): ChapterTreeNode[] {
  if (viewMode === "flat" || !tree.hasHierarchy) {
    return tree.nodes;
  }

  const visible: ChapterTreeNode[] = [];
  let hiddenAboveLevel: number | null = null;

  for (const node of tree.nodes) {
    if (hiddenAboveLevel !== null && node.level > hiddenAboveLevel) {
      continue;
    }
    visible.push(node);
    if (node.hasChildren && collapsedIds.has(node.chapter.id)) {
      hiddenAboveLevel = node.level;
    } else {
      hiddenAboveLevel = null;
    }
  }

  return visible;
}

export function getNodeSelectionStats(
  node: ChapterTreeNode,
  selectedSet: ReadonlySet<string>,
  viewMode: ChapterViewMode,
): NodeSelectionStats {
  if (viewMode === "flat" || !node.hasChildren) {
    const checked = selectedSet.has(node.chapter.id);
    return {
      state: checked ? "checked" : "unchecked",
      selectedCount: checked ? 1 : 0,
      totalCount: 1,
    };
  }

  let selectedCount = 0;
  for (const id of node.subtreeIds) {
    if (selectedSet.has(id)) {
      selectedCount += 1;
    }
  }
  const totalCount = node.subtreeIds.length;
  const state: ChapterCheckState =
    selectedCount === 0
      ? "unchecked"
      : selectedCount === totalCount
        ? "checked"
        : "indeterminate";

  return { state, selectedCount, totalCount };
}

/**
 * Resolves which chapter IDs an interaction on a row should affect:
 * - Click on a tree parent cascades to its entire subtree (unless Alt is held).
 * - Range/drag interactions affect the entire subtree for collapsed parents,
 *   and only the row itself for expanded parents or leaves.
 */
export function resolveRowActionIds(
  node: ChapterTreeNode,
  options: {
    viewMode: ChapterViewMode;
    collapsedIds: ReadonlySet<string>;
    mode: "click" | "range";
    altKey?: boolean;
  },
): string[] {
  const { viewMode, collapsedIds, mode, altKey = false } = options;
  if (viewMode === "flat" || !node.hasChildren) {
    return [node.chapter.id];
  }
  if (mode === "click") {
    return altKey ? [node.chapter.id] : node.subtreeIds;
  }
  return collapsedIds.has(node.chapter.id) ? node.subtreeIds : [node.chapter.id];
}

export function normalizeSelectionOrder(
  ids: Iterable<string>,
  orderedChapters: readonly Chapter[],
): string[] {
  const idSet = new Set(ids);
  const ordered: string[] = [];
  for (const ch of orderedChapters) {
    if (idSet.has(ch.id)) {
      ordered.push(ch.id);
    }
  }
  return ordered;
}

export function applySelectionToIds(
  currentSelected: ReadonlySet<string>,
  targetIds: readonly string[],
  checked: boolean,
  orderedChapters: readonly Chapter[],
): string[] {
  const next = new Set(currentSelected);
  if (checked) {
    for (const id of targetIds) {
      next.add(id);
    }
  } else {
    for (const id of targetIds) {
      next.delete(id);
    }
  }
  return normalizeSelectionOrder(next, orderedChapters);
}

export function applyRangeSelection(params: {
  visibleNodes: readonly ChapterTreeNode[];
  anchorId: string;
  targetId: string;
  targetChecked: boolean;
  baseSelected: ReadonlySet<string>;
  orderedChapters: readonly Chapter[];
  viewMode: ChapterViewMode;
  collapsedIds: ReadonlySet<string>;
}): string[] {
  const {
    visibleNodes,
    anchorId,
    targetId,
    targetChecked,
    baseSelected,
    orderedChapters,
    viewMode,
    collapsedIds,
  } = params;

  const anchorIdx = visibleNodes.findIndex((n) => n.chapter.id === anchorId);
  const targetIdx = visibleNodes.findIndex((n) => n.chapter.id === targetId);
  if (anchorIdx < 0 || targetIdx < 0) {
    return normalizeSelectionOrder(baseSelected, orderedChapters);
  }

  const start = Math.min(anchorIdx, targetIdx);
  const end = Math.max(anchorIdx, targetIdx);
  const affectedIds: string[] = [];

  for (let i = start; i <= end; i += 1) {
    const node = visibleNodes[i];
    affectedIds.push(
      ...resolveRowActionIds(node, {
        viewMode,
        collapsedIds,
        mode: "range",
      }),
    );
  }

  return applySelectionToIds(baseSelected, affectedIds, targetChecked, orderedChapters);
}

export function invertSelection(
  currentSelected: ReadonlySet<string>,
  orderedChapters: readonly Chapter[],
): string[] {
  const next: string[] = [];
  for (const ch of orderedChapters) {
    if (!currentSelected.has(ch.id)) {
      next.push(ch.id);
    }
  }
  return next;
}

export function summarizeSelection(
  selectedSet: ReadonlySet<string>,
  chapters: readonly Chapter[],
): SelectionSummary {
  let selectedCount = 0;
  let totalBlocks = 0;
  let summarizedSelectedCount = 0;

  for (const ch of chapters) {
    if (selectedSet.has(ch.id)) {
      selectedCount += 1;
      totalBlocks += Math.max(0, ch.blockCount);
      if (ch.summarized) {
        summarizedSelectedCount += 1;
      }
    }
  }

  return {
    selectedCount,
    totalCount: chapters.length,
    totalBlocks,
    summarizedSelectedCount,
  };
}

export function areIdListsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function pushSelectionHistory(
  history: readonly string[][],
  snapshot: readonly string[],
  limit = 20,
): string[][] {
  const next = [...history, [...snapshot]];
  if (next.length > limit) {
    return next.slice(next.length - limit);
  }
  return next;
}
