/**
 * CommonMark fenced-code-block scanner, written as a line state machine.
 *
 * Supported: ``` and ~~~ fences (>= 3 chars, any longer length), info strings,
 * 0-3 columns of indentation, closing fence >= opening length with the same
 * character, unterminated fences (run to end of text), CRLF / LF / lone CR,
 * and fences nested in list items (the fence may sit on the marker line, or be
 * indented to the item's content column).
 *
 * Not supported (documented limitation): fences inside block quotes (`> ```)
 * are treated as plain text. Setext/ATX/HTML-block interaction is ignored; the
 * scanner only cares about fenced code.
 *
 * Offsets are UTF-16 code-unit offsets into the input string. `byte*` fields
 * give the same positions as UTF-8 byte offsets.
 */

export interface FenceSpan {
  /** Offset of the first fence character of the opening fence. */
  start: number;
  /** Exclusive end: end of the closing fence line (EOL excluded), or end of body when unterminated. */
  end: number;
  /** Offset of the start of the opening line (includes indentation / list marker). */
  lineStart: number;
  fenceChar: "`" | "~";
  fenceLen: number;
  /** Whitespace columns between the container base and the fence. */
  indent: number;
  /** Trimmed info string (text after the opening fence). */
  info: string;
  /** First word of the info string, lower-cased ("" when none). */
  lang: string;
  /** Raw body: from the char after the opening line's EOL to just before the EOL preceding the closing fence. */
  bodyStart: number;
  bodyEnd: number;
  closed: boolean;
  closeLen: number;
  /** EOL that terminated the opening line ("" when the text ended there). */
  eol: "\n" | "\r\n" | "\r" | "";
  byteStart: number;
  byteEnd: number;
  bodyByteStart: number;
  bodyByteEnd: number;
}

interface Line {
  start: number;
  /** End of content (before EOL). */
  cend: number;
  /** Start of next line (after EOL). */
  next: number;
  eol: "\n" | "\r\n" | "\r" | "";
}

function* lines(text: string): Generator<Line> {
  const n = text.length;
  let i = 0;
  while (i < n) {
    let j = i;
    while (j < n && text.charCodeAt(j) !== 10 && text.charCodeAt(j) !== 13) j++;
    if (j >= n) {
      yield { start: i, cend: n, next: n, eol: "" };
      return;
    }
    if (text.charCodeAt(j) === 13 && text.charCodeAt(j + 1) === 10) {
      yield { start: i, cend: j, next: j + 2, eol: "\r\n" };
      i = j + 2;
    } else {
      yield { start: i, cend: j, next: j + 1, eol: text.charCodeAt(j) === 13 ? "\r" : "\n" };
      i = j + 1;
    }
  }
}

/** Leading whitespace: returns [columns, charCount]. Tabs advance to the next multiple of 4. */
function leading(text: string, from: number, to: number): [number, number] {
  let col = 0;
  let k = from;
  while (k < to) {
    const c = text.charCodeAt(k);
    if (c === 32) col += 1;
    else if (c === 9) col += 4 - (col % 4);
    else break;
    k++;
  }
  return [col, k - from];
}

const THEMATIC = /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const LIST_MARKER = /^([-*+]|\d{1,9}[.)])([ \t]+|$)/;
const OPEN_FENCE = /^(`{3,}|~{3,})(.*)$/;

interface OpenFence {
  start: number;
  lineStart: number;
  fenceChar: "`" | "~";
  fenceLen: number;
  indent: number;
  info: string;
  bodyStart: number;
  eol: Line["eol"];
  /** Opening line's own end (content), used for the zero-body unterminated case. */
  lineCend: number;
  /** Container content column in force when the fence opened. */
  base: number;
  /** Last body line content end seen so far (undefined if no body lines). */
  lastBodyCend?: number;
}

export function parseFences(text: string): FenceSpan[] {
  const spans: Omit<FenceSpan, "byteStart" | "byteEnd" | "bodyByteStart" | "bodyByteEnd">[] = [];
  const containers: number[] = [];
  let open: OpenFence | null = null;

  const finish = (f: OpenFence, closing: { cend: number; len: number } | null, textEnd: number) => {
    const closed = closing !== null;
    // Unterminated: body ends at last body line (or is empty); span ends there.
    let bodyEnd: number;
    let end: number;
    if (closed) {
      // Body excludes the EOL that precedes the closing fence line.
      bodyEnd = f.lastBodyCend ?? f.bodyStart;
      end = closing.cend;
    } else {
      end = f.lastBodyCend ?? f.lineCend;
      bodyEnd = f.lastBodyCend ?? f.lineCend;
    }
    const info = f.info.trim();
    const first = info.split(/\s+/)[0] ?? "";
    spans.push({
      start: f.start,
      end,
      lineStart: f.lineStart,
      fenceChar: f.fenceChar,
      fenceLen: f.fenceLen,
      indent: f.indent,
      info,
      lang: first.toLowerCase(),
      bodyStart: Math.min(f.bodyStart, bodyEnd),
      bodyEnd,
      closed,
      closeLen: closing?.len ?? 0,
      eol: f.eol,
    });
  };

  const tryOpen = (
    ln: Line,
    from: number,
    col: number,
    containerBase: number,
  ): OpenFence | null => {
    // `from` = offset where fence candidate text begins, `col` = its column.
    const rest = text.slice(from, ln.cend);
    const m = OPEN_FENCE.exec(rest);
    if (!m) return null;
    const fence = m[1] as string;
    const info = m[2] ?? "";
    if (fence[0] === "`" && info.includes("`")) return null;
    return {
      start: from,
      lineStart: ln.start,
      fenceChar: fence[0] as "`" | "~",
      fenceLen: fence.length,
      indent: col - containerBase,
      info,
      bodyStart: ln.next,
      eol: ln.eol,
      lineCend: ln.cend,
      base: containerBase,
    };
  };

  let prevCend = 0;
  const all: Line[] = [...lines(text)];
  for (let li = 0; li < all.length; li++) {
    const ln = all[li] as Line;
    const blank = text.slice(ln.start, ln.cend).trim() === "";
    const [L, lch] = leading(text, ln.start, ln.cend);

    if (open) {
      if (blank) {
        open.lastBodyCend = ln.cend;
        prevCend = ln.cend;
        continue;
      }
      if (L < open.base) {
        // Container ended: fence is unterminated. Re-process this line normally.
        finish(open, null, text.length);
        open = null;
        // fall through to normal processing below
      } else {
        const rel = L - open.base;
        if (rel <= 3) {
          const body = text.slice(ln.start + lch, ln.cend);
          const m = /^(`+|~+)[ \t]*$/.exec(body);
          if (m && (m[1] as string)[0] === open.fenceChar && (m[1] as string).length >= open.fenceLen) {
            finish(open, { cend: ln.cend, len: (m[1] as string).length }, text.length);
            open = null;
            prevCend = ln.cend;
            continue;
          }
        }
        open.lastBodyCend = ln.cend;
        prevCend = ln.cend;
        continue;
      }
    }

    // Normal (not inside a fence) line.
    if (blank) {
      prevCend = ln.cend;
      continue;
    }
    while (containers.length && L < (containers[containers.length - 1] as number)) containers.pop();
    const base = containers.length ? (containers[containers.length - 1] as number) : 0;
    let col = L;
    let pos = ln.start + lch;
    let curBase = base;
    // Up to 3 nested list markers on one line ("- - ```").
    for (let depth = 0; depth < 4; depth++) {
      if (col - curBase > 3) break;
      const rest = text.slice(pos, ln.cend);
      const f = tryOpen(ln, pos, col, curBase);
      if (f) {
        open = f;
        break;
      }
      if (THEMATIC.test(rest.trim())) break;
      const lm = LIST_MARKER.exec(rest);
      if (!lm) break;
      const markerLen = (lm[1] as string).length;
      const gap = lm[2] as string;
      const afterMarkerPos = pos + markerLen + gap.length;
      const [gapCols] = leading(text, pos + markerLen, pos + markerLen + gap.length);
      const spaces = gap.length === 0 || gapCols > 4 ? 1 : gapCols;
      const contentCol = col + markerLen + spaces;
      containers.push(contentCol);
      curBase = contentCol;
      col = contentCol;
      pos = gapCols > 4 ? pos + markerLen + 1 : afterMarkerPos;
      if (gap.length === 0) break; // marker with no content
      // extra columns beyond `spaces` (indented code in item) disqualify a fence
      if (gapCols > 4) break;
    }
    prevCend = ln.cend;
  }
  void prevCend;
  if (open) finish(open, null, text.length);

  return withByteOffsets(text, spans);
}

function withByteOffsets(
  text: string,
  spans: Omit<FenceSpan, "byteStart" | "byteEnd" | "bodyByteStart" | "bodyByteEnd">[],
): FenceSpan[] {
  // Offsets are monotonic across spans (start <= bodyStart <= bodyEnd <= end <= next start).
  let off = 0;
  let bytes = 0;
  const at = (target: number): number => {
    if (target < off) {
      off = 0;
      bytes = 0;
    }
    bytes += Buffer.byteLength(text.slice(off, target), "utf8");
    off = target;
    return bytes;
  };
  return spans.map((s) => {
    const byteStart = at(s.start);
    const bodyByteStart = at(s.bodyStart);
    const bodyByteEnd = at(s.bodyEnd);
    const byteEnd = at(s.end);
    return { ...s, byteStart, byteEnd, bodyByteStart, bodyByteEnd };
  });
}

/** True when every fence in `text` is closed. */
export function fencesBalanced(text: string): boolean {
  return parseFences(text).every((f) => f.closed);
}

export function bodyOf(text: string, span: FenceSpan): string {
  return text.slice(span.bodyStart, span.bodyEnd);
}

export function countLines(body: string): number {
  if (body === "") return 0;
  let n = 1;
  for (let i = 0; i < body.length; i++) {
    const c = body.charCodeAt(i);
    if (c === 10) n++;
    else if (c === 13) {
      if (body.charCodeAt(i + 1) === 10) i++;
      n++;
    }
  }
  return n;
}

/** Longest run of ` or ~ characters anywhere in `body` (0 if none). */
export function longestFenceRun(body: string): number {
  let best = 0;
  let run = 0;
  let ch = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string;
    if (c === "`" || c === "~") {
      if (c === ch) run++;
      else {
        ch = c;
        run = 1;
      }
      if (run > best) best = run;
    } else {
      ch = "";
      run = 0;
    }
  }
  return best;
}
