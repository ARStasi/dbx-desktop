import { body, languageOf } from "./command.ts";
import type { Cell } from "./format.ts";

export function outline(cell: Cell) {
  const language = languageOf(cell.source);
  const content = body(cell.source);
  const symbols: string[] = [];
  if (language === "markdown") {
    let fence = false;
    for (const line of content.split("\n")) {
      if (/^\s*(?:```|~~~)/.test(line)) fence = !fence;
      const heading = /^\s*#{1,6}\s+(.+)$/.exec(line);
      if (heading && !fence) symbols.push(heading[1]);
    }
  } else if (language === "python") {
    for (const match of content.matchAll(/^(?:(?:async\s+)?def\s+|class\s+)(\w+)|^(\w+)\s*=(?!=)/gm))
      symbols.push(match[1] || match[2]);
  } else if (language === "sql") {
    for (const match of content.matchAll(
      /\bcreate\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(?:view|table|function)\s+([\w.`]+)/gi,
    ))
      symbols.push(match[1]);
  }
  return { language, symbols, title: cell.title || symbols[0] || language };
}
