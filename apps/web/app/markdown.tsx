import MarkdownIt, { type Token } from "markdown-it";
import { createElement, memo, type ReactNode } from "react";

/*
 * Renders untrusted Markdown (CommonMark and tables) as React elements. Raw
 * HTML stays text, nothing remote is loaded, and only http, https and mailto
 * addresses become links. The parser only produces tokens; every element is
 * built here. Input over the limits, or input the parser fails on, is shown
 * as plain text.
 *
 * `react-markdown` is not used: the version tested took quadratic time on
 * ordinary input, such as a quote followed by many short lines.
 */

export const MARKDOWN_LIMITS = {
  length: 50_000,
  /**
   * Levels of blocks and inline marks. At this level the parser silently
   * drops nested blocks, so input that gets there is shown as plain text.
   */
  nesting: 20,
  tableCells: 5_000,
  url: 2_000,
};

// The CommonMark preset with tables. Raw HTML stays text.
const parser = new MarkdownIt("commonmark", {
  html: false,
  maxNesting: MARKDOWN_LIMITS.nesting,
}).enable("table");
// safeUrl alone decides what may be a link.
parser.validateLink = () => true;

/** The address, if it may be a link. Anything not written out is refused. */
function safeUrl(value: string) {
  if (value.length > MARKDOWN_LIMITS.url) return null;
  if (!/^(?:https?:\/\/|mailto:)/i.test(value)) return null;
  return URL.canParse(value) ? value : null;
}

type Node = { token: Token; children: Node[] };

/** The parser's flat list of opening and closing tokens as a tree. */
function tree(tokens: Token[]) {
  const root: Node[] = [];
  const open: Node[][] = [root];
  for (const token of tokens) {
    if (token.nesting === -1) {
      if (open.length > 1) open.pop();
      continue;
    }
    const node: Node = { token, children: [] };
    open.at(-1)!.push(node);
    if (token.nesting === 1) open.push(node.children);
  }
  return root;
}

/** What a reader sees of the node, without formatting. */
function textOf({ token, children }: Node): string {
  if (token.type === "softbreak" || token.type === "hardbreak") return "\n";
  const nested = token.children ? tree(token.children) : children;
  return nested.length > 0 ? nested.map(textOf).join("") : token.content;
}

/** A link that shows where it goes when its text does not. */
function ExternalLink({
  href,
  text,
  children,
}: {
  href: string;
  text: string;
  children: ReactNode;
}) {
  const url = new URL(href);
  const plain =
    !url.username &&
    [text, `${text}/`, `mailto:${text}`].some((shown) => shown === href);
  const destination =
    url.protocol === "mailto:" ? url.pathname || href : url.host;
  return (
    <a
      href={href}
      title={href}
      target="_blank"
      rel="noopener noreferrer"
      referrerPolicy="no-referrer"
    >
      {/* Isolated so direction marks in the text cannot reorder the destination. */}
      <bdi>{children}</bdi>
      {!plain && <span className="link-destination"> ({destination})</span>}
    </a>
  );
}

/** Tokens that become an element of the same name, with no attributes. */
const plainElements: Record<string, string> = {
  paragraph_open: "p",
  bullet_list_open: "ul",
  list_item_open: "li",
  blockquote_open: "blockquote",
  thead_open: "thead",
  tbody_open: "tbody",
  tr_open: "tr",
  em_open: "em",
  strong_open: "strong",
};

function elements(source: string): ReactNode {
  // Source levels of the headings that enclose the current one. Output
  // levels start at 2, under the page's own h1, and never skip one.
  const headings: number[] = [];
  let cells = 0;

  function link(address: string, key: number) {
    const href = safeUrl(address);
    if (href === null) return null;
    return (text: string, children: ReactNode) => (
      <ExternalLink key={key} href={href} text={text}>
        {children}
      </ExternalLink>
    );
  }

  function all(nodes: Node[], inLink: boolean): ReactNode[] {
    return nodes.map((node, key) => one(node, key, inLink));
  }

  function one(node: Node, key: number, inLink: boolean): ReactNode {
    const { token } = node;
    if (token.nesting === 1 && token.level >= MARKDOWN_LIMITS.nesting - 1) {
      throw new Error("too deep");
    }
    const inner = () => all(node.children, inLink);
    const wrap = (tag: string, props: object = {}) =>
      createElement(tag, { key, ...props }, ...inner());

    switch (token.type) {
      case "inline":
        return all(tree(token.children ?? []), inLink);
      case "text":
      case "text_special":
        return token.content;
      case "softbreak":
        return "\n";
      case "hardbreak":
        return <br key={key} />;
      case "hr":
        return <hr key={key} />;
      case "code_inline":
        return <code key={key}>{token.content}</code>;
      case "code_block":
      case "fence": {
        const language = parser.utils
          .unescapeAll(token.info)
          .trim()
          .split(/\s+/)[0];
        return (
          // Focusable so that a keyboard can scroll long lines.
          <pre key={key} tabIndex={0}>
            <code className={language ? `language-${language}` : undefined}>
              {token.content}
            </code>
          </pre>
        );
      }
      // A tight list's paragraphs are marked hidden: no element of their own.
      case "paragraph_open":
        return token.hidden ? inner() : wrap("p");
      case "heading_open": {
        const level = Number(token.tag.slice(1));
        while (headings.length > 0 && headings.at(-1)! >= level) headings.pop();
        headings.push(level);
        return wrap(`h${Math.min(headings.length + 1, 6)}`, {
          "data-level": level,
        });
      }
      case "ordered_list_open": {
        const start = token.attrGet("start");
        return wrap("ol", start === null ? {} : { start: Number(start) });
      }
      case "table_open":
        return (
          <div
            key={key}
            className="markdown-table"
            role="group"
            aria-label="Table"
            tabIndex={0}
          >
            <table>{inner()}</table>
          </div>
        );
      case "th_open":
      case "td_open": {
        cells += 1;
        if (cells > MARKDOWN_LIMITS.tableCells) throw new Error("too large");
        const align = /^text-align:(left|center|right)$/.exec(
          String(token.attrGet("style")),
        )?.[1];
        return wrap(
          token.type === "th_open" ? "th" : "td",
          align ? { style: { textAlign: align } } : {},
        );
      }
      case "link_open": {
        // A link cannot sit inside another link.
        if (inLink) return inner();
        const made = link(String(token.attrGet("href")), key);
        const children = all(node.children, true);
        return made ? (
          made(node.children.map(textOf).join(""), children)
        ) : (
          <span key={key}>{children}</span>
        );
      }
      // Never an <img>: showing one would contact whatever server it names.
      case "image": {
        const alt = textOf(node);
        if (inLink) return alt;
        const made = link(String(token.attrGet("src")), key);
        return made ? made(alt, alt || "Image") : <span key={key}>{alt}</span>;
      }
      default: {
        const tag = plainElements[token.type];
        if (tag) return wrap(tag);
        // Anything unknown adds text or its content, never an element.
        return token.nesting === 1 ? inner() : token.content;
      }
    }
  }

  return all(tree(parser.parse(source, {})), false);
}

function render(source: string) {
  if (source.length > MARKDOWN_LIMITS.length) return null;
  try {
    return elements(source);
  } catch {
    return null;
  }
}

/** Memoized: unchanged text is not parsed again. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const rendered = render(text);
  return rendered === null ? (
    <div className="markdown-plain">{text}</div>
  ) : (
    <div className="markdown">{rendered}</div>
  );
});
