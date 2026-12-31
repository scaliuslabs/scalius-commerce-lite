import { Fragment, useMemo, type ReactNode } from "react";
import { parseMarkdown, type Block, type Inline } from "../lib/markdown";

function inline(nodes: Inline[]): ReactNode {
  return nodes.map((node, index) => {
    switch (node.type) {
      case "text": return <Fragment key={index}>{node.text}</Fragment>;
      case "break": return <br key={index} />;
      case "strong": return <strong key={index} className="font-semibold">{inline(node.children)}</strong>;
      case "em": return <em key={index}>{inline(node.children)}</em>;
      case "code": return <code key={index} className="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[0.85em] dark:bg-neutral-800">{node.text}</code>;
      case "link": return <a key={index} href={node.href} target="_blank" rel="noreferrer" className="underline underline-offset-2 break-all">{inline(node.children)}</a>;
    }
  });
}

const HEADING = ["text-base font-semibold", "text-base font-semibold", "font-semibold", "font-semibold", "font-medium", "font-medium"];

function block(node: Block, index: number): ReactNode {
  switch (node.type) {
    case "paragraph": return <p key={index}>{inline(node.children)}</p>;
    case "heading": return <p key={index} role="heading" aria-level={node.level} className={HEADING[node.level - 1]}>{inline(node.children)}</p>;
    case "rule": return <hr key={index} className="border-neutral-200 dark:border-neutral-800" />;
    case "code": return <pre key={index} className="overflow-x-auto rounded-lg bg-neutral-100 p-2 font-mono text-xs dark:bg-neutral-900">{node.text}</pre>;
    case "list": {
      const List = node.ordered ? "ol" : "ul";
      return (
        <List key={index} className={`${node.ordered ? "list-decimal" : "list-disc"} space-y-1 ps-5`}>
          {node.items.map((item, itemIndex) => <li key={itemIndex}>{inline(item)}</li>)}
        </List>
      );
    }
    case "table": return (
      <div key={index} className="overflow-x-auto">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr>{node.header.map((cell, cellIndex) => <th key={cellIndex} className="border-b border-neutral-200 px-2 py-1 text-start font-semibold dark:border-neutral-800">{inline(cell)}</th>)}</tr>
          </thead>
          <tbody>
            {node.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex} className="border-b border-neutral-100 px-2 py-1 align-top dark:border-neutral-900">{inline(cell)}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
}

/** A model's reply, drawn from its Markdown as elements (never as HTML). */
export function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return <div className="flex flex-col gap-2 leading-relaxed break-words" data-markdown="">{blocks.map(block)}</div>;
}
