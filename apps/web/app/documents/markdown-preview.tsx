import { Markdown } from "../markdown";

/** The leading `---` block, delimited as the workspace scan reads it. */
const frontMatter = /^\uFEFF?---\r?\n(?:(?!---\r?\n)[^\n]*\n)*?---(?:\r?\n|$)/;

/**
 * Shows a document as inert Markdown in a scrollable region. Front matter is
 * shown as plain code, so it is not read as a rule and a heading.
 */
export function MarkdownPreview({
  text,
  label,
}: {
  text: string;
  label: string;
}) {
  const block = frontMatter.exec(text)?.[0] ?? "";
  return (
    <div
      className="markdown-preview"
      role="region"
      aria-label={label}
      tabIndex={0}
    >
      {block && (
        <div className="markdown">
          <pre tabIndex={0}>
            <code>{block}</code>
          </pre>
        </div>
      )}
      <Markdown text={text.slice(block.length)} />
    </div>
  );
}
