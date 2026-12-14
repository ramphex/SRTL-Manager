import { Fragment } from "react";
import { parseGetStarted, type GetStartedInline } from "../../shared/invitations";

function Inline({ parts }: { parts: GetStartedInline[] }) {
  return (
    <>
      {parts.map((part, index) => part.kind === "link"
        ? <a key={index} href={part.href} target="_blank" rel="noopener noreferrer">{part.text}</a>
        : <Fragment key={index}>{part.text}</Fragment>)}
    </>
  );
}

/** The admin's Get started text as React elements. It is never parsed as HTML. */
export function GetStarted({ text }: { text: string }) {
  const blocks = parseGetStarted(text);
  if (blocks.length === 0) return null;
  return (
    <div className="get-started">
      {blocks.map((block, index) => {
        if (block.kind === "heading") return <h2 key={index}><Inline parts={block.content} /></h2>;
        if (block.kind === "list") return <ul key={index}>{block.items.map((item, itemIndex) => <li key={itemIndex}><Inline parts={item} /></li>)}</ul>;
        return <p key={index}><Inline parts={block.content} /></p>;
      })}
    </div>
  );
}
