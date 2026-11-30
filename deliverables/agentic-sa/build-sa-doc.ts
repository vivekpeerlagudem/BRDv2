/**
 * Builds deliverables/agentic-sa/Kensium-Agentic-SA-ClaudeCode.docx from the Markdown file next to it.
 *
 *   pnpm exec tsx deliverables/agentic-sa/build-sa-doc.ts <path-to-mermaid.min.js>
 *
 * Same approach as scripts/build-weekly-doc.ts: `docx` for the document, `playwright-core` with the installed Microsoft
 * Edge to render diagrams to PNG (no network). Mermaid blocks are rendered with a local mermaid.min.js passed as the
 * first argument (it is not a repo dependency). Supports the Markdown this document uses: headings, paragraphs,
 * bullet and numbered lists, pipe tables, fenced code (mermaid → picture, other → monospace), **bold**, *italic*, `code`.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Packer,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import { chromium } from 'playwright-core';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = join(here, 'Kensium-Agentic-SA-ClaudeCode.md');
const OUT = join(here, 'Kensium-Agentic-SA-ClaudeCode.docx');
const MERMAID = process.argv[2];
if (!MERMAID || !existsSync(MERMAID)) throw new Error('Pass the path to mermaid.min.js as the first argument');

const BRAND = '1F4E79';
const FONT = 'Arial';
const MONO = 'Consolas';
const PAGE_W = 11906; // A4, dxa
const MARGIN = 964; // 1.7 cm
const CONTENT_DXA = PAGE_W - 2 * MARGIN;
const CONTENT_PX = Math.floor((CONTENT_DXA / 1440) * 96);
const BODY = 19; // half-points: 9.5 pt
const TABLE = 16; // 8 pt

// ───────────────────────── inline formatting ─────────────────────────
function runs(text: string, size = BODY, base: { bold?: boolean } = {}): TextRun[] {
  const out: TextRun[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|(?<![\w*])\*[^*\s][^*]*?\*(?![\w*]))/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > last) out.push(new TextRun({ text: text.slice(last, m.index), size, font: FONT, bold: base.bold }));
    const t = m[0];
    if (t.startsWith('**')) out.push(...runs(t.slice(2, -2), size, { bold: true }));
    else if (t.startsWith('`')) out.push(new TextRun({ text: t.slice(1, -1), size: size - 1, font: MONO, color: '2B3A4A', bold: base.bold }));
    else out.push(new TextRun({ text: t.slice(1, -1), size, font: FONT, italics: true, bold: base.bold }));
    last = m.index! + t.length;
  }
  if (last < text.length) out.push(new TextRun({ text: text.slice(last), size, font: FONT, bold: base.bold }));
  return out;
}

// ───────────────────────── blocks ─────────────────────────
type Block = Paragraph | Table;
const blocks: Block[] = [];
const md = readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n').split('\n');
const mermaidSources: string[] = [];
const mermaidSlots: number[] = [];

const border = { style: BorderStyle.SINGLE, size: 4, color: 'BFC7D1' };
function table(rows: string[][]): Table {
  const cols = rows[0]!.length;
  // Width share by average text length, with a floor so short columns stay readable.
  const avg = Array.from({ length: cols }, (_, c) => rows.reduce((s, r) => s + Math.min((r[c] ?? '').length, 220), 0) / rows.length);
  const weights = avg.map((a) => Math.max(a, 9) ** 0.85);
  const total = weights.reduce((a, b) => a + b, 0);
  let widths = weights.map((w) => (w / total) * CONTENT_DXA);
  // Minimum width so the longest plain word of a column (header included) is not broken mid-word.
  const longest = Array.from({ length: cols }, (_, c) =>
    Math.max(
      ...rows.map((r) =>
        Math.max(
          0,
          ...(r[c] ?? '')
            .replace(/`[^`]*`/g, '')
            .split(/[\s/]+/)
            .map((w) => w.replace(/[*()",.;:]/g, '').length),
        ),
      ),
    ),
  );
  const mins = longest.map((n) => Math.min(n, 12) * 100 + 170);
  for (let pass = 0; pass < 3; pass++) {
    const short = widths.map((w, c) => w < mins[c]!);
    const need = widths.reduce((a, w, c) => a + (short[c] ? mins[c]! - w : 0), 0);
    if (need <= 0) break;
    const pool = widths.reduce((a, w, c) => a + (short[c] ? 0 : w), 0);
    widths = widths.map((w, c) => (short[c] ? mins[c]! : w - (need * w) / pool));
  }
  widths = widths.map((w) => Math.round(w));
  return new Table({
    width: { size: CONTENT_DXA, type: WidthType.DXA },
    columnWidths: widths,
    layout: TableLayoutType.FIXED,
    rows: rows.map(
      (r, i) =>
        new TableRow({
          tableHeader: i === 0,
          cantSplit: r.join('').length < 260,
          children: r.map(
            (cell, c) =>
              new TableCell({
                width: { size: widths[c]!, type: WidthType.DXA },
                borders: { top: border, bottom: border, left: border, right: border },
                shading: i === 0 ? { type: ShadingType.CLEAR, color: 'auto', fill: BRAND } : undefined,
                margins: { top: 30, bottom: 30, left: 70, right: 70 },
                children: [
                  new Paragraph({
                    spacing: { before: 0, after: 0, line: 228 },
                    children: i === 0 ? [new TextRun({ text: cell.replace(/\*\*|`/g, ''), bold: true, size: TABLE, font: FONT, color: 'FFFFFF' })] : runs(cell, TABLE),
                  }),
                ],
              }),
          ),
        }),
    ),
  });
}
const splitRow = (line: string) =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'));

let i = 0;
let numberInstance = 1;
let inNumbered = false;
let title = '';
while (i < md.length) {
  const line = md[i]!;
  if (!line.trim() || line.trim() === '---') {
    i++;
    continue;
  }
  if (line.trim() === '<!-- pagebreak -->') {
    blocks.push(new Paragraph({ pageBreakBefore: true, spacing: { before: 0, after: 0 }, children: [] }));
    i++;
    continue;
  }
  if (!/^\s*(- |\d+\. )/.test(line)) inNumbered = false;
  if (line.startsWith('# ')) {
    title = line.slice(2).trim();
    blocks.push(
      new Paragraph({
        spacing: { after: 120 },
        children: [new TextRun({ text: title, bold: true, size: 36, font: FONT, color: BRAND })],
      }),
    );
    i++;
    continue;
  }
  if (line.startsWith('## ') || line.startsWith('### ')) {
    const h2 = line.startsWith('## ');
    const text = line.replace(/^#+\s/, '').replace(/`/g, '');
    blocks.push(
      new Paragraph({
        heading: h2 ? HeadingLevel.HEADING_1 : HeadingLevel.HEADING_2,
        keepNext: true,
        spacing: { before: h2 ? 200 : 120, after: 60 },
        children: [new TextRun({ text, bold: true, size: h2 ? 26 : 21, font: FONT, color: BRAND })],
      }),
    );
    i++;
    continue;
  }
  if (line.startsWith('```')) {
    const lang = line.slice(3).trim();
    const body: string[] = [];
    i++;
    while (i < md.length && !md[i]!.startsWith('```')) body.push(md[i++]!);
    i++;
    if (lang === 'mermaid') {
      mermaidSources.push(body.join('\n'));
      mermaidSlots.push(blocks.length);
      blocks.push(new Paragraph({ children: [] })); // placeholder, replaced after rendering
    } else {
      blocks.push(
        new Paragraph({
          shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F3F5F8' },
          spacing: { before: 40, after: 80 },
          children: body.flatMap((b, k) => [new TextRun({ text: b, font: MONO, size: 15, break: k ? 1 : 0 })]),
        }),
      );
    }
    continue;
  }
  if (line.trim().startsWith('|')) {
    const rows: string[][] = [];
    while (i < md.length && md[i]!.trim().startsWith('|')) {
      const r = splitRow(md[i]!);
      if (!r.every((c) => /^:?-{3,}:?$/.test(c))) rows.push(r);
      i++;
    }
    blocks.push(table(rows));
    blocks.push(new Paragraph({ spacing: { before: 0, after: 60 }, children: [] }));
    continue;
  }
  const bullet = /^(\s*)- (.*)$/.exec(line);
  const numbered = /^(\s*)(\d+)\. (.*)$/.exec(line);
  if (bullet || numbered) {
    const indent = (bullet ?? numbered)![1]!.length;
    const level = indent >= 2 ? 1 : 0;
    const text = bullet ? bullet[2]! : numbered![3]!;
    // A new numbered list restarts at 1; nested bullets do not end the list, anything else does.
    if (bullet && level === 0) inNumbered = false;
    if (numbered && !inNumbered) {
      numberInstance++;
      inNumbered = true;
    }
    blocks.push(
      new Paragraph({
        numbering: { reference: bullet ? 'bullets' : 'numbers', level, instance: bullet ? undefined : numberInstance },
        spacing: { before: 0, after: 30, line: 252 },
        children: runs(text),
      }),
    );
    i++;
    continue;
  }
  // paragraph: join wrapped lines
  const para: string[] = [line.trim()];
  i++;
  while (i < md.length && md[i]!.trim() && !/^(#|\||```|\s*- |\s*\d+\. |---)/.test(md[i]!)) para.push(md[i++]!.trim());
  blocks.push(new Paragraph({ spacing: { before: 40, after: 80, line: 260 }, children: runs(para.join(' ')) }));
}


// ───────────────────────── diagrams ─────────────────────────
const MAX_H: number[] = [720, 640, 470];
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage({ deviceScaleFactor: 2, viewport: { width: 1200, height: 900 } });
  await page.setContent('<html><body style="margin:0;background:#fff"><div id="d"></div></body></html>');
  await page.addScriptTag({ path: MERMAID });
  await page.evaluate(() => {
    // biome-ignore lint/suspicious/noExplicitAny: mermaid global from the script tag
    (window as any).mermaid.initialize({
      startOnLoad: false,
      theme: 'base',
      securityLevel: 'strict',
      fontFamily: 'Arial',
      themeVariables: { primaryColor: '#E8F0F8', primaryBorderColor: '#1F4E79', lineColor: '#3C4650', fontSize: '20px', clusterBkg: '#FAFBFC' },
      flowchart: { htmlLabels: true, curve: 'basis', nodeSpacing: 30, rankSpacing: 40, padding: 8 },
      sequence: { mirrorActors: false, useMaxWidth: false, actorMargin: 40, width: 130, messageFontSize: 15, actorFontSize: 15 },
    });
  });
  for (let k = 0; k < mermaidSources.length; k++) {
    const svg = await page.evaluate(async ([src, id]) => {
      // biome-ignore lint/suspicious/noExplicitAny: mermaid global
      const { svg } = await (window as any).mermaid.render(id, src);
      return svg as string;
    }, [mermaidSources[k]!, `m${k}`] as const);
    await page.evaluate((s) => {
      document.getElementById('d')!.innerHTML = s;
      const el = document.querySelector('#d svg') as SVGSVGElement;
      el.style.maxWidth = 'none';
    }, svg);
    const png = await page.locator('#d svg').screenshot({ type: 'png' });
    const w = png.readUInt32BE(16) / 2;
    const h = png.readUInt32BE(20) / 2;
    const scale = Math.min(CONTENT_PX / w, (MAX_H[k] ?? 560) / h, 1.2);
    blocks[mermaidSlots[k]!] = new Paragraph({
      alignment: AlignmentType.CENTER,
      keepNext: false,
      spacing: { before: 60, after: 100 },
      children: [new ImageRun({ type: 'png', data: png, transformation: { width: Math.round(w * scale), height: Math.round(h * scale) } })],
    });
    writeFileSync(join(here, `diagram-${k + 1}.png`), png);
  }
} finally {
  await browser.close();
}

// ───────────────────────── document ─────────────────────────
const doc = new Document({
  creator: 'Kensium',
  title,
  description: 'Solution architecture for the Kensium Copilot agentic AI layer',
  styles: { default: { document: { run: { font: FONT, size: BODY } } } },
  numbering: {
    config: [
      {
        reference: 'bullets',
        levels: [
          { level: 0, format: LevelFormat.BULLET, text: '•', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 360, hanging: 220 } } } },
          { level: 1, format: LevelFormat.BULLET, text: '–', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 720, hanging: 220 } } } },
        ],
      },
      {
        reference: 'numbers',
        levels: [
          { level: 0, format: LevelFormat.DECIMAL, text: '%1.', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 360, hanging: 260 } } } },
          { level: 1, format: LevelFormat.BULLET, text: '–', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 720, hanging: 220 } } } },
        ],
      },
    ],
  },
  sections: [
    {
      properties: { page: { size: { width: PAGE_W, height: 16838 }, margin: { top: 900, bottom: 900, left: MARGIN, right: MARGIN } } },
      footers: {
        default: new Footer({
          children: [
            new Paragraph({
              alignment: AlignmentType.RIGHT,
              children: [
                new TextRun({ text: 'Kensium Copilot — Solution Architecture · page ', size: 15, font: FONT, color: '6B7580' }),
                new TextRun({ children: [PageNumber.CURRENT], size: 15, font: FONT, color: '6B7580' }),
                new TextRun({ text: ' of ', size: 15, font: FONT, color: '6B7580' }),
                new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 15, font: FONT, color: '6B7580' }),
              ],
            }),
          ],
        }),
      },
      children: blocks,
    },
  ],
});
writeFileSync(OUT, await Packer.toBuffer(doc));
console.log(`wrote ${OUT} (${mermaidSources.length} diagrams)`);
