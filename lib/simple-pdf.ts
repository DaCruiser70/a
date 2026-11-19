// A small text-only PDF writer (no dependency). Letter pages, the standard Helvetica fonts (built
// into every PDF reader, so nothing is embedded), word wrapping and page breaks. Text is written as
// PDF string literals, escaped, so nothing in it can change the document's structure. Characters
// outside Windows-1252 (WinAnsi) print as "?". Server or scripts; no imports.

export type PdfBlock = {
  text:     string
  size?:    number      // points (default 10.5)
  bold?:    boolean
  color?:   'text' | 'navy' | 'muted'
  before?:  number      // extra space above, points
  indent?:  number      // points from the left margin
}

const PAGE_W = 612
const PAGE_H = 792
const MARGIN = 54
const FOOTER_Y = 30

const COLORS: Record<NonNullable<PdfBlock['color']>, string> = {
  text:  '0.10 0.18 0.15 rg',
  navy:  '0.106 0.227 0.42 rg',
  muted: '0.37 0.37 0.35 rg',
}

// Helvetica advance widths (1/1000 em) for ASCII 32–126, from the standard font metrics
const HELV = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
]

// Unicode → Windows-1252 for the characters outside Latin-1 that people commonly type
const WIN_ANSI: Record<string, number> = {
  '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87, 'ˆ': 0x88, '‰': 0x89,
  'Š': 0x8a, '‹': 0x8b, 'Œ': 0x8c, 'Ž': 0x8e, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95,
  '–': 0x96, '—': 0x97, '˜': 0x98, '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f,
}

// The text as WinAnsi byte values; anything else becomes "?"
export function toWinAnsi(text: string): number[] {
  const out: number[] = []
  for (const ch of text.normalize('NFC')) {
    const cp = ch.codePointAt(0)!
    if (cp === 9) out.push(32)
    else if (cp >= 32 && cp <= 126) out.push(cp)
    else if (cp >= 0xa0 && cp <= 0xff) out.push(cp)
    else if (WIN_ANSI[ch] !== undefined) out.push(WIN_ANSI[ch])
    else if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) continue      // control characters are dropped
    else out.push(63)                                             // '?'
  }
  return out
}

function charWidth(code: number, bold: boolean): number {
  const w = code >= 32 && code <= 126 ? HELV[code - 32] : 556
  return bold ? w * 1.08 : w   // Helvetica-Bold is slightly wider; this errs on the safe side
}

function textWidth(codes: number[], size: number, bold: boolean): number {
  return codes.reduce((sum, c) => sum + charWidth(c, bold), 0) * size / 1000
}

// A PDF string literal: ( ) \ escaped, everything outside printable ASCII as octal
function pdfString(codes: number[]): string {
  let s = '('
  for (const c of codes) {
    if (c === 40 || c === 41 || c === 92) s += '\\' + String.fromCharCode(c)
    else if (c >= 32 && c <= 126) s += String.fromCharCode(c)
    else s += '\\' + c.toString(8).padStart(3, '0')
  }
  return s + ')'
}

// Splits one paragraph into lines that fit maxWidth (long words are broken)
function wrap(codes: number[], size: number, bold: boolean, maxWidth: number): number[][] {
  const words: number[][] = []
  let cur: number[] = []
  for (const c of codes) {
    if (c === 32) { if (cur.length) words.push(cur); cur = [] } else cur.push(c)
  }
  if (cur.length) words.push(cur)
  const lines: number[][] = []
  let line: number[] = []
  for (let word of words) {
    while (textWidth(word, size, bold) > maxWidth) {
      let n = word.length
      while (n > 1 && textWidth(word.slice(0, n), size, bold) > maxWidth) n--
      if (line.length) { lines.push(line); line = [] }
      lines.push(word.slice(0, n))
      word = word.slice(n)
    }
    const candidate = line.length ? [...line, 32, ...word] : word
    if (textWidth(candidate, size, bold) <= maxWidth) line = candidate
    else { lines.push(line); line = word }
  }
  if (line.length || lines.length === 0) lines.push(line)
  return lines
}

// Builds the PDF. footer: printed on every page with "Page n of m".
export function buildPdf(blocks: PdfBlock[], footer: string): Buffer {
  const pages: string[][] = [[]]
  let y = PAGE_H - MARGIN

  for (const b of blocks) {
    const size = b.size ?? 10.5
    const bold = !!b.bold
    const leading = size * 1.35
    const indent = b.indent ?? 0
    const color = COLORS[b.color ?? 'text']
    const maxWidth = PAGE_W - 2 * MARGIN - indent
    y -= b.before ?? 0
    for (const paragraph of b.text.replace(/\r\n?/g, '\n').split('\n')) {
      for (const line of wrap(toWinAnsi(paragraph), size, bold, maxWidth)) {
        if (y - size < MARGIN + 10) { pages.push([]); y = PAGE_H - MARGIN }
        y -= size
        if (line.length) {
          pages[pages.length - 1].push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${color} ${MARGIN + indent} ${y.toFixed(2)} Td ${pdfString(line)} Tj ET`)
        }
        y -= leading - size
      }
    }
  }

  // Objects: 1 catalog, 2 pages, 3 Helvetica, 4 Helvetica-Bold, 5 info, then a page + content per page
  const objects: string[] = []
  const pageIds = pages.map((_, i) => 6 + i * 2)
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>'
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'
  objects[5] = '<< /Producer (AEM Employee Onboarding) >>'
  pages.forEach((ops, i) => {
    const foot = toWinAnsi(`${footer} · Page ${i + 1} of ${pages.length}`)
    const content = [...ops, `BT /F1 8 Tf ${COLORS.muted} ${MARGIN} ${FOOTER_Y} Td ${pdfString(foot)} Tj ET`].join('\n')
    objects[pageIds[i]] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageIds[i] + 1} 0 R >>`
    objects[pageIds[i] + 1] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`
  })

  // Everything above is ASCII, so string lengths are byte offsets
  let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'
  const offsets: number[] = []
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(out, 'latin1')
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`
  }
  const xref = Buffer.byteLength(out, 'latin1')
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`
  for (let id = 1; id < objects.length; id++) out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}
