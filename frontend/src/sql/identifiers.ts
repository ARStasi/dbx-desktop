import { statementAt } from "../sqlsplit.ts";

const identifier = "(?:`(?:[^`]|\x60\x60)+`|[A-Za-z_][A-Za-z0-9_$]*)";
const relation = new RegExp(
  "\\b(?:FROM|JOIN)\\s+(" +
    identifier +
    "(?:\\s*\\.\\s*" +
    identifier +
    "){0,2})(?=\\s+(?:AS\\s+)?(" +
    identifier +
    ")|)",
  "gi",
);
const qualifier = new RegExp("((?:" + identifier + "\\.){1,3})$");
const reserved =
  /^(as|where|join|order|cross|natural|lateral|left|right|full|inner|outer|group|by|having|qualify|limit|union|on|using|except|intersect|offset|window)$/i;
const unquote = (s: string) => (s.startsWith("`") ? s.slice(1, -1).replace(/``/g, "`") : s);
const parts = (s: string) => (s.match(new RegExp(identifier, "g")) ?? []).map(unquote);
export const quotedCompletion = (name: string) => "`" + name.replace(/`/g, "``") + "`";

/** Restrict alias lookup to simple FROM/JOIN relations in this statement.
 * Do not guess bindings for ambiguous names or nested subqueries. */
export function identifierContext(text: string, pos: number, catalog: string, schema: string) {
  const source = statementAt(text, pos).replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"/g, " ");
  const aliases = new Map<string, string[]>();
  const ambiguous = new Set<string>();
  if (!/\(\s*SELECT\b/i.test(source)) {
    for (const m of source.matchAll(relation)) {
      const names = parts(m[1]);
      const alias = m[2] && !reserved.test(m[2]) ? unquote(m[2]) : names[names.length - 1];
      const key = alias.toLowerCase();
      if (aliases.has(key) || ambiguous.has(key)) {
        aliases.delete(key);
        ambiguous.add(key);
        continue;
      }
      aliases.set(key, [...[catalog, schema].slice(0, 3 - names.length), ...names]);
    }
  }
  const prefix = text.slice(0, pos);
  const fragment = /[\w$]*$/.exec(prefix)![0];
  const from = pos - fragment.length;
  const before = text.slice(0, from);
  const path = parts(qualifier.exec(before)?.[1] ?? "");
  return { from, path, aliases, fragment };
}
