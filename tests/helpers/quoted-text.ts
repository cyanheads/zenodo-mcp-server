/**
 * @fileoverview Read back quoted paragraphs from complete tool responses, including
 * lines CommonMark treats as lazy continuations.
 * @module tests/helpers/quoted-text
 */
import MarkdownIt from 'markdown-it';

const markdown = new MarkdownIt('commonmark');

/** Return one entry per top-level quote, keeping paragraph boundaries. */
export function quotedText(text: string): string[] {
  const quotes: string[] = [];
  let paragraphs: string[] | undefined;
  for (const token of markdown.parse(text, {})) {
    if (token.type === 'blockquote_open' && token.level === 0) paragraphs = [];
    if (token.type === 'inline') paragraphs?.push(token.content);
    if (token.type === 'blockquote_close' && token.level === 0 && paragraphs) {
      quotes.push(paragraphs.join('\n\n'));
      paragraphs = undefined;
    }
  }
  return quotes;
}
