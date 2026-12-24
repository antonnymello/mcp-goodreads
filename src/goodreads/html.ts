import { selectAll } from 'css-select';
import { type AnyNode, type Element, hasChildren, isTag, isText } from 'domhandler';
import { parseDocument } from 'htmlparser2';

export type HtmlNode = AnyNode;
export type HtmlElement = Element;

export const parseHtml = (html: string): HtmlNode => parseDocument(html);

export const findAll = (root: HtmlNode, selector: string): HtmlElement[] =>
  selectAll<AnyNode, Element>(selector, root);

export const findFirst = (root: HtmlNode, selector: string): HtmlElement | null =>
  findAll(root, selector)[0] ?? null;

export const attribute = (element: HtmlElement | null, name: string): string | null =>
  element?.attribs[name] ?? null;

/** Text with <br> kept as line breaks. */
export const multilineText = (node: HtmlNode | null): string => {
  if (node === null) return '';
  if (isText(node)) return node.data;
  if (isTag(node) && node.name === 'br') return '\n';
  return hasChildren(node) ? node.children.map(multilineText).join('') : '';
};

export const inlineText = (node: HtmlNode | null): string =>
  multilineText(node)
    .replace(/[\u200e\u200f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
