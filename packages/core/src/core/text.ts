const segmenter = new Intl.Segmenter('und', { granularity: 'word' });

/**
 * Cuts `text` to at most `maxWords` words and appends `…` when cut. Words are counted with
 * Intl.Segmenter, so text without spaces (Chinese, Japanese) is counted by word too.
 */
export function truncateWords(text: string, maxWords: number): string {
  let words = 0;
  let end = 0;
  for (const segment of segmenter.segment(text)) {
    if (segment.isWordLike) {
      if (words === maxWords) return `${text.slice(0, end).trimEnd()}…`;
      words += 1;
    }
    end = segment.index + segment.segment.length;
  }
  return text;
}

/** First line of `text`, at most `max` characters. */
export function titleFrom(text: string, max = 80): string {
  const line = text.trim().split('\n', 1)[0]?.trim() ?? '';
  if (line.length === 0) return '(untitled)';
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** At most `max` characters of `text`, then `… (<length> chars)` when cut. */
export function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… (${text.length} chars)` : text;
}
