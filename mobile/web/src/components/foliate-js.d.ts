declare module "foliate-js/overlayer.js" {
  export interface OverlayerRect {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  }

  export type OverlayerDrawFn = (
    rects: OverlayerRect[],
    options?: Record<string, unknown>,
  ) => SVGElement;

  export class Overlayer {
    constructor(doc: Document);
    static highlight: OverlayerDrawFn;
    static underline: OverlayerDrawFn;
    static strikethrough: OverlayerDrawFn;
    static squiggly: OverlayerDrawFn;
    static outline: OverlayerDrawFn;
    add(
      key: string,
      range: Range | ((root: Node) => Range),
      draw: OverlayerDrawFn,
      options?: Record<string, unknown>,
    ): void;
    remove(key: string): void;
    redraw(): void;
  }
}

declare module "foliate-js/view.js" {
  import type { OverlayerDrawFn } from "foliate-js/overlayer.js";

  export interface FoliateSection {
    id: string;
    href?: string;
    cfi?: string;
    linear?: string;
  }

  export interface FoliateTocItem {
    label: string;
    href: string;
    subitems?: FoliateTocItem[];
  }

  export interface FoliateBook {
    dir?: string;
    metadata?: { title?: unknown; author?: unknown; language?: string };
    sections: FoliateSection[];
    toc?: FoliateTocItem[];
    resolveHref?: (
      href: string,
    ) => { index: number; anchor?: (doc: Document) => Element | Range } | null;
  }

  export interface FoliateRelocateDetail {
    fraction?: number;
    index?: number;
    section?: { current: number; total: number };
    location?: { current: number; next: number; total: number };
    cfi?: string;
    range?: Range;
    tocItem?: { label?: string; href?: string; id?: number | string };
  }

  export interface FoliateLoadDetail {
    doc: Document;
    index: number;
  }

  export interface FoliateAnnotation {
    value: string;
    color?: string;
    id?: string;
    note?: string;
  }

  export interface FoliateDrawAnnotationDetail {
    draw: (fn: OverlayerDrawFn, opts?: Record<string, unknown>) => void;
    annotation: FoliateAnnotation;
    doc: Document;
    range: Range;
  }

  export interface FoliateShowAnnotationDetail {
    value: string;
    index: number;
    range: Range;
  }

  export interface FoliateRendererElement extends HTMLElement {
    setStyles?: (css: string | [string, string]) => void;
    getContents: () => Array<{ index: number; doc: Document; overlayer?: unknown }>;
    goTo: (target: unknown) => Promise<void>;
    prev: (distance?: number) => Promise<void>;
    next: (distance?: number) => Promise<void>;
    prevSection?: () => Promise<void>;
    nextSection?: () => Promise<void>;
    destroy?: () => void;
  }

  export interface FoliateViewElement extends HTMLElement {
    book?: FoliateBook;
    renderer?: FoliateRendererElement;
    lastLocation?: FoliateRelocateDetail | null;
    open: (book: File | Blob | string) => Promise<void>;
    close: () => void;
    init: (opts: { lastLocation?: string | null; showTextStart?: boolean }) => Promise<void>;
    goTo: (target: string | number | { fraction: number }) => Promise<unknown>;
    goToFraction: (fraction: number) => Promise<void>;
    prev: (distance?: number) => Promise<void>;
    next: (distance?: number) => Promise<void>;
    getCFI: (index: number, range?: Range) => string;
    addAnnotation: (annotation: FoliateAnnotation, remove?: boolean) => Promise<unknown>;
    deleteAnnotation: (annotation: FoliateAnnotation) => Promise<unknown>;
    deselect: () => void;
  }

  export class View extends HTMLElement {}
}
