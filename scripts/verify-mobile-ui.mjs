#!/usr/bin/env node
/**
 * Folio Mobile — 390x844 Real-Browser End-to-End UI Verification Script
 *
 * Drives Microsoft Edge / Google Chrome in headless mode over native Node 22 CDP
 * (zero external npm dependencies), loading the real production build in
 * `dist/mobile-web/` with an injected `window.FolioNative` bridge that speaks
 * the exact `FolioNativeReply<T>` + `window.__folioNativeEvent` contract.
 *
 * Covers:
 * - Themes: sugar / light / dark / system (prefers-color-scheme) + native appearance calls
 * - Bookshelf: sync, search, group pills, completed count, 3-col grid / list toggle,
 *   sort modes, long-press / more bottom action sheet, group & completed toggle + undo
 * - Summary Card: single-card only mode, title fixed ABOVE body, level-6 parent jump,
 *   CJK citation glue, real touch swipe (horizontal flip & vertical scroll guard),
 *   bottom pagination bar, citation toggle, 65% citation bottom sheet + "在原书中打开"
 * - SiYuan Send: created / appended / duplicate / ambiguous candidate modal / unreachable recovery
 * - AI Chat: 3 new scopes only (no book creation), desktop read-only history (incl. book scope),
 *   streaming + stop generation, #book-source-* citation -> 65% drawer, no-Key read-only fallback,
 *   and loop-stability guard (no runaway aiGetConfig re-fetch loop)
 * - foliate-js EPUB Reader: real EPUB rendering, scroll & paginated layouts,
 *   3-color highlights (amber / sage / sky) create / recolor / delete, citation jump target
 * - window.__folioHandleBack layer-by-layer dismissal
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeZipArchive } from './verify-android-package.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_WEB_DIR = path.join(ROOT_DIR, 'dist', 'mobile-web');
const DEFAULT_OUT_DIR = path.join(ROOT_DIR, '.mobile-qa');

const VIEWPORT = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true };

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildValidEpubBuffer({ title, author, chapters, coverSvg }) {
  const manifestItems = [
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
  ];
  const spineItems = [];
  const navLinks = [];
  const entries = [
    { name: 'mimetype', data: Buffer.from('application/epub+zip', 'utf8'), compression: 'STORE' },
    {
      name: 'META-INF/container.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
        'utf8',
      ),
      compression: 'STORE',
    },
  ];

  if (coverSvg) {
    manifestItems.push('<item id="cover-img" href="images/cover.svg" media-type="image/svg+xml" properties="cover-image"/>');
    entries.push({
      name: 'OEBPS/images/cover.svg',
      data: Buffer.from(coverSvg, 'utf8'),
      compression: 'STORE',
    });
  }

  chapters.forEach((ch, idx) => {
    const file = `text/${ch.id}.xhtml`;
    manifestItems.push(`<item id="${ch.id}" href="${file}" media-type="application/xhtml+xml"/>`);
    spineItems.push(`<itemref idref="${ch.id}"/>`);
    navLinks.push(`<li><a href="${file}">${escapeXml(ch.title)}</a></li>`);
    const bodyHtml = ch.paragraphs
      .map((p, pIdx) => `<p id="p${idx}_${pIdx}">${escapeXml(p)}</p>`)
      .join('\n');
    const xhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN" lang="zh-CN">
<head><meta charset="UTF-8"/><title>${escapeXml(ch.title)}</title></head>
<body>
  <h1>${escapeXml(ch.title)}</h1>
  ${bodyHtml}
</body>
</html>`;
    entries.push({
      name: `OEBPS/${file}`,
      data: Buffer.from(xhtml, 'utf8'),
      compression: 'STORE',
    });
  });

  const navXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh-CN">
<head><meta charset="UTF-8"/><title>目录</title></head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>目录</h1>
    <ol>${navLinks.join('')}</ol>
  </nav>
</body>
</html>`;
  entries.push({
    name: 'OEBPS/nav.xhtml',
    data: Buffer.from(navXhtml, 'utf8'),
    compression: 'STORE',
  });

  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:folio:qa:${escapeXml(title)}</dc:identifier>
    <dc:title>${escapeXml(title)}</dc:title>
    <dc:creator>${escapeXml(author)}</dc:creator>
    <dc:language>zh-CN</dc:language>
    <meta property="dcterms:modified">2026-11-28T00:00:00Z</meta>
  </metadata>
  <manifest>
    ${manifestItems.join('\n    ')}
  </manifest>
  <spine>
    ${spineItems.join('\n    ')}
  </spine>
</package>`;
  entries.push({
    name: 'OEBPS/content.opf',
    data: Buffer.from(opf, 'utf8'),
    compression: 'STORE',
  });

  return writeZipArchive(entries);
}

function buildQaFixtures() {
  const BOOK_1 = '11111111111111111111111111111111';
  const BOOK_2 = '22222222222222222222222222222222';
  const BOOK_3 = '33333333333333333333333333333333';
  const BOOK_4 = '44444444444444444444444444444444';

  const makeCover = (bg, fg, title, author) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="340" viewBox="0 0 240 340"><rect width="240" height="340" fill="${bg}"/><text x="120" y="150" text-anchor="middle" fill="${fg}" font-size="22" font-family="serif">${escapeXml(title)}</text><text x="120" y="196" text-anchor="middle" fill="${fg}" opacity="0.82" font-size="14">${escapeXml(author)}</text></svg>`;

  const longExtra = Array.from({ length: 14 }, (_, i) =>
    `这是用于验证手机端上下滚动与左右翻页表现的补充阅读段落第 ${i + 1} 段：在复杂系统中，微小的初始扰动会在多体耦合条件下迅速放大，使得任何局部经验规则都必须接受跨尺度边界的检验。`,
  );

  const epub1 = buildValidEpubBuffer({
    title: '三体',
    author: '刘慈欣',
    coverSvg: makeCover('#5E8253', '#F9F8F5', '三体', '刘慈欣'),
    chapters: [
      {
        id: 'ch1',
        title: '第 1 章 · 科学边界与农场主假说',
        paragraphs: [
          '汪淼在科学边界的聚会上第一次听到了「射手假说」与「农场主假说」。',
          '射手假说认为，一名神枪手在靶子上每隔十厘米打一个洞，二维生物的科学家可能会将此总结为宇宙的铁律。',
          '农场主假说则更为冷酷：火鸡科学家通过近一年每天上午十一点的喂食记录归纳出「上午十一点有食物降临」的定律。然而感恩节那天上午十一点，没有食物降临，农场主进来把它们全捉去杀了。',
          ...longExtra,
        ],
      },
      {
        id: 'ch2',
        title: '第 2 章 · 三体问题与恒纪元',
        paragraphs: [
          '三颗恒星在引力相互作用下的混沌运动没有解析解，导致行星气候在恒纪元与乱纪元之间无规律切换。',
          '三体文明在数百次毁灭与重生中演化出脱水休眠机制，以应对极端酷热与严寒。',
          ...longExtra.slice(0, 6),
        ],
      },
    ],
  });

  const epub2 = buildValidEpubBuffer({
    title: '思考，快与慢',
    author: '丹尼尔·卡尼曼',
    coverSvg: makeCover('#2E7FB8', '#FFFFFF', '思考，快与慢', '丹尼尔·卡尼曼'),
    chapters: [
      {
        id: 'ch1',
        title: '第 1 章 · 故事中的两个角色',
        paragraphs: [
          '系统一的运行是无意识且快速的，不怎么费脑力，没有感觉，完全处于自主控制状态。',
          '系统二将注意力转移到需要费脑力的大脑活动上来，例如复杂的运算。',
        ],
      },
    ],
  });

  const epub3 = buildValidEpubBuffer({
    title: '置身事内',
    author: '兰小欢',
    coverSvg: makeCover('#9C6B3B', '#F9F8F5', '置身事内', '兰小欢'),
    chapters: [
      {
        id: 'ch1',
        title: '第 1 章 · 地方政府的权力与事务',
        paragraphs: [
          '理解中国经济，必须理解地方政府在资源配置与财政激励中的核心角色。',
        ],
      },
    ],
  });

  const epub4 = buildValidEpubBuffer({
    title: '原则',
    author: '瑞·达利欧',
    coverSvg: makeCover('#5C5248', '#F9F8F5', '原则', '瑞·达利欧'),
    chapters: [
      {
        id: 'ch1',
        title: '第 1 章 · 拥抱现实',
        paragraphs: [
          '痛苦加反思等于进步，系统化的原则能让复杂决策变得可复制。',
        ],
      },
    ],
  });

  const snap1 = {
    version: 1,
    book: { key: BOOK_1, hash: BOOK_1, title: '三体', format: 'EPUB' },
    directory: [
      { id: 'ch_1', title: '第 1 章 · 科学边界与农场主假说', chapterIndex: 0 },
      { id: 'ch_2', title: '第 2 章 · 三体问题与恒纪元', chapterIndex: 1 },
    ],
    chapters: [
      {
        id: 'ch_1',
        title: '第 1 章 · 科学边界与农场主假说',
        items: [
          {
            id: 'item_1',
            title: '归纳法的隐含边界：从射手假说到农场主假说',
            level: 5,
            topicLabel: '科学哲学',
            body:
              '经验归纳依赖观察样本的稳定性，但局部规律未必反映底层系统的真实约束。射手假说揭示了**将偶然人为干预误认为自然法则**的认知陷阱，而农场主假说进一步指出，当外部存在更高维度的操控者时，历史规律可能在临界点骤然失效。\n\n' +
              '为了验证卡片正文在纵向滚动时不误触发水平切卡，以下补充详尽阐释：科学研究中任何经验模型都隐含背景稳定假设；当观测窗口仅覆盖系统的稳态区间，模型对结构突变的预测能力会系统性失灵。因此阅读者在构建知识体系时，需要同时记录规律成立的前提条件与反例边界。\n\n' +
              '进一步地，将知识卡片沉淀到思源笔记时，按主题归类并与原书数据库建立双向关联，可以帮助读者在跨书对比时迅速识别同构问题与底层范式差异。',
            sourceIds: ['src_ch1_b1_s1', 'src_ch1_b2_s0'],
            citations: [
              { after: '认知陷阱，', sourceIds: ['src_ch1_b1_s1'] },
              { after: '骤然失效。', sourceIds: ['src_ch1_b2_s0'] },
            ],
          },
          {
            id: 'item_1_sub',
            title: '感恩节黑天鹅：样本内一致性的脆弱性',
            level: 6,
            topicLabel: '科学哲学',
            body: '火鸡科学家在 364 天内得到 100% 预测准确率，却在结构性突变发生时彻底崩溃。',
            sourceIds: ['src_ch1_b2_s1'],
            citations: [{ after: '彻底崩溃。', sourceIds: ['src_ch1_b2_s1'] }],
          },
          {
            id: 'item_2',
            title: '物理学失效感如何动摇科学家信念',
            level: 5,
            topicLabel: '科学危机',
            body: '对撞机实验结果不再具备可重复性时，物理学家失去的是「自然规律均匀且可认识」的底层公理。',
            sourceIds: ['src_ch1_b1_s0'],
            citations: [{ after: '底层公理。', sourceIds: ['src_ch1_b1_s0'] }],
          },
        ],
      },
      {
        id: 'ch_2',
        title: '第 2 章 · 三体问题与恒纪元',
        items: [
          {
            id: 'item_3',
            title: '三体混沌动力学与文明生存策略',
            level: 5,
            topicLabel: '复杂系统',
            body: '三颗质量相近恒星的引力耦合构成经典混沌系统，无法给出长期解析预测。',
            sourceIds: ['src_ch2_b1_s0'],
            citations: [{ after: '长期解析预测。', sourceIds: ['src_ch2_b1_s0'] }],
          },
        ],
      },
    ],
    sources: [
      {
        id: 'src_ch1_b1_s0',
        bookHash: BOOK_1,
        spineHref: 'OEBPS/text/ch1.xhtml',
        chapterIndex: 0,
        chapterTitle: '第 1 章 · 科学边界与农场主假说',
        blockIndex: 0,
        sentenceIndex: 0,
        occurrence: 0,
        xpath: '/html/body/p[1]',
        textQuote: '汪淼在科学边界的聚会上第一次听到了「射手假说」与「农场主假说」。',
      },
      {
        id: 'src_ch1_b1_s1',
        bookHash: BOOK_1,
        spineHref: 'OEBPS/text/ch1.xhtml',
        chapterIndex: 0,
        chapterTitle: '第 1 章 · 科学边界与农场主假说',
        blockIndex: 1,
        sentenceIndex: 0,
        occurrence: 0,
        xpath: '/html/body/p[2]',
        textQuote: '射手假说认为，一名神枪手在靶子上每隔十厘米打一个洞，二维生物的科学家可能会将此总结为宇宙的铁律。',
      },
      {
        id: 'src_ch1_b2_s0',
        bookHash: BOOK_1,
        spineHref: 'OEBPS/text/ch1.xhtml',
        chapterIndex: 0,
        chapterTitle: '第 1 章 · 科学边界与农场主假说',
        blockIndex: 2,
        sentenceIndex: 0,
        occurrence: 0,
        xpath: '/html/body/p[3]',
        textQuote: '农场主假说则更为冷酷：火鸡科学家通过近一年每天上午十一点的喂食记录归纳出「上午十一点有食物降临」的定律。',
      },
      {
        id: 'src_ch1_b2_s1',
        bookHash: BOOK_1,
        spineHref: 'OEBPS/text/ch1.xhtml',
        chapterIndex: 0,
        chapterTitle: '第 1 章 · 科学边界与农场主假说',
        blockIndex: 2,
        sentenceIndex: 1,
        occurrence: 0,
        xpath: '/html/body/p[3]',
        textQuote: '然而感恩节那天上午十一点，没有食物降临，农场主进来把它们全捉去杀了。',
      },
      {
        id: 'src_ch2_b1_s0',
        bookHash: BOOK_1,
        spineHref: 'OEBPS/text/ch2.xhtml',
        chapterIndex: 1,
        chapterTitle: '第 2 章 · 三体问题与恒纪元',
        blockIndex: 0,
        sentenceIndex: 0,
        occurrence: 0,
        xpath: '/html/body/p[1]',
        textQuote: '三颗恒星在引力相互作用下的混沌运动没有解析解，导致行星气候在恒纪元与乱纪元之间无规律切换。',
      },
    ],
  };

  const snap2 = {
    version: 1,
    book: { key: BOOK_2, hash: BOOK_2, title: '思考，快与慢', format: 'EPUB' },
    directory: [{ id: 'tf_ch1', title: '第 1 章 · 故事中的两个角色', chapterIndex: 0 }],
    chapters: [
      {
        id: 'tf_ch1',
        title: '第 1 章 · 故事中的两个角色',
        items: [
          {
            id: 'tf_item_1',
            title: '双系统分工：直觉启发与慢速校验',
            level: 5,
            topicLabel: '认知心理学',
            body: '系统一快速直觉，系统二负责慢速分析与冲动抑制。',
            sourceIds: ['src_tf_1'],
            citations: [{ after: '冲动抑制。', sourceIds: ['src_tf_1'] }],
          },
        ],
      },
    ],
    sources: [
      {
        id: 'src_tf_1',
        bookHash: BOOK_2,
        spineHref: 'OEBPS/text/ch1.xhtml',
        chapterIndex: 0,
        chapterTitle: '第 1 章 · 故事中的两个角色',
        blockIndex: 0,
        sentenceIndex: 0,
        occurrence: 0,
        xpath: '/html/body/p[1]',
        textQuote: '系统一的运行是无意识且快速的，不怎么费脑力，没有感觉，完全处于自主控制状态。',
      },
    ],
  };

  const snap3 = {
    version: 1,
    book: { key: BOOK_3, hash: BOOK_3, title: '置身事内', format: 'EPUB' },
    directory: [{ id: 'zs_ch1', title: '第 1 章 · 地方政府的权力与事务', chapterIndex: 0 }],
    chapters: [
      {
        id: 'zs_ch1',
        title: '第 1 章 · 地方政府的权力与事务',
        items: [
          {
            id: 'zs_item_1',
            title: '事权划分与财政激励约束',
            level: 5,
            topicLabel: '政治经济学',
            body: '地方政府在资源配置与财政激励中发挥核心作用。',
            sourceIds: ['src_zs_1'],
            citations: [{ after: '核心作用。', sourceIds: ['src_zs_1'] }],
          },
        ],
      },
    ],
    sources: [
      {
        id: 'src_zs_1',
        bookHash: BOOK_3,
        spineHref: 'OEBPS/text/ch1.xhtml',
        chapterIndex: 0,
        chapterTitle: '第 1 章 · 地方政府的权力与事务',
        blockIndex: 0,
        sentenceIndex: 0,
        occurrence: 0,
        xpath: '/html/body/p[1]',
        textQuote: '理解中国经济，必须理解地方政府在资源配置与财政激励中的核心角色。',
      },
    ],
  };

  const snap4 = {
    version: 1,
    book: { key: BOOK_4, hash: BOOK_4, title: '原则', format: 'EPUB' },
    directory: [{ id: 'pr_ch1', title: '第 1 章 · 拥抱现实', chapterIndex: 0 }],
    chapters: [
      {
        id: 'pr_ch1',
        title: '第 1 章 · 拥抱现实',
        items: [
          {
            id: 'pr_item_1',
            title: '痛苦加反思等于进步',
            level: 5,
            topicLabel: '决策原则',
            body: '将日常反思沉淀为原则，能够提升长期决策一致性。',
            sourceIds: ['src_pr_1'],
            citations: [{ after: '决策一致性。', sourceIds: ['src_pr_1'] }],
          },
        ],
      },
    ],
    sources: [
      {
        id: 'src_pr_1',
        bookHash: BOOK_4,
        spineHref: 'OEBPS/text/ch1.xhtml',
        chapterIndex: 0,
        chapterTitle: '第 1 章 · 拥抱现实',
        blockIndex: 0,
        sentenceIndex: 0,
        occurrence: 0,
        xpath: '/html/body/p[1]',
        textQuote: '痛苦加反思等于进步，系统化的原则能让复杂决策变得可复制。',
      },
    ],
  };

  const desktopChats1 = {
    version: 1,
    bookHash: BOOK_1,
    sessions: [
      {
        id: 'desk_sess_book_1',
        scope: 'book',
        title: '全书主题脉络梳理（电脑端）',
        chapterId: null,
        cardItemId: null,
        selectionQuote: null,
        provider: 'antigravity',
        modelId: 'gemini-2.5-pro',
        createdAt: '2026-11-27T10:00:00.000Z',
        updatedAt: '2026-11-27T10:05:00.000Z',
        messages: [
          {
            id: 'dm_book_1',
            role: 'user',
            content: '农场主假说和三体问题有什么呼应？',
            sourceIds: [],
            externalSources: [],
            createdAt: '2026-11-27T10:00:00.000Z',
          },
          {
            id: 'dm_book_2',
            role: 'assistant',
            content:
              '农场主假说[见原文](#book-source-src_ch1_b2_s0)与三体混沌系统[见二章](#book-source-src_ch2_b1_s0)共同指向规律可预测性的崩溃。',
            sourceIds: ['src_ch1_b2_s0', 'src_ch2_b1_s0'],
            externalSources: [],
            createdAt: '2026-11-27T10:05:00.000Z',
          },
        ],
      },
      {
        id: 'desk_sess_card_1',
        scope: 'card',
        title: '归纳法的隐含边界（电脑历史）',
        chapterId: 'ch_1',
        cardItemId: 'item_1',
        selectionQuote: null,
        provider: 'antigravity',
        modelId: 'gemini-2.5-flash',
        createdAt: '2026-11-27T12:00:00.000Z',
        updatedAt: '2026-11-27T12:05:00.000Z',
        messages: [
          {
            id: 'dm_card_1',
            role: 'user',
            content: '一句话区分射手假说与农场主假说？',
            sourceIds: [],
            externalSources: [],
            createdAt: '2026-11-27T12:00:00.000Z',
          },
          {
            id: 'dm_card_2',
            role: 'assistant',
            content:
              '射手假说[射手原文](#book-source-src_ch1_b1_s1)关注空间偶然，农场主假说[农场主原文](#book-source-src_ch1_b2_s0)关注时间突变。',
            sourceIds: ['src_ch1_b1_s1', 'src_ch1_b2_s0'],
            externalSources: [],
            createdAt: '2026-11-27T12:05:00.000Z',
          },
        ],
      },
    ],
  };

  const specs = [
    { id: BOOK_1, title: '三体', author: '刘慈欣', groupName: '', completed: false, epub: epub1, snap: snap1, chats: desktopChats1 },
    { id: BOOK_2, title: '思考，快与慢', author: '丹尼尔·卡尼曼', groupName: '精读', completed: false, epub: epub2, snap: snap2, chats: null },
    { id: BOOK_3, title: '置身事内', author: '兰小欢', groupName: '', completed: false, epub: epub3, snap: snap3, chats: null },
    { id: BOOK_4, title: '原则', author: '瑞·达利欧', groupName: '认知', completed: true, epub: epub4, snap: snap4, chats: null },
  ];

  const davTextFiles = {};
  const davBinaryFiles = {};
  const libraryBooks = [];
  const extBooks = [];

  for (const s of specs) {
    const epubRev = sha256Hex(s.epub);
    const cardsJson = JSON.stringify(s.snap);
    const cardsRev = sha256Hex(cardsJson);
    const epubFile = `book-${s.id}-${epubRev}.epub`;
    const cardsFile = `cards-${s.id}-${cardsRev}.json`;

    davBinaryFiles[`/AI阅读卡片/${epubFile}`] = s.epub;
    davTextFiles[`/AI阅读卡片/${cardsFile}`] = cardsJson;

    const totalCards = s.snap.chapters.reduce((sum, ch) => sum + ch.items.length, 0);
    libraryBooks.push({
      id: s.id,
      title: s.title,
      bytes: s.epub.length,
      epubRevision: epubRev,
      cardsRevision: cardsRev,
      epubFile,
      cardsFile,
      cards: totalCards,
      chapters: s.snap.chapters.length,
    });

    const extEntry = {
      id: s.id,
      author: s.author,
      groupName: s.groupName,
      completed: s.completed,
      chatCount: 0,
    };

    if (s.chats) {
      const chatsJson = JSON.stringify(s.chats);
      const chatsRev = sha256Hex(chatsJson);
      const chatsFile = `desktop-chats-${s.id}-${chatsRev}.json`;
      davTextFiles[`/AI阅读卡片/${chatsFile}`] = chatsJson;
      extEntry.desktopChatsRevision = chatsRev;
      extEntry.desktopChatsFile = chatsFile;
      extEntry.chatCount = s.chats.sessions.length;
    }

    extBooks.push(extEntry);
  }

  davTextFiles['/AI阅读卡片/library-v2.json'] = JSON.stringify({
    version: 2,
    books: libraryBooks,
  });

  davTextFiles['/AI阅读卡片/folio-ext-v1.json'] = JSON.stringify({
    version: 1,
    updatedAt: Date.now() - 2000,
    books: extBooks,
  });

  const now = Date.now() - 60_000;
  davTextFiles['/AI阅读卡片/progress/progress-desktop.json'] = JSON.stringify({
    version: 1,
    positions: {
      [`${BOOK_1}:cards`]: {
        version: 1,
        bookHash: BOOK_1,
        kind: 'cards',
        eventId: 'evt_desk_1',
        updatedAt: now,
        offset: 0,
        chapterId: 'ch_1',
        anchor: 'item_1',
      },
      [`${BOOK_2}:original`]: {
        version: 1,
        bookHash: BOOK_2,
        kind: 'original',
        eventId: 'evt_desk_2',
        updatedAt: now - 3600_000,
        offset: 0.25,
        chapterIndex: 0,
        text: '',
      },
    },
  });

  davTextFiles['/AI阅读卡片/state/state-desktop.json'] = JSON.stringify({
    version: 1,
    deviceId: 'desktop-qa',
    highlights: {},
    bookMeta: {},
    siyuanBindings: {},
  });

  return {
    ids: { BOOK_1, BOOK_2, BOOK_3, BOOK_4 },
    davTextFiles,
    davBinaryFiles,
  };
}

function findBrowserExecutable() {
  const candidates = [
    process.env.FOLIO_QA_BROWSER,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);
  for (const exe of candidates) {
    if (fs.existsSync(exe)) return exe;
  }
  throw new Error('Could not find Microsoft Edge or Google Chrome executable');
}

function mimeForFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.html') return 'text/html; charset=utf-8';
  if (ext === '.js' || ext === '.mjs') return 'application/javascript; charset=utf-8';
  if (ext === '.css') return 'text/css; charset=utf-8';
  if (ext === '.json') return 'application/json; charset=utf-8';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.png') return 'image/png';
  if (ext === '.epub') return 'application/epub+zip';
  return 'application/octet-stream';
}

function startStaticAndDownloadServer(webDir, fixtures) {
  const oneTimeDownloads = new Map();
  let dlSeq = 1;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (url.pathname.startsWith('/__qa/prepare-download/')) {
      const davPath = decodeURIComponent(url.pathname.slice('/__qa/prepare-download/'.length));
      const buf = fixtures.davBinaryFiles[davPath];
      if (!buf) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const token = `dl_${dlSeq++}_${crypto.randomBytes(6).toString('hex')}`;
      oneTimeDownloads.set(token, buf);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ downloadUrl: `/downloads/${token}` }));
      return;
    }

    if (url.pathname.startsWith('/downloads/')) {
      const token = url.pathname.slice('/downloads/'.length);
      const buf = oneTimeDownloads.get(token);
      if (!buf) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      oneTimeDownloads.delete(token);
      res.writeHead(200, {
        'Content-Type': 'application/epub+zip',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(buf);
      return;
    }

    let relPath = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    if (!relPath) relPath = 'index.html';
    if (relPath.includes('..')) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    const fullPath = path.join(webDir, relPath);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': mimeForFile(fullPath),
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(fullPath).pipe(res);
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

/**
 * Generates the injected JS snippet providing `window.FolioNative` + `window.__folioQaControl`.
 */
function buildNativeBridgeInjectionScript(fixtures) {
  const davTextJson = JSON.stringify(fixtures.davTextFiles);
  const davBinaryPathsJson = JSON.stringify(Object.keys(fixtures.davBinaryFiles));

  return `(() => {
    const davTextFiles = new Map(Object.entries(${davTextJson}));
    const davBinaryPaths = new Set(${davBinaryPathsJson});
    const davDirs = new Set(['/AI阅读卡片', '/AI阅读卡片/progress', '/AI阅读卡片/state']);

    const state = {
      webdavConnected: true,
      webdavUsername: 'qa@jianguoyun.example',
      webdavAccountId: 'a'.repeat(64),
      siyuanServerUrl: 'http://127.0.0.1:6806',
      siyuanHasToken: true,
      siyuanMode: 'created',
      aiProvider: 'openai',
      aiBaseUrl: 'https://api.openai.com/v1',
      aiModelId: 'gpt-4.1-mini',
      aiHasApiKey: true,
      aiChunkDelayMs: 25,
      aiHoldStream: false,
      calls: {},
      appearanceCalls: [],
      copiedTexts: [],
      openAppCalls: 0,
      openBlockCalls: [],
      aiStreamStarts: [],
      aiStreamCancels: [],
      activeStreams: new Map(),
    };

    window.__folioQaControl = {
      state,
      setSiYuanMode(mode) { state.siyuanMode = mode; },
      setAiHasApiKey(val) { state.aiHasApiKey = Boolean(val); },
      setAiStreamDelay(ms, hold = false) { state.aiChunkDelayMs = ms; state.aiHoldStream = hold; },
      resetCallCounts() { state.calls = {}; },
      getCallCount(action) { return state.calls[action] || 0; },
      getSummary() {
        return {
          calls: { ...state.calls },
          appearanceCalls: [...state.appearanceCalls],
          copiedTexts: [...state.copiedTexts],
          openAppCalls: state.openAppCalls,
          openBlockCalls: [...state.openBlockCalls],
          aiStreamStartsCount: state.aiStreamStarts.length,
          aiStreamCancelsCount: state.aiStreamCancels.length,
          davTextPaths: Array.from(davTextFiles.keys()).sort(),
        };
      },
    };

    function replyOk(requestId, data) {
      queueMicrotask(() => {
        window.__folioNativeReply && window.__folioNativeReply(requestId, JSON.stringify({ ok: true, data }));
      });
    }

    function replyErr(requestId, error, code) {
      queueMicrotask(() => {
        window.__folioNativeReply && window.__folioNativeReply(requestId, JSON.stringify({ ok: false, error, code }));
      });
    }

    function emitEvent(name, payload) {
      window.__folioNativeEvent && window.__folioNativeEvent(name, JSON.stringify(payload));
    }

    function buildPropfindXml(dir, children) {
      const prefix = dir.endsWith('/') ? dir : dir + '/';
      const enc = (p) => p.split('/').map((s) => encodeURIComponent(s)).join('/');
      return '<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">' +
        '<d:response><d:href>' + enc(prefix) + '</d:href></d:response>' +
        children.map((c) => '<d:response><d:href>' + enc(prefix + c) + '</d:href></d:response>').join('') +
        '</d:multistatus>';
    }

    function handleSiYuan(endpoint, body) {
      if (state.siyuanMode === 'unreachable') {
        return { ok: false, status: 0, code: 'UNREACHABLE', body: 'connect ECONNREFUSED 127.0.0.1:6806' };
      }
      const okJson = (data) => ({ ok: true, status: 200, body: JSON.stringify({ code: 0, msg: '', data }) });

      if (endpoint === '/api/notebook/lsNotebooks') {
        return okJson({
          notebooks: [
            { id: '20260101000000-nb00001', name: '读书笔记', closed: false },
            { id: '20260101000000-nb00002', name: '通识', closed: false },
          ],
        });
      }
      if (endpoint === '/api/av/searchAttributeView') {
        return okJson({
          views: [{ avID: '20260102000000-av00001', avName: '《三体》' }],
        });
      }
      if (endpoint === '/api/query/sql') {
        const stmt = String(body.stmt || '');
        if (stmt.includes("type = 'av'")) {
          return okJson([{
            id: '20260102000000-avb0001',
            box: '20260101000000-nb00001',
            root_id: '20260102000000-docbook',
            hpath: '/《三体》',
            content: '《三体》 表格',
            markdown: '<div data-type="NodeAttributeView" data-av-id="20260102000000-av00001"></div>',
            updated: '20260102000000',
          }]);
        }
        if (stmt.includes("type = 'd'") && stmt.includes('alias LIKE')) {
          if (state.siyuanMode === 'created') return okJson([]);
          if (state.siyuanMode === 'ambiguous') {
            return okJson([
              { id: '20260103000000-cand001', box: '20260101000000-nb00001', hpath: '/科幻/科学哲学', content: '科学哲学', alias: '', updated: '20260103000000' },
              { id: '20260103000000-cand002', box: '20260101000000-nb00002', hpath: '/通识/科学哲学', content: '科学哲学', alias: '', updated: '20260102000000' },
            ]);
          }
          return okJson([
            { id: '20260103000000-doc0001', box: '20260101000000-nb00001', hpath: '/科幻/科学哲学', content: '科学哲学', alias: '', updated: '20260103000000' },
          ]);
        }
        if (stmt.includes("type = 'd'") && stmt.includes('id =')) {
          const m = stmt.match(/id = '([^']+)'/);
          return okJson([{
            id: m ? m[1] : '20260103000000-doc0001',
            box: '20260101000000-nb00001',
            hpath: '/科幻/科学哲学',
            content: '科学哲学',
          }]);
        }
        // Duplicate-heading probe: siyuanEngine queries type = 'h' AND subtype IN ('h5', 'h6')
        if (stmt.includes("type = 'h'") && stmt.includes('subtype IN')) {
          if (state.siyuanMode === 'duplicate') {
            return okJson([{ id: '20260104000000-dup0001', ial: '{: id="20260104000000-dup0001"}' }]);
          }
          return okJson([]);
        }
        if (stmt.includes("subtype = 'h5'")) {
          if (state.siyuanMode === 'duplicate') {
            return okJson([{ id: '20260104000000-dup0001', ial: '{: id="20260104000000-dup0001"}' }]);
          }
          return okJson([{ id: '20260104000000-new0001', ial: '{: id="20260104000000-new0001"}' }]);
        }
        return okJson([]);
      }
      if (endpoint === '/api/block/getChildBlocks') {
        if (state.siyuanMode === 'duplicate') {
          return okJson([
            { id: '20260104000000-dup0001', type: 'h', subType: 'h5', content: '归纳法的隐含边界：从射手假说到农场主假说' },
            { id: '20260104000000-par0001', type: 'p', content: '经验归纳依赖观察样本的稳定性，但局部规律未必反映底层系统的真实约束。' },
          ]);
        }
        return okJson([{ id: '20260104000000-new0001', type: 'h', subType: 'h5', content: '' }]);
      }
      if (endpoint === '/api/filetree/createDocWithMd') return okJson('20260105000000-newdoc1');
      if (endpoint === '/api/block/appendBlock' || endpoint === '/api/block/prependBlock') {
        return okJson([{
          doOperations: [{
            action: 'insert',
            id: '20260105000000-blk0001',
            data: '<div data-node-id="20260105000000-blk0001" data-type="NodeHeading" data-subtype="h5"></div>',
          }],
        }]);
      }
      if (endpoint === '/api/attr/getBlockAttrs') return okJson({});
      if (endpoint === '/api/av/renderAttributeView') return okJson({ viewID: '20260105000000-view001' });
      return okJson(null);
    }

    async function dispatch(requestId, action, params) {
      state.calls[action] = (state.calls[action] || 0) + 1;
      switch (action) {
        case 'appearance':
          state.appearanceCalls.push({ dark: Boolean(params.dark), bgHex: String(params.bgHex || '') });
          return replyOk(requestId, { ok: true });
        case 'copyText':
          state.copiedTexts.push(String(params.text || ''));
          return replyOk(requestId, { ok: true });
        case 'getDeviceInfo':
          return replyOk(requestId, {
            appVersion: '0.1.0',
            versionCode: 1,
            androidSdk: 35,
            webViewVersion: 'Chromium-QA/135.0',
            deviceModel: 'QA Virtual Phone 390x844',
          });
        case 'webdavStatus':
          return replyOk(requestId, {
            username: state.webdavUsername,
            accountId: state.webdavAccountId,
            connected: state.webdavConnected,
          });
        case 'webdavConnect':
          state.webdavUsername = String(params.username || '').trim();
          state.webdavConnected = true;
          return replyOk(requestId, {
            username: state.webdavUsername,
            accountId: state.webdavAccountId,
            connected: true,
          });
        case 'webdavDisconnect':
          state.webdavConnected = false;
          return replyOk(requestId, { ok: true });
        case 'webdavRequest': {
          const p = String(params.path || '').replace(/\\\\/g, '/').replace(/\\/+/g, '/');
          const norm = p.startsWith('/') ? p : '/' + p;
          if (params.method === 'MKCOL') {
            const d = norm.replace(/\\/+$/, '');
            const existed = davDirs.has(d);
            davDirs.add(d);
            return replyOk(requestId, { status: existed ? 405 : 201 });
          }
          if (params.method === 'PUT') {
            davTextFiles.set(norm, String(params.body || ''));
            return replyOk(requestId, { status: 201 });
          }
          if (params.method === 'PROPFIND') {
            const d = norm.replace(/\\/+$/, '');
            if (!davDirs.has(d)) return replyOk(requestId, { status: 404, body: 'Not Found' });
            const pref = d + '/';
            const children = [];
            for (const k of davTextFiles.keys()) {
              if (k.startsWith(pref)) {
                const rest = k.slice(pref.length);
                if (rest && !rest.includes('/')) children.push(rest);
              }
            }
            return replyOk(requestId, { status: 207, body: buildPropfindXml(d, children) });
          }
          if (params.method === 'GET') {
            if (davBinaryPaths.has(norm)) {
              const r = await fetch('/__qa/prepare-download/' + encodeURIComponent(norm));
              const j = await r.json();
              return replyOk(requestId, { status: 200, downloadUrl: j.downloadUrl });
            }
            if (davTextFiles.has(norm)) {
              return replyOk(requestId, { status: 200, body: davTextFiles.get(norm) });
            }
            return replyOk(requestId, { status: 404, body: 'Not Found' });
          }
          return replyErr(requestId, 'Unsupported method', 'INVALID_METHOD');
        }
        case 'siyuanGetConfig':
          return replyOk(requestId, { serverUrl: state.siyuanServerUrl, hasToken: state.siyuanHasToken });
        case 'siyuanConfigure':
          state.siyuanServerUrl = String(params.serverUrl || state.siyuanServerUrl);
          if (params.token) state.siyuanHasToken = true;
          return replyOk(requestId, {
            connected: state.siyuanMode !== 'unreachable',
            serverUrl: state.siyuanServerUrl,
            hasToken: state.siyuanHasToken,
            error: state.siyuanMode === 'unreachable' ? '未能连接思源笔记' : undefined,
          });
        case 'siyuanRequest': {
          const parsedBody = params.bodyJson ? JSON.parse(params.bodyJson) : {};
          return replyOk(requestId, handleSiYuan(params.endpoint, parsedBody));
        }
        case 'siyuanOpenApp':
          state.openAppCalls += 1;
          return replyOk(requestId, { launched: true });
        case 'siyuanOpenBlock':
          state.openBlockCalls.push(String(params.blockId || ''));
          return replyOk(requestId, { launched: true });
        case 'aiGetConfig':
          return replyOk(requestId, {
            provider: state.aiProvider,
            baseUrl: state.aiBaseUrl,
            modelId: state.aiModelId,
            hasApiKey: state.aiHasApiKey,
          });
        case 'aiConfigure':
          state.aiProvider = params.provider || state.aiProvider;
          state.aiBaseUrl = params.baseUrl || state.aiBaseUrl;
          state.aiModelId = params.modelId || state.aiModelId;
          if (params.apiKey) state.aiHasApiKey = true;
          return replyOk(requestId, {
            provider: state.aiProvider,
            baseUrl: state.aiBaseUrl,
            modelId: state.aiModelId,
            hasApiKey: state.aiHasApiKey,
          });
        case 'aiTestConnection':
          return replyOk(requestId, {
            ok: state.aiHasApiKey,
            detail: state.aiHasApiKey ? '已连通 ' + state.aiProvider + ' (' + state.aiModelId + ')' : '未配置 API Key',
          });
        case 'aiStreamStart': {
          if (!state.aiHasApiKey) {
            return replyErr(requestId, '尚未配置 AI API Key', 'MISSING_API_KEY');
          }
          state.aiStreamStarts.push(params);
          const streamId = params.streamId;
          const streamState = { cancelled: false, timers: [] };
          state.activeStreams.set(streamId, streamState);
          replyOk(requestId, { started: true });

          const srcMatch = String(params.systemPrompt || '').match(/\\[sourceId:\\s*([a-zA-Z0-9_.:-]+)\\]/);
          const sid = srcMatch ? srcMatch[1] : 'src_ch1_b1_s1';
          const chunks = [
            '根据当前卡片与离线原文，',
            '射手假说与农场主假说都揭示了归纳推理的边界',
            ' [引用原句](#book-source-' + sid + ')。',
          ];

          if (state.aiHoldStream) {
            // Emit first chunk quickly, then wait long enough for UI Stop button click
            streamState.timers.push(setTimeout(() => {
              if (!streamState.cancelled) emitEvent('ai-stream-delta', { streamId, delta: chunks[0] });
            }, 30));
            streamState.timers.push(setTimeout(() => {
              if (!streamState.cancelled) {
                emitEvent('ai-stream-delta', { streamId, delta: chunks[1] + chunks[2] });
                state.activeStreams.delete(streamId);
                emitEvent('ai-stream-done', { streamId, finishReason: 'stop' });
              }
            }, 8000));
          } else {
            chunks.forEach((chunk, idx) => {
              streamState.timers.push(setTimeout(() => {
                if (streamState.cancelled) return;
                emitEvent('ai-stream-delta', { streamId, delta: chunk });
                if (idx === chunks.length - 1) {
                  state.activeStreams.delete(streamId);
                  emitEvent('ai-stream-done', { streamId, finishReason: 'stop' });
                }
              }, state.aiChunkDelayMs * (idx + 1)));
            });
          }
          return;
        }
        case 'aiStreamCancel': {
          const sid = params.streamId;
          state.aiStreamCancels.push(sid);
          const st = state.activeStreams.get(sid);
          if (st) {
            st.cancelled = true;
            st.timers.forEach((t) => clearTimeout(t));
            state.activeStreams.delete(sid);
            emitEvent('ai-stream-error', { streamId: sid, error: '已停止生成', cancelled: true });
          }
          return replyOk(requestId, { ok: true });
        }
        default:
          return replyErr(requestId, 'Unknown action: ' + action, 'UNKNOWN_ACTION');
      }
    }

    window.FolioNative = {
      call(requestId, action, payloadJson) {
        let params = {};
        try { params = payloadJson ? JSON.parse(payloadJson) : {}; } catch {}
        void dispatch(requestId, action, params);
      },
    };
  })();`;
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Map();
    this.ws = null;
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', (err) => reject(new Error(`CDP WebSocket error: ${err.message || err}`)));
      ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`CDP ${entry.method} error: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        } else if (msg.method) {
          const list = this.eventListeners.get(msg.method);
          if (list) {
            for (const fn of list) fn(msg.params);
          }
        }
      });
    });
  }

  on(method, fn) {
    if (!this.eventListeners.has(method)) this.eventListeners.set(method, new Set());
    this.eventListeners.get(method).add(fn);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, 20_000);
      this.pending.set(id, {
        method,
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Unknown JS exception';
      throw new Error(`Page eval failed: ${desc}`);
    }
    return res.result?.value;
  }

  async close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(cdp, predicateExpr, desc, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await cdp.eval(`Boolean(${predicateExpr})`);
    if (val) return;
    await sleep(60);
  }
  const bodySnippet = await cdp.eval(`document.body.innerText.slice(0, 400)`).catch(() => '');
  throw new Error(`Timed out waiting for [${desc}]. Visible text: ${JSON.stringify(bodySnippet)}`);
}

async function capturePng(cdp, outDir, filename) {
  await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`).catch(() => {});
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
    clip: { x: 0, y: 0, width: VIEWPORT.width, height: VIEWPORT.height, scale: VIEWPORT.deviceScaleFactor },
  });
  const filePath = path.join(outDir, filename);
  fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
  return filePath;
}

async function dispatchTouchSwipe(cdp, x1, y1, x2, y2, steps = 8) {
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: x1, y: y1, id: 1 }],
  });
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: Math.round(x1 + (x2 - x1) * t), y: Math.round(y1 + (y2 - y1) * t), id: 1 }],
    });
    await sleep(16);
  }
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
  // The summary screen suppresses synthetic clicks for ~380ms after a touch gesture,
  // so wait past that window before the next tap assertion.
  await sleep(460);
}

async function dispatchMouseClick(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
  await sleep(160);
}

// Same ignore list the summary screen uses, so the QA tap never lands on a control.
const TAP_IGNORE_SELECTOR =
  "a, button, input, select, textarea, summary, [role='button'], .m-cite-btn, .m-card-parent-btn, img, .m-summary-hud-top, .m-summary-hud-bottom, .m-siyuan-recovery";

/**
 * Picks a y coordinate (preferring 420) where a real coordinate tap lands on
 * plain card content inside the reading stage.
 */
async function pickSummaryTapY(cdp, x) {
  return cdp.eval(`(() => {
    if (!document.querySelector('[data-screen="summary-card"]')) return -1;
    const ignore = ${JSON.stringify(TAP_IGNORE_SELECTOR)};
    for (const y of [420, 440, 400, 460, 380, 480, 360, 500, 340, 520, 300, 560]) {
      const el = document.elementFromPoint(${x}, y);
      if (!el) continue;
      if (el.closest(ignore)) continue;
      if (el.closest('.m-card-minimal-footer')) continue;
      if (!el.closest('.m-card-stage')) continue;
      return y;
    }
    return -1;
  })()`);
}

async function tapSummaryZone(cdp, x) {
  const y = await pickSummaryTapY(cdp, x);
  assert(y > 0, `Could not find a non-interactive tap row at x=${x} on the summary card`);
  await dispatchMouseClick(cdp, x, y);
  return y;
}

async function ensureSummaryHudVisible(cdp) {
  const onSummary = await cdp.eval(`Boolean(document.querySelector('[data-screen="summary-card"]'))`);
  if (!onSummary) return false;
  const hidden = await cdp.eval(
    `Boolean(document.querySelector('.m-summary-hud-top.hidden-hud') || document.querySelector('.m-summary-hud-bottom.hidden-hud'))`,
  );
  if (!hidden) return false;
  await tapSummaryZone(cdp, 195);
  await waitFor(
    cdp,
    `!document.querySelector('.m-summary-hud-top.hidden-hud') && !document.querySelector('.m-summary-hud-bottom.hidden-hud')`,
    'summary HUD expanded',
  );
  return true;
}

async function launchHeadlessBrowser(exe, userDataDir) {
  const proc = spawn(
    exe,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-extensions',
      '--mute-audio',
      'about:blank',
    ],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stderrBuf = '';
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Browser did not expose DevTools endpoint within 15s. stderr=${stderrBuf.slice(-400)}`));
    }, 15_000);
    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Browser exited prematurely with code ${code}. stderr=${stderrBuf.slice(-400)}`));
    });
  });

  // Query page target from HTTP JSON list
  const httpOrigin = wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '');
  const targets = await (await fetch(`${httpOrigin}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === 'page');
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error('Could not find page target in headless browser');
  }

  return { proc, pageWsUrl: pageTarget.webSocketDebuggerUrl };
}

async function runVerification() {
  const outDir = DEFAULT_OUT_DIR;
  fs.mkdirSync(outDir, { recursive: true });
  assert(fs.existsSync(path.join(DEFAULT_WEB_DIR, 'index.html')), `Missing ${DEFAULT_WEB_DIR}/index.html — run npm run mobile:build:web first`);

  const fixtures = buildQaFixtures();
  const { server, baseUrl } = await startStaticAndDownloadServer(DEFAULT_WEB_DIR, fixtures);
  const browserExe = findBrowserExecutable();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-mobile-qa-'));

  let browserProc = null;
  let cdp = null;
  const results = [];
  const screenshots = [];
  const pageErrors = [];
  const consoleErrors = [];

  async function check(name, fn) {
    try {
      const detail = await fn();
      results.push({ name, status: 'PASS', detail: detail ?? 'ok' });
      console.log(`  [PASS] ${name}${detail ? ` — ${detail}` : ''}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ name, status: 'FAIL', error: msg });
      console.error(`  [FAIL] ${name} — ${msg}`);
    }
  }

  try {
    const launched = await launchHeadlessBrowser(browserExe, profileDir);
    browserProc = launched.proc;
    cdp = new CdpClient(launched.pageWsUrl);
    await cdp.connect();

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', VIEWPORT);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: 'light' }],
    });

    cdp.on('Runtime.exceptionThrown', (params) => {
      const text = params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'Uncaught exception';
      pageErrors.push(text);
    });
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        const text = (params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        consoleErrors.push(text);
      }
    });

    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: buildNativeBridgeInjectionScript(fixtures),
    });

    await cdp.send('Page.navigate', { url: `${baseUrl}/index.html` });
    await waitFor(cdp, `document.querySelector('[data-screen="bookshelf"]')`, 'bookshelf mount');

    // Verify cold-start auto-sync loads all 4 real books (with EPUB blobs, snapshots, desktop chats)
    // automatically via syncEngine -> IndexedDB WITHOUT manually clicking the sync button!
    await check('1. WebDAV cold-start auto-sync & offline bookshelf hydration', async () => {
      await waitFor(
        cdp,
        `document.querySelectorAll('.m-book-card').length === 2`,
        'cold-start auto-sync hydrated 2 default-group books in grid',
        10_000,
      );
      const autoSynced = true;
      await sleep(350);
      const info = await cdp.eval(`(() => {
        const grid = document.querySelector('.m-book-grid');
        const cols = grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0;
        const donePill = document.querySelector('.m-group-pill.done');
        const overflow = document.documentElement.scrollWidth > window.innerWidth;
        const coverImgs = document.querySelectorAll('.m-book-card img.m-cover-img').length;
        const syncBtn = document.querySelector('button[aria-label="立即同步书架"]');
        return {
          theme: document.documentElement.getAttribute('data-theme'),
          cols,
          coverImgs,
          doneText: donePill ? donePill.textContent.replace(/\\s+/g, ' ').trim() : '',
          hasContinueCard: Boolean(document.querySelector('.m-continue-card')),
          overflow,
          syncDotCount: syncBtn ? syncBtn.querySelectorAll('.m-status-dot').length : -1,
        };
      })()`);
      assert.equal(info.theme, 'sugar', `Expected default sugar theme under light system, got ${info.theme}`);
      assert.equal(info.cols, 3, `Expected 3-column grid, got ${info.cols}`);
      assert(info.doneText.includes('已完结') && info.doneText.includes('1'), `Expected 已完结 1 pill, got ${info.doneText}`);
      assert(info.hasContinueCard, 'Expected continue reading hero card');
      assert(!info.overflow, 'Horizontal overflow detected on bookshelf');
      assert.equal(
        info.syncDotCount,
        0,
        `Expected NO .m-status-dot inside the sync button after a successful sync, found ${info.syncDotCount}`,
      );
      screenshots.push(await capturePng(cdp, outDir, '01-bookshelf-sugar.png'));
      assert(info.coverImgs >= 1, `Expected extracted EPUB cover images to render on bookshelf after sync, got coverImgs=${info.coverImgs} (check BookshelfScreen hydratedRef + cancelled race on double setBooks)`);
      return `3 active books + 1 completed, 3-col grid, covers=${info.coverImgs}, theme=${info.theme}, autoSynced=${autoSynced}, statusDot=0`;
    });

    await check('2. Theme switching (system light/dark, sugar, light, dark) + appearance bridge', async () => {
      // System dark emulation
      await cdp.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: 'dark' }],
      });
      await waitFor(cdp, `document.documentElement.getAttribute('data-theme') === 'dark'`, 'system -> dark');
      screenshots.push(await capturePng(cdp, outDir, '02-bookshelf-dark.png'));

      await cdp.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: 'light' }],
      });
      await waitFor(cdp, `document.documentElement.getAttribute('data-theme') === 'sugar'`, 'system -> sugar');

      // Open settings and test explicit light -> dark -> sugar
      await cdp.eval(`document.querySelector('button[aria-label="打开设置"]').click()`);
      await waitFor(cdp, `document.querySelector('[data-screen="settings"]')`, 'settings screen');

      // Auto-sync settings inside the 坚果云同步 card
      const autoSyncSwitch = await cdp.eval(`(() => {
        const btn = document.querySelector('section[aria-label="坚果云同步"] button[role="switch"][aria-label="自动同步"]');
        if (!btn) return null;
        btn.scrollIntoView({ block: 'center' });
        return { checked: btn.getAttribute('aria-checked') };
      })()`);
      assert(autoSyncSwitch, 'Missing 自动同步 switch in 坚果云同步 settings card');
      assert.equal(autoSyncSwitch.checked, 'true', `Expected 自动同步 default aria-checked="true", got ${autoSyncSwitch.checked}`);
      const intervalChoices = await cdp.eval(`[...document.querySelectorAll('section[aria-label="坚果云同步"] [role="radiogroup"][aria-label="自动同步间隔"] button[role="radio"]')].map(b => ({ label: b.textContent.trim(), checked: b.getAttribute('aria-checked') }))`);
      assert.equal(intervalChoices.length, 3, `Expected 3 auto-sync interval choices, got ${JSON.stringify(intervalChoices)}`);
      assert.equal(intervalChoices.find((c) => c.label === '5 分钟')?.checked, 'true', `Expected 5 分钟 to be the active default interval, got ${JSON.stringify(intervalChoices)}`);
      await sleep(120);
      screenshots.push(await capturePng(cdp, outDir, '10-settings-screen.png'));

      for (const [label, expected] of [['写味·浅白', 'light'], ['写味·墨', 'dark'], ['写味·糖', 'sugar']]) {
        await cdp.eval(`([...document.querySelectorAll('.m-theme-opt')].find(b => b.textContent.includes(${JSON.stringify(label)}))).click()`);
        await waitFor(cdp, `document.documentElement.getAttribute('data-theme') === ${JSON.stringify(expected)}`, `theme=${expected}`);
      }
      // Return to bookshelf via back button
      await cdp.eval(`document.querySelector('button[aria-label="返回书架"]').click()`);
      await waitFor(cdp, `document.querySelector('[data-screen="bookshelf"]')`, 'back to bookshelf');

      const appCalls = await cdp.eval(`window.__folioQaControl.state.appearanceCalls`);
      const hasLight = appCalls.some((c) => !c.dark && c.bgHex.toUpperCase() === '#F5F5F3');
      const hasDark = appCalls.some((c) => c.dark && c.bgHex.toUpperCase() === '#151412');
      const hasSugar = appCalls.some((c) => !c.dark && c.bgHex.toUpperCase() === '#F0ECE5');
      assert(hasLight && hasDark && hasSugar, `Missing native appearance sync calls: ${JSON.stringify(appCalls)}`);
      return `Verified system/sugar/light/dark & ${appCalls.length} native appearance updates`;
    });

    await check('3. Bookshelf search, group pills, grid/list toggle, sort, and action sheet', async () => {
      // Search filter
      await cdp.eval(`document.querySelector('button[aria-label="搜索书架"]').click()`);
      await waitFor(cdp, `document.querySelector('input[aria-label="搜索书名或作者"]')`, 'search input');
      await cdp.eval(`(() => {
        const el = document.querySelector('input[aria-label="搜索书名或作者"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, '刘慈欣');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(cdp, `document.querySelectorAll('.m-book-card').length === 1`, 'search filtered to 1 book');
      // Cancel search
      await cdp.eval(`([...document.querySelectorAll('button')].find(b => b.textContent.trim() === '取消')).click()`);
      await waitFor(cdp, `document.querySelectorAll('.m-book-card').length === 2`, 'search cleared');

      // Group filter: 精读 -> 1 book (excluded from 默认), 已完结 -> 1 book, 默认 -> 2 books
      await cdp.eval(`([...document.querySelectorAll('.m-group-pill')].find(b => b.textContent.trim() === '精读')).click()`);
      await waitFor(cdp, `document.querySelectorAll('.m-book-card').length === 1`, 'group 精读 has 1 book');
      await cdp.eval(`document.querySelector('.m-group-pill.done').click()`);
      await waitFor(cdp, `document.querySelectorAll('.m-book-card').length === 1`, 'group 已完结 has 1 book');
      await cdp.eval(`([...document.querySelectorAll('.m-group-pill')].find(b => b.textContent.trim() === '默认')).click()`);
      await waitFor(cdp, `document.querySelectorAll('.m-book-card').length === 2`, 'back to default group');

      // Grid <-> List toggle & Custom Savor Sort Sheet
      await cdp.eval(`document.querySelector('button[aria-label="切换为紧凑列表"]').click()`);
      await waitFor(cdp, `document.querySelectorAll('.m-book-row').length === 2`, 'list view 2 rows');
      await cdp.eval(`document.querySelector('button[aria-label="书籍排序方式"]').click()`);
      await waitFor(cdp, `document.querySelector('.m-sheet[aria-label="书籍排序方式"]')`, 'custom sort bottom sheet');
      await cdp.eval(`([...document.querySelectorAll('.m-sheet[aria-label="书籍排序方式"] button[role="radio"]')].find(b => b.textContent.includes('按书名'))).click()`);
      await waitFor(cdp, `!document.querySelector('.m-sheet[aria-label="书籍排序方式"]')`, 'sort sheet closed after selecting title');
      await sleep(100);
      const titlesSorted = await cdp.eval(`[...document.querySelectorAll('.m-book-row-main .folio-truncate')].filter((_, i) => i % 2 === 0).map(e => e.textContent.trim())`);
      assert.equal(titlesSorted.length, 2, 'Expected 2 sorted rows');
      await cdp.eval(`document.querySelector('button[aria-label="切换为三列书封网格"]').click()`);
      await waitFor(cdp, `document.querySelectorAll('.m-book-card').length === 2`, 'restored grid view');
      // Verify cover images have no dark overlay pill blocking cover artwork
      const coverOverlayCount = await cdp.eval(`document.querySelectorAll('.m-book-more-pill').length`);
      assert.equal(coverOverlayCount, 0, 'Book covers must not have dark overlay pills blocking artwork');

      // More action bottom sheet -> toggle completed -> verify done count increments -> undo
      await cdp.eval(`document.querySelector('button[aria-label="置身事内 更多操作"]').click()`);
      await waitFor(cdp, `document.querySelector('.m-sheet[role="dialog"]')`, 'book action sheet');
      const actionLabels = await cdp.eval(`[...document.querySelectorAll('.m-action-row')].map(r => r.textContent.trim())`);
      assert(actionLabels.some((t) => t.includes('阅读总结卡片')), 'Missing summary action');
      assert(actionLabels.some((t) => t.includes('阅读 EPUB 原文')), 'Missing epub action');
      assert(actionLabels.some((t) => t.includes('设置分组')), 'Missing group action');
      assert(actionLabels.some((t) => t.includes('标记为完结')), 'Missing complete action');
      await cdp.eval(`([...document.querySelectorAll('.m-action-row')].find(r => r.textContent.includes('标记为完结'))).click()`);
      await waitFor(cdp, `document.querySelector('.m-group-pill.done').textContent.includes('2')`, 'done count -> 2');
      // Undo via toast action
      await cdp.eval(`([...document.querySelectorAll('.m-toast-action, button')].find(b => b.textContent.trim() === '撤销')).click()`);
      await waitFor(cdp, `document.querySelector('.m-group-pill.done').textContent.includes('1')`, 'done count restored -> 1');
      return 'Search, groups, done count+undo, grid/list, sort, and 4-action bottom sheet all verified';
    });

    await check('4. Summary card immersive mode: borderless card, 3-zone tap, HUDs, swipe & citation drawer', async () => {
      // Open 三体 summary cards
      await cdp.eval(`document.querySelector('button[aria-label="三体 更多操作"]').click()`);
      await waitFor(cdp, `document.querySelector('.m-sheet[role="dialog"]')`, 'action sheet for 三体');
      await cdp.eval(`([...document.querySelectorAll('.m-action-row')].find(r => r.textContent.includes('阅读总结卡片'))).click()`);
      await waitFor(cdp, `document.querySelector('article.m-card-surface[data-card-id="item_1"]')`, 'item_1 summary card');
      await sleep(200);

      const layoutInfo = await cdp.eval(`(() => {
        const articles = document.querySelectorAll('article.m-card-surface');
        const surface = articles[0];
        const stage = document.querySelector('.m-card-stage');
        const screen = document.querySelector('.m-screen[data-screen="summary-card"]');
        const title = document.querySelector('h2.m-card-title');
        const body = document.querySelector('.m-note-body');
        const titleRect = title.getBoundingClientRect();
        const bodyRect = body.getBoundingClientRect();
        const glue = document.querySelector('.cite-glue');
        const crumbText = document.querySelector('.m-card-crumb')?.textContent?.trim() || '';
        const hasFlowSwitch = /文档流|连续流|标题在下/.test(document.body.innerText);
        const surfaceStyle = getComputedStyle(surface);
        const stageStyle = getComputedStyle(stage);
        const screenStyle = getComputedStyle(screen);
        return {
          cardCount: articles.length,
          titleAboveBody: titleRect.bottom <= bodyRect.top + 1,
          titleText: title.textContent.trim(),
          crumbText,
          glueNowrap: glue ? getComputedStyle(glue).whiteSpace === 'nowrap' : false,
          glueText: glue ? glue.textContent : '',
          hasFlowSwitch,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          surfaceBorder: surfaceStyle.borderTopWidth,
          surfaceRadius: surfaceStyle.borderTopLeftRadius,
          surfaceShadow: surfaceStyle.boxShadow,
          stageBg: stageStyle.backgroundColor,
          stagePadding: stageStyle.paddingLeft,
          screenBg: screenStyle.backgroundColor,
          navBtnCount: document.querySelectorAll('.m-card-nav-btn').length,
          hasPrevNextText: /上一张|下一张/.test(document.body.innerText),
          hudTopHidden: Boolean(document.querySelector('.m-summary-hud-top.hidden-hud')),
          hudBottomHidden: Boolean(document.querySelector('.m-summary-hud-bottom.hidden-hud')),
          footerProgress: Boolean(document.querySelector('.m-card-minimal-footer [role="progressbar"][aria-label="全书单卡阅读进度"]')),
        };
      })()`);
      assert.equal(layoutInfo.cardCount, 1, `Single-card mode must render 1 card, got ${layoutInfo.cardCount}`);
      assert(layoutInfo.titleAboveBody, 'Card title must be fixed ABOVE note body');
      assert(!layoutInfo.hasFlowSwitch, 'Must NOT render document-flow or title-position switch');
      assert(layoutInfo.glueNowrap, 'Citation glue span must have white-space: nowrap');
      assert(!layoutInfo.overflow, 'Horizontal overflow detected on summary card screen');
      assert.equal(layoutInfo.surfaceBorder, '0px', `Card surface must have no border, got ${layoutInfo.surfaceBorder}`);
      assert.equal(layoutInfo.surfaceRadius, '0px', `Card surface must have no border-radius, got ${layoutInfo.surfaceRadius}`);
      assert.equal(layoutInfo.surfaceShadow, 'none', `Card surface must have no box-shadow, got ${layoutInfo.surfaceShadow}`);
      assert.equal(layoutInfo.stagePadding, '0px', `Card stage must be full-bleed (padding 0), got ${layoutInfo.stagePadding}`);
      assert.equal(layoutInfo.stageBg, layoutInfo.screenBg, `Card stage background (${layoutInfo.stageBg}) must match the screen canvas (${layoutInfo.screenBg})`);
      assert.equal(layoutInfo.navBtnCount, 0, `Legacy 上一张/下一张 nav buttons must be gone, found ${layoutInfo.navBtnCount}`);
      assert(!layoutInfo.hasPrevNextText, 'Summary screen must not render 上一张 / 下一张 text');
      assert(layoutInfo.hudTopHidden && layoutInfo.hudBottomHidden, 'Both HUDs must start hidden for pure immersive reading');
      assert(layoutInfo.footerProgress, 'Minimal footer must keep the whole-book progressbar');
      screenshots.push(await capturePng(cdp, outDir, '03-summary-card-sugar.png'));
      assert(!layoutInfo.crumbText.startsWith('第 0 章'), `Summary card breadcrumb displayed 0-based chapter index: ${JSON.stringify(layoutInfo.crumbText)}`);
      assert(!layoutInfo.crumbText.includes('第 1 章 · 第 1 章'), `Summary card breadcrumb duplicated chapter prefix: ${JSON.stringify(layoutInfo.crumbText)}`);

      // Vertical touch scroll inside card must NOT flip cards
      await dispatchTouchSwipe(cdp, 195, 500, 195, 320, 8);
      const stillItem1 = await cdp.eval(`document.querySelector('article.m-card-surface')?.getAttribute('data-card-id')`);
      assert.equal(stillItem1, 'item_1', `Vertical scroll accidentally flipped card to ${stillItem1}`);
      const hudAfterScroll = await cdp.eval(`Boolean(document.querySelector('.m-summary-hud-top.hidden-hud'))`);
      assert(hudAfterScroll, 'Vertical scroll must not toggle the HUD');

      // Horizontal left swipe MUST flip to level-6 sub-card (item_1_sub)
      await dispatchTouchSwipe(cdp, 310, 420, 70, 420, 8);
      await waitFor(cdp, `document.querySelector('article.m-card-surface[data-card-id="item_1_sub"]')`, 'swiped to level-6 item_1_sub');

      // Verify level-6 parent jump button jumps back to item_1
      const hasParentBtn = await cdp.eval(`Boolean(document.querySelector('.m-card-parent-btn'))`);
      assert(hasParentBtn, 'Level-6 sub-card must show parent breadcrumb jump button');
      await cdp.eval(`document.querySelector('.m-card-parent-btn').click()`);
      await waitFor(cdp, `document.querySelector('article.m-card-surface[data-card-id="item_1"]')`, 'parent jump -> item_1');

      // Right-zone tap -> next card; left-zone tap -> previous card
      await tapSummaryZone(cdp, 340);
      await waitFor(cdp, `document.querySelector('article.m-card-surface[data-card-id="item_1_sub"]')`, 'right-zone tap -> item_1_sub');
      await tapSummaryZone(cdp, 50);
      await waitFor(cdp, `document.querySelector('article.m-card-surface[data-card-id="item_1"]')`, 'left-zone tap -> item_1');

      // Middle-zone tap reveals both HUDs
      await tapSummaryZone(cdp, 195);
      await waitFor(
        cdp,
        `!document.querySelector('.m-summary-hud-top.hidden-hud') && !document.querySelector('.m-summary-hud-bottom.hidden-hud')`,
        'middle-zone tap shows both HUDs',
      );
      const hudControls = await cdp.eval(`(() => {
        const top = document.querySelector('.m-summary-hud-top');
        const bottom = document.querySelector('.m-summary-hud-bottom');
        const has = (root, sel) => Boolean(root && root.querySelector(sel));
        const visible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const actionLabels = [...(bottom ? bottom.querySelectorAll('.m-card-action-btn') : [])].map(b => b.textContent.replace(/\\s+/g, ' ').trim());
        const actionHeights = [...(bottom ? bottom.querySelectorAll('.m-card-action-btn') : [])].map(b => Math.round(b.getBoundingClientRect().height));
        return {
          back: has(top, 'button[aria-label="返回书架"]'),
          epub: has(top, 'button[aria-label="切换到 EPUB 原文"]'),
          toc: has(bottom, 'button[aria-label="章节目录"]'),
          search: has(bottom, 'button[aria-label="书内检索"]'),
          citations: has(bottom, 'button[aria-label="隐藏原文引用角标"], button[aria-label="显示原文引用角标"]'),
          typo: has(bottom, 'button[aria-label="排版设置"]'),
          slider: has(bottom, 'input[aria-label="全书单卡进度滑块"]'),
          prevChapter: has(bottom, 'button[aria-label="上一章"]'),
          nextChapter: has(bottom, 'button[aria-label="下一章"]'),
          epubHasText: /原文/.test(top?.querySelector('button[aria-label="切换到 EPUB 原文"]')?.textContent || ''),
          actionLabels,
          actionHeights,
          topVisible: visible(top),
          bottomVisible: visible(bottom),
          topAriaHidden: top?.getAttribute('aria-hidden'),
        };
      })()`);
      assert(hudControls.topVisible && hudControls.bottomVisible, 'Both HUDs must be visible after a middle-zone tap');
      assert.equal(hudControls.topAriaHidden, 'false', `Visible HUD must have aria-hidden="false", got ${hudControls.topAriaHidden}`);
      for (const key of ['back', 'epub', 'toc', 'search', 'citations', 'typo', 'slider', 'prevChapter', 'nextChapter']) {
        assert(hudControls[key], `HUD is missing the ${key} control`);
      }
      assert(hudControls.epubHasText, '原文 button must keep its 原文 label');
      assert.deepEqual(
        hudControls.actionLabels.map((t) => t.replace(/\s+/g, '').replace(/\d+$/, '')),
        ['复制', '发思源', '问AI'],
        `Bottom HUD action bar mismatch: ${JSON.stringify(hudControls.actionLabels)}`,
      );
      assert(hudControls.actionHeights.every((h) => h >= 44), `Action buttons must keep 44px+ hit areas, got ${JSON.stringify(hudControls.actionHeights)}`);
      await sleep(260);
      screenshots.push(await capturePng(cdp, outDir, '03b-summary-card-hud.png'));

      // Middle-zone tap again hides the HUDs
      await tapSummaryZone(cdp, 195);
      await waitFor(
        cdp,
        `document.querySelector('.m-summary-hud-top.hidden-hud') && document.querySelector('.m-summary-hud-bottom.hidden-hud')`,
        'second middle-zone tap hides HUDs',
      );
      const hiddenAria = await cdp.eval(`document.querySelector('.m-summary-hud-top')?.getAttribute('aria-hidden')`);
      assert.equal(hiddenAria, 'true', `Hidden HUD must set aria-hidden="true", got ${hiddenAria}`);

      // Re-open the HUD for the remaining interactions
      await tapSummaryZone(cdp, 195);
      await waitFor(cdp, `!document.querySelector('.m-summary-hud-top.hidden-hud')`, 'HUD re-expanded');

      // Citation visibility toggle
      await cdp.eval(`document.querySelector('button[aria-label="隐藏原文引用角标"]').click()`);
      await waitFor(cdp, `Boolean(document.querySelector('.m-hide-citations'))`, 'citations hidden');
      await cdp.eval(`document.querySelector('button[aria-label="显示原文引用角标"]').click()`);
      await waitFor(cdp, `!document.querySelector('.m-hide-citations')`, 'citations shown again');

      // Click citation [1] -> verify centered spacious citation modal + highlighted original sentence + "在原书中打开"
      await cdp.eval(`document.querySelector('.m-cite-btn[data-source-id="src_ch1_b1_s1"]').click()`);
      await waitFor(cdp, `document.querySelector('section[aria-label="原文引用抽屉"] mark.m-cite-highlight')`, 'centered citation modal');
      const sheetMetrics = await cdp.eval(`(() => {
        const sheet = document.querySelector('section[aria-label="原文引用抽屉"]');
        const mark = sheet.querySelector('mark.m-cite-highlight');
        const para = sheet.querySelector('.m-cite-peek-para');
        const openBtn = [...sheet.querySelectorAll('button')].find(b => b.textContent.includes('在原书中打开'));
        const r = sheet.getBoundingClientRect();
        const centerDiffY = Math.abs((r.top + r.bottom) / 2 - window.innerHeight / 2);
        return {
          heightRatio: Number((r.height / window.innerHeight).toFixed(2)),
          centerDiffY: Math.round(centerDiffY),
          fontSizePx: para ? parseFloat(getComputedStyle(para).fontSize) : 0,
          markText: mark ? mark.textContent.trim() : '',
          hasOpenInBook: Boolean(openBtn),
        };
      })()`);
      assert(sheetMetrics.heightRatio >= 0.72 && sheetMetrics.heightRatio <= 0.88, `Expected spacious ~80% height citation modal, got ${sheetMetrics.heightRatio}`);
      assert(sheetMetrics.centerDiffY <= 24, `Expected citation modal centered vertically, got centerDiffY=${sheetMetrics.centerDiffY}`);
      assert(sheetMetrics.fontSizePx >= 15.5 && sheetMetrics.fontSizePx <= 16.5, `Expected default configurable citation font size ~16px, got ${sheetMetrics.fontSizePx}px`);
      assert(sheetMetrics.markText.includes('射手假说认为'), `Unexpected highlighted citation text: ${sheetMetrics.markText}`);
      assert(sheetMetrics.hasOpenInBook, 'Missing 在原书中打开 button in citation drawer');
      await sleep(280);
      screenshots.push(await capturePng(cdp, outDir, '04-citation-drawer-65pct.png'));

      // Close citation sheet
      await cdp.eval(`document.querySelector('section[aria-label="原文引用抽屉"] button[aria-label="关闭"]').click()`);
      await waitFor(cdp, `!document.querySelector('section[aria-label="原文引用抽屉"]')`, 'citation sheet closed');

      // Copy Markdown
      await ensureSummaryHudVisible(cdp);
      await cdp.eval(`([...document.querySelectorAll('.m-card-action-btn')].find(b => b.textContent.includes('复制'))).click()`);
      await sleep(120);
      const copied = await cdp.eval(`window.__folioQaControl.state.copiedTexts`);
      assert(copied.length >= 1 && copied[0].startsWith('##### 归纳法的隐含边界'), `Unexpected copied markdown: ${copied[0]}`);

      return `Borderless card, 3-zone tap (left/right flip, middle HUD), swipe guard, citation modal (${Math.round(sheetMetrics.heightRatio * 100)}%, ${sheetMetrics.fontSizePx}px), copy OK`;
    });

    await check('5. SiYuan send 4 statuses (created / appended / duplicate / ambiguous) + unreachable recovery', async () => {
      // The action bar lives in the collapsible bottom HUD.
      await ensureSummaryHudVisible(cdp);
      // 5a. created
      await cdp.eval(`window.__folioQaControl.setSiYuanMode('created')`);
      await cdp.eval(`([...document.querySelectorAll('.m-card-action-btn')].find(b => b.textContent.includes('发思源'))).click()`);
      await waitFor(cdp, `document.body.innerText.includes('已新建并写入思源')`, 'siyuan created toast');
      // Click 跳转思源 -> verify siyuanOpenBlock called
      await cdp.eval(`([...document.querySelectorAll('button')].find(b => b.textContent.trim() === '跳转思源')).click()`);
      await sleep(100);
      const openBlocks = await cdp.eval(`window.__folioQaControl.state.openBlockCalls`);
      assert(openBlocks.length >= 1 && /^[0-9]{14}-[a-z0-9]{7}$/.test(openBlocks[0]), `Invalid block jump: ${JSON.stringify(openBlocks)}`);

      // 5b. appended
      await cdp.eval(`window.__folioQaControl.setSiYuanMode('appended')`);
      await cdp.eval(`([...document.querySelectorAll('.m-card-action-btn')].find(b => b.textContent.includes('发思源'))).click()`);
      await waitFor(cdp, `document.body.innerText.includes('已追加至思源')`, 'siyuan appended toast');

      // 5c. duplicate
      await cdp.eval(`window.__folioQaControl.setSiYuanMode('duplicate')`);
      await cdp.eval(`([...document.querySelectorAll('.m-card-action-btn')].find(b => b.textContent.includes('发思源'))).click()`);
      await waitFor(cdp, `document.body.innerText.includes('已存在同名卡片')`, 'siyuan duplicate toast');

      // 5d. ambiguous -> candidate modal
      await cdp.eval(`window.__folioQaControl.setSiYuanMode('ambiguous')`);
      await cdp.eval(`([...document.querySelectorAll('.m-card-action-btn')].find(b => b.textContent.includes('发思源'))).click()`);
      await waitFor(cdp, `document.querySelector('[role="dialog"][aria-label="选择思源目标文档"]')`, 'siyuan ambiguous modal');
      await sleep(260);
      screenshots.push(await capturePng(cdp, outDir, '05-siyuan-ambiguous-modal.png'));
      // Select first candidate (switch mock to appended for targetDocId write)
      await cdp.eval(`window.__folioQaControl.setSiYuanMode('appended')`);
      await cdp.eval(`document.querySelector('[role="dialog"][aria-label="选择思源目标文档"] button').nextElementSibling`); // noop check
      await cdp.eval(`([...document.querySelectorAll('[role="dialog"][aria-label="选择思源目标文档"] button')].find(b => b.textContent.includes('/科幻/科学哲学'))).click()`);
      await waitFor(cdp, `!document.querySelector('[role="dialog"][aria-label="选择思源目标文档"]')`, 'candidate modal resolved');

      // 5e. unreachable -> recovery bar -> 唤起思源 + 重试发送
      await cdp.eval(`window.__folioQaControl.setSiYuanMode('unreachable')`);
      await ensureSummaryHudVisible(cdp);
      await cdp.eval(`([...document.querySelectorAll('.m-card-action-btn')].find(b => b.textContent.includes('发思源'))).click()`);
      await waitFor(cdp, `document.querySelector('.m-siyuan-recovery')`, 'siyuan unreachable recovery bar');
      const recoveryMetrics = await cdp.eval(`(() => {
        const bar = document.querySelector('.m-siyuan-recovery');
        const wakeBtn = [...bar.querySelectorAll('button')].find(b => b.textContent.includes('唤起思源'));
        const retryBtn = [...bar.querySelectorAll('button')].find(b => b.textContent.includes('重试发送'));
        const r = bar.getBoundingClientRect();
        const hitAt = (btn) => {
          const br = btn.getBoundingClientRect();
          const top = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
          return Boolean(top && (top === btn || btn.contains(top)));
        };
        return {
          position: getComputedStyle(bar).position,
          inViewport: r.top >= 0 && r.bottom <= window.innerHeight + 1,
          width: Math.round(r.width),
          wakeClickable: hitAt(wakeBtn),
          retryClickable: hitAt(retryBtn),
        };
      })()`);
      assert.equal(recoveryMetrics.position, 'absolute', `Recovery bar must float above the bottom area, got position=${recoveryMetrics.position}`);
      assert(recoveryMetrics.inViewport, `Recovery bar must be fully visible, got ${JSON.stringify(recoveryMetrics)}`);
      assert(recoveryMetrics.wakeClickable && recoveryMetrics.retryClickable, `Recovery bar buttons must not be covered by toasts or HUD: ${JSON.stringify(recoveryMetrics)}`);
      await sleep(200);
      screenshots.push(await capturePng(cdp, outDir, '06-siyuan-unreachable-recovery.png'));

      await cdp.eval(`([...document.querySelectorAll('.m-siyuan-recovery button')].find(b => b.textContent.includes('唤起思源'))).click()`);
      await sleep(100);
      const openAppCount = await cdp.eval(`window.__folioQaControl.state.openAppCalls`);
      assert(openAppCount >= 1, 'Expected siyuanOpenApp native call');

      // Switch back to reachable and click 重试发送
      await cdp.eval(`window.__folioQaControl.setSiYuanMode('created')`);
      await cdp.eval(`([...document.querySelectorAll('.m-siyuan-recovery button')].find(b => b.textContent.includes('重试发送'))).click()`);
      await waitFor(cdp, `!document.querySelector('.m-siyuan-recovery')`, 'unreachable recovered on retry');

      return `All 4 SiYuan statuses + unreachable recovery (openApp=${openAppCount}, openBlock=${openBlocks[0]}) OK`;
    });

    await check('6. Citation "在原书中打开" -> foliate-js target chapter navigation', async () => {
      // Navigate to Chapter 2 card (item_3) via TOC
      await ensureSummaryHudVisible(cdp);
      await cdp.eval(`document.querySelector('button[aria-label="章节目录"]').click()`);
      await waitFor(cdp, `document.querySelector('.m-sheet[aria-label="章节目录"]')`, 'TOC sheet');
      await cdp.eval(`([...document.querySelectorAll('.m-sheet[aria-label="章节目录"] .m-action-row')].find(r => r.textContent.includes('第 2 章'))).click()`);
      await waitFor(cdp, `document.querySelector('article.m-card-surface[data-card-id="item_3"]')`, 'jumped to chapter 2 card');

      // Click citation [1] in Chapter 2 card (points to OEBPS/text/ch2.xhtml, chapterIndex 1) -> click "在原书中打开"
      await cdp.eval(`document.querySelector('.m-cite-btn[data-source-id="src_ch2_b1_s0"]').click()`);
      await waitFor(cdp, `document.querySelector('section[aria-label="原文引用抽屉"] mark.m-cite-highlight')`, 'ch2 citation drawer');
      await cdp.eval(`([...document.querySelectorAll('section[aria-label="原文引用抽屉"] button')].find(b => b.textContent.includes('在原书中打开'))).click()`);

      await waitFor(cdp, `document.querySelector('[data-screen="epub-reader"] foliate-view')`, 'foliate-view mounted');
      await waitFor(cdp, `(() => {
        const v = document.querySelector('foliate-view');
        const contents = v?.renderer?.getContents?.() || [];
        return contents.length > 0 && Boolean(contents[0]?.doc?.body?.innerText?.trim());
      })()`, 'foliate-js rendered chapter text', 10_000);

      const epubText = await cdp.eval(`(() => {
        const v = document.querySelector('foliate-view');
        const contents = v.renderer.getContents();
        return {
          index: contents[0]?.index,
          text: (contents[0]?.doc?.body?.innerText || '').slice(0, 200),
          flow: v.renderer.getAttribute('flow'),
        };
      })()`);
      assert(
        epubText.index === 1 || epubText.text.includes('三体问题与恒纪元'),
        `Expected "在原书中打开" from Chapter 2 citation to open section index 1 (第 2 章), but foliate-js opened index=${epubText.index}, text=${JSON.stringify(epubText.text.slice(0, 80))}`,
      );
      return `Opened target chapter index=${epubText.index} directly in foliate-js (flow=${epubText.flow})`;
    });

    await check('7. foliate-js scroll & paginated layouts + 3-color highlights (amber/sage/sky) CRUD', async () => {
      // Ensure we're on epub-reader even if check 6 failed
      const onEpub = await cdp.eval(`Boolean(document.querySelector('[data-screen="epub-reader"] foliate-view'))`);
      if (!onEpub) {
        await cdp.eval(`document.querySelector('button[aria-label="切换到 EPUB 原文"]')?.click()`);
        await waitFor(cdp, `document.querySelector('[data-screen="epub-reader"] foliate-view')`, 'foliate-view mounted');
        await waitFor(cdp, `(document.querySelector('foliate-view')?.renderer?.getContents?.() || []).length > 0`, 'foliate contents ready', 10_000);
      }

      // Check initial scroll flow & screenshot
      const initialFlow = await cdp.eval(`document.querySelector('foliate-view').renderer.getAttribute('flow')`);
      assert.equal(initialFlow, 'scrolled', `Expected initial scroll layout to set flow="scrolled", got ${initialFlow}`);
      await sleep(250);
      screenshots.push(await capturePng(cdp, outDir, '08-epub-foliate-scroll.png'));

      // Select text inside foliate-js iframe -> add amber highlight -> recolor to sage -> sky -> delete
      const selected = await cdp.eval(`(() => {
        const v = document.querySelector('foliate-view');
        const doc = v.renderer.getContents()[0].doc;
        const p = doc.querySelector('p');
        if (!p || !p.firstChild) return false;
        const range = doc.createRange();
        range.setStart(p.firstChild, 0);
        range.setEnd(p.firstChild, Math.min(12, p.firstChild.textContent.length));
        const sel = doc.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        doc.dispatchEvent(new Event('selectionchange'));
        doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        return sel.toString().trim();
      })()`);
      assert(selected && selected.length > 0, 'Failed to select text inside foliate-js iframe');
      await waitFor(cdp, `document.querySelector('[role="toolbar"][aria-label="划词操作菜单"]')`, 'selection highlight toolbar');

      // Add amber highlight
      await cdp.eval(`document.querySelector('button[aria-label="添加琥珀黄高亮"]').click()`);
      await waitFor(cdp, `document.body.innerText.includes('已添加琥珀黄高亮')`, 'amber highlight created');

      // Open highlight popover by dispatching foliate-view show-annotation with the newly stored highlight CFI from IndexedDB
      const storedHl = await cdp.eval(`new Promise((resolve, reject) => {
        const req = indexedDB.open('folio-mobile-v1', 1);
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('kv', 'readonly');
          const g = tx.objectStore('kv').get('ownState');
          g.onsuccess = () => {
            const hls = Object.values(g.result?.highlights || {}).filter(h => !h.deleted);
            resolve(hls[0] || null);
          };
          g.onerror = () => reject(g.error);
        };
      })`);
      assert(storedHl && storedHl.color === 'amber', `Expected persisted amber highlight in IndexedDB, got ${JSON.stringify(storedHl)}`);

      // Trigger show-annotation -> recolor sage -> trigger again -> recolor sky -> trigger again -> delete
      for (const [label, expectedColor] of [['改为鼠尾草绿', 'sage'], ['改为晴空蓝', 'sky']]) {
        await cdp.eval(`document.querySelector('foliate-view').dispatchEvent(new CustomEvent('show-annotation', { detail: { value: ${JSON.stringify(storedHl.cfiRange)}, index: 0 } }))`);
        await waitFor(cdp, `document.querySelector('[role="toolbar"][aria-label="编辑高亮颜色或删除"]')`, 'highlight edit toolbar');
        await cdp.eval(`document.querySelector('button[aria-label=${JSON.stringify(label)}]').click()`);
        await waitFor(cdp, `!document.querySelector('[role="toolbar"][aria-label="编辑高亮颜色或删除"]')`, `recolored to ${expectedColor}`);
      }

      const colorAfterSky = await cdp.eval(`new Promise((resolve) => {
        const req = indexedDB.open('folio-mobile-v1', 1);
        req.onsuccess = () => {
          const tx = req.result.transaction('kv', 'readonly');
          const g = tx.objectStore('kv').get('ownState');
          g.onsuccess = () => resolve(g.result?.highlights?.[${JSON.stringify(storedHl.id)}]?.color || null);
        };
      })`);
      assert.equal(colorAfterSky, 'sky', `Expected highlight recolored to sky, got ${colorAfterSky}`);

      // Delete highlight -> verify tombstone deleted:true
      await cdp.eval(`document.querySelector('foliate-view').dispatchEvent(new CustomEvent('show-annotation', { detail: { value: ${JSON.stringify(storedHl.cfiRange)}, index: 0 } }))`);
      await waitFor(cdp, `document.querySelector('[role="toolbar"][aria-label="编辑高亮颜色或删除"]')`, 'highlight edit toolbar for delete');
      await cdp.eval(`([...document.querySelectorAll('[role="toolbar"][aria-label="编辑高亮颜色或删除"] button')].find(b => b.textContent.includes('删除'))).click()`);
      await waitFor(cdp, `document.body.innerText.includes('已删除高亮')`, 'highlight deleted toast');

      const deletedFlag = await cdp.eval(`new Promise((resolve) => {
        const req = indexedDB.open('folio-mobile-v1', 1);
        req.onsuccess = () => {
          const tx = req.result.transaction('kv', 'readonly');
          const g = tx.objectStore('kv').get('ownState');
          g.onsuccess = () => resolve(Boolean(g.result?.highlights?.[${JSON.stringify(storedHl.id)}]?.deleted));
        };
      })`);
      assert.equal(deletedFlag, true, 'Expected deleted:true tombstone in own-state');

      // Switch to paginated layout in Typography Sheet (tap EPUB center first to reveal HUD if hidden)
      const epubHudHidden = await cdp.eval(`Boolean(document.querySelector('.m-epub-hud-bottom.hidden-hud'))`);
      assert(epubHudHidden, 'EPUB reader should also start with HUD hidden for consistent immersion');
      await cdp.eval(`(() => {
        const v = document.querySelector('foliate-view');
        const doc = v.renderer.getContents()[0].doc;
        doc.body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 195, clientY: 400 }));
      })()`);
      await waitFor(cdp, `!document.querySelector('.m-epub-hud-bottom.hidden-hud')`, 'EPUB HUD revealed via center tap');
      await cdp.eval(`([...document.querySelectorAll('.m-epub-tool-btn')].find(b => b.textContent.includes('排版'))).click()`);
      await waitFor(cdp, `document.querySelector('.m-sheet[aria-label="排版与阅读设置"]')`, 'typography sheet');
      await cdp.eval(`([...document.querySelectorAll('.m-sheet[aria-label="排版与阅读设置"] button[role="radio"]')].find(b => b.textContent.trim() === '左右翻页')).click()`);
      await waitFor(cdp, `document.querySelector('foliate-view').renderer.getAttribute('flow') === 'paginated'`, 'foliate flow -> paginated');
      // Close typography sheet via window.__folioHandleBack
      await cdp.eval(`window.__folioHandleBack()`);
      await waitFor(cdp, `!document.querySelector('.m-sheet[aria-label="排版与阅读设置"]')`, 'typography closed via back');
      await sleep(300);
      screenshots.push(await capturePng(cdp, outDir, '09-epub-foliate-paginated.png'));

      // Switch back to Summary Card screen for AI Chat check
      await cdp.eval(`([...document.querySelectorAll('.m-epub-tool-btn')].find(b => b.textContent.includes('总结卡片'))).click()`);
      await waitFor(cdp, `document.querySelector('[data-screen="summary-card"] article.m-card-surface')`, 'returned to summary card');
      await ensureSummaryHudVisible(cdp);
      await cdp.eval(`document.querySelector('button[aria-label="章节目录"]').click()`);
      await waitFor(cdp, `document.querySelector('.m-sheet[aria-label="章节目录"]')`, 'TOC sheet to go back to ch1');
      await cdp.eval(`([...document.querySelectorAll('.m-sheet[aria-label="章节目录"] .m-action-row')].find(r => r.textContent.includes('第 1 章'))).click()`);
      await waitFor(cdp, `document.querySelector('article.m-card-surface[data-card-id="item_1"]')`, 'back on item_1');

      return 'foliate-js scroll <-> paginated + amber->sage->sky->delete tombstone OK';
    });

    await check('8. AI Chat 3 scopes (no book creation), loop guard, streaming+stop, #book-source-* citation, no-Key read-only', async () => {
      try {
        await cdp.eval(`window.__folioQaControl.resetCallCounts()`);
        // Tap the middle zone first so the bottom HUD (with 问 AI) is on screen.
        await ensureSummaryHudVisible(cdp);
        // Verify badge count on 问 AI button (1 card session for item_1)
        const badgeText = await cdp.eval(`document.querySelector('.m-card-action-badge')?.textContent?.trim() || ''`);
        assert.equal(badgeText, '1', `Expected 1 card chat badge, got ${badgeText}`);

        // Open AI Chat Sheet
        await cdp.eval(`([...document.querySelectorAll('.m-card-action-btn')].find(b => b.textContent.includes('问 AI'))).click()`);
        await waitFor(cdp, `document.querySelector('section[aria-label="AI 对话抽屉"]')`, 'AI chat sheet');
        await sleep(350);

        // CRITICAL LOOP GUARD: ensure aiGetConfig is NOT called in an infinite re-render loop!
        const aiConfigCallsAfterOpen = await cdp.eval(`window.__folioQaControl.getCallCount('aiGetConfig')`);
        assert(
          aiConfigCallsAfterOpen <= 3,
          `INFINITE RE-RENDER LOOP DETECTED in AiChatSheet! aiGetConfig called ${aiConfigCallsAfterOpen} times within 350ms (likely unmemoized availableCardContext/availableChapterContext passed from SummaryCardScreen into AiChatSheet useEffect)`,
        );

        // Check desktop read-only history (both card and book scope visible in custom Savor session switcher)
        await cdp.eval(`document.querySelector('button[aria-label="切换历史对话"]').click()`);
        await waitFor(cdp, `document.querySelector('.m-ai-session-drawer')`, 'custom AI session drawer');
        const sessionOptions = await cdp.eval(`[...document.querySelectorAll('.m-ai-session-drawer .m-ai-session-item')].map(o => o.textContent.trim())`);
        assert(sessionOptions.some((t) => t.includes('电脑历史（只读）') && t.includes('全书主题脉络')), `Desktop book-scope history missing: ${JSON.stringify(sessionOptions)}`);
        // Close session drawer before opening New menu
        await cdp.eval(`document.querySelector('button[aria-label="切换历史对话"]').click()`);

        // Click 新建 -> verify ONLY 3 scopes allowed (no 全书 creation)
        await cdp.eval(`([...document.querySelectorAll('section[aria-label="AI 对话抽屉"] button')].find(b => b.textContent.trim() === '新建')).click()`);
        await waitFor(cdp, `document.querySelector('.m-scope-pills')`, 'new chat scope pills');
        const scopePills = await cdp.eval(`[...document.querySelectorAll('.m-scope-pills button')].map(b => b.textContent.trim())`);
        assert(scopePills.includes('单卡深读') && scopePills.includes('当前章伴读'), `Unexpected scope pills: ${JSON.stringify(scopePills)}`);
        assert(!scopePills.some((t) => t.includes('全书')), `Forbidden full-book new scope found: ${JSON.stringify(scopePills)}`);

        // Pick 单卡深读 -> test streaming + Stop generation
        await cdp.eval(`([...document.querySelectorAll('.m-scope-pills button')].find(b => b.textContent.trim() === '单卡深读')).click()`);
        await waitFor(cdp, `document.querySelector('textarea[aria-label="输入 AI 提问内容"]')`, 'AI composer input');

        await cdp.eval(`window.__folioQaControl.setAiStreamDelay(40, true)`);
        await cdp.eval(`(() => {
          const el = document.querySelector('textarea[aria-label="输入 AI 提问内容"]');
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          setter.call(el, '请测试停止生成');
          el.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await sleep(60);
        await cdp.eval(`document.querySelector('button[aria-label="发送问题"]').click()`);
        await waitFor(cdp, `document.querySelector('button[aria-label="停止生成"]')`, 'streaming stop button');
        await sleep(120);
        await cdp.eval(`document.querySelector('button[aria-label="停止生成"]').click()`);
        await waitFor(cdp, `!document.querySelector('button[aria-label="停止生成"]')`, 'stream stopped');
        const cancelCount = await cdp.eval(`window.__folioQaControl.state.aiStreamCancels.length`);
        assert(cancelCount >= 1, 'Expected aiStreamCancel native call on stop');

        // Send normal streaming question -> verify #book-source-* citation button opens 65% Citation Bottom Sheet!
        await cdp.eval(`window.__folioQaControl.setAiStreamDelay(20, false)`);
        await cdp.eval(`(() => {
          const el = document.querySelector('textarea[aria-label="输入 AI 提问内容"]');
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          setter.call(el, '请结合原句解释边界');
          el.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await sleep(60);
        await cdp.eval(`document.querySelector('button[aria-label="发送问题"]').click()`);
        await waitFor(cdp, `document.querySelector('.m-ai-msg.assistant .m-cite-btn') && !document.querySelector('button[aria-label="停止生成"]')`, 'AI reply citation badge');
        await sleep(320);
        screenshots.push(await capturePng(cdp, outDir, '07-ai-chat-sheet.png'));

        // Click citation inside AI reply -> opens 65% citation sheet layered over AI sheet!
        await cdp.eval(`document.querySelector('.m-ai-msg.assistant .m-cite-btn').click()`);
        await waitFor(cdp, `document.querySelector('section[aria-label="原文引用抽屉"] mark.m-cite-highlight')`, 'nested citation drawer from AI reply');

        // Test window.__folioHandleBack layer-by-layer dismissal:
        // 1) Closes nested Citation Sheet (AI sheet stays open)
        const back1 = await cdp.eval(`window.__folioHandleBack()`);
        await waitFor(cdp, `!document.querySelector('section[aria-label="原文引用抽屉"]')`, 'back #1 closed nested citation');
        const aiStillOpen = await cdp.eval(`Boolean(document.querySelector('section[aria-label="AI 对话抽屉"]'))`);
        assert(back1 === true && aiStillOpen, 'Back #1 should close nested citation sheet only');

        // 2) Closes AI Chat Sheet (Summary screen stays open)
        const back2 = await cdp.eval(`window.__folioHandleBack()`);
        await waitFor(cdp, `!document.querySelector('section[aria-label="AI 对话抽屉"]')`, 'back #2 closed AI sheet');
        const summaryStillOpen = await cdp.eval(`Boolean(document.querySelector('[data-screen="summary-card"]'))`);
        assert(back2 === true && summaryStillOpen, 'Back #2 should close AI chat sheet only');

        // Test No-Key read-only downgrade: disable API key, reopen AI chat, confirm desktop history readable + read-only prompt
        await cdp.eval(`window.__folioQaControl.setAiHasApiKey(false)`);
        await ensureSummaryHudVisible(cdp);
        await cdp.eval(`([...document.querySelectorAll('.m-card-action-btn')].find(b => b.textContent.includes('问 AI'))).click()`);
        await waitFor(cdp, `document.querySelector('section[aria-label="AI 对话抽屉"]')`, 'AI sheet reopened without key');
        await waitFor(cdp, `document.body.innerText.includes('在设置中配置 AI 接口后可发起新提问')`, 'no-Key read-only prompt');
        // Select desktop book session to confirm it's still readable without key
        await cdp.eval(`document.querySelector('button[aria-label="切换历史对话"]').click()`);
        await waitFor(cdp, `document.querySelector('.m-ai-session-drawer')`, 'AI session drawer without key');
        await cdp.eval(`([...document.querySelectorAll('.m-ai-session-drawer .m-ai-session-item')].find(o => o.textContent.includes('全书主题脉络'))).click()`);
        await waitFor(cdp, `document.querySelector('.m-ai-messages').innerText.includes('规律可预测性的崩溃')`, 'desktop history readable without key');
        // Close AI sheet via back & restore key
        await cdp.eval(`window.__folioQaControl.setAiHasApiKey(true); window.__folioHandleBack()`);
        await waitFor(cdp, `!document.querySelector('section[aria-label="AI 对话抽屉"]')`, 'AI sheet closed');

        return `3 scopes, aiGetConfig=${aiConfigCallsAfterOpen}, stream+cancel, AI citation->65% drawer, no-Key read-only OK`;
      } finally {
        await cdp.eval(`(() => {
          window.__folioQaControl.setAiHasApiKey(true);
          while (document.querySelector('section[aria-label="原文引用抽屉"]') || document.querySelector('section[aria-label="AI 对话抽屉"]')) {
            if (!window.__folioHandleBack()) break;
          }
        })()`).catch(() => {});
        await sleep(100);
      }
    });

    await check('9. window.__folioHandleBack returns to bookshelf then yields false', async () => {
      const b1 = await cdp.eval(`window.__folioHandleBack()`);
      await waitFor(cdp, `document.querySelector('[data-screen="bookshelf"]')`, 'back from summary -> bookshelf');
      const b2 = await cdp.eval(`window.__folioHandleBack()`);
      assert.equal(b1, true, 'Back from Summary screen should return true');
      assert.equal(b2, false, 'Back on Bookshelf root with no overlays should return false');
      return 'Back stack returns true for sub-screen and false at root bookshelf';
    });

    await check('10. Zero uncaught runtime errors', async () => {
      assert.equal(pageErrors.length, 0, `Uncaught page errors: ${pageErrors.join(' | ')}`);
      return `0 uncaught exceptions (console.error count=${consoleErrors.length})`;
    });
  } finally {
    await cdp?.close();
    if (browserProc && !browserProc.killed) {
      browserProc.kill();
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 2000);
        browserProc.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    server.close();
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Best-effort temp profile cleanup on Windows
    }
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const report = {
    viewport: VIEWPORT,
    passed,
    failed,
    total: results.length,
    results,
    screenshots,
    pageErrors,
    consoleErrors,
  };
  const reportPath = path.join(outDir, 'mobile-ui-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`\nMOBILE_UI_SUMMARY passed=${passed}/${results.length} failed=${failed} report=${reportPath}`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

runVerification().catch((err) => {
  console.error('MOBILE_UI_FATAL:', err);
  process.exitCode = 1;
});
