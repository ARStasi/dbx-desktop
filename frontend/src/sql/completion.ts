import { EditorState } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import type { Completion, CompletionContext } from "@codemirror/autocomplete";
import type { Workspace } from "../../bindings/dbx-desktop";
import { filterCatalogsByVisibility } from "../workspaces/model";
import { enabled } from "../shared/features";
import { getConnection } from "../workspaces/connectionStore";
import { completionCatalog, pathKey } from "./catalogStore";
import { identifierContext, quotedCompletion } from "./identifiers";

export interface CompletionScope {
  workspace: Workspace;
  authEpoch?: number;
}

export function catalogCompletion(current: () => CompletionScope | undefined) {
  async function autocomplete(ctx: CompletionContext) {
    const scope = current();
    if (!scope || !enabled("D4") || !enabled("A1")) return null;
    const { workspace: ws, authEpoch = 0 } = scope;
    const profile = ws.profile.name;
    if (getConnection(profile).status !== "connected" || ws.meta.visibility?.hiddenViews?.includes("data")) return null;
    if (/Comment|String/.test(syntaxTree(ctx.state).resolveInner(ctx.pos, -1).name)) return null;
    const catalog = ws.meta.execution?.defaultCatalog ?? "";
    const schema = ws.meta.execution?.defaultSchema ?? "";
    const { from, path, aliases, fragment } = identifierContext(ctx.state.doc.toString(), ctx.pos, catalog, schema);
    if (!ctx.explicit && !fragment && !path.length) return null;
    const controller = new AbortController();
    ctx.addEventListener("abort", () => controller.abort());
    const load = (...names: string[]) => completionCatalog(profile, authEpoch, names, controller.signal);
    const snapshot = await load();
    if (ctx.aborted || !snapshot || !snapshot.prefsLoaded) return null;
    const catalogs = filterCatalogsByVisibility(snapshot.all.items, snapshot.prefs.visible, ws.meta.visibility);
    const visible = new Set(catalogs);
    const options: Completion[] = [];
    function add(label: string, detail: string, type: string, boost = 0) {
      options.push({ label, detail, type, boost, apply: quotedCompletion(label) });
    }
    let parts = path;
    if (path.length === 1 && aliases.has(path[0].toLowerCase())) parts = aliases.get(path[0].toLowerCase())!;
    if (!parts.length) {
      for (const [alias, binding] of aliases) if (visible.has(binding[0])) add(alias, "Local alias", "variable", 95);
      for (const c of catalogs) add(c, "Catalog", "namespace");
      if (visible.has(catalog) && schema) parts = [catalog, schema];
    }
    if (parts.length && visible.has(parts[0]) && parts.every(Boolean)) {
      const s = await load(...parts);
      if (s && parts.length === 1)
        for (const name of s.schemas[parts[0]]?.items ?? []) add(name, "Schema", "namespace");
      if (s && parts.length === 2)
        for (const t of s.tables[pathKey(...parts)]?.items ?? []) add(t.name, t.type, "class", 15);
      if (s && parts.length === 3)
        for (const c of s.columns[pathKey(...parts)]?.items ?? []) add(c.name, c.type, "property", 30);
    }
    const live = current();
    if (
      ctx.aborted ||
      live?.workspace !== ws ||
      (live?.authEpoch ?? 0) !== authEpoch ||
      getConnection(profile).status !== "connected"
    )
      return null;
    return options.length ? { from, options, validFor: /^[\w$]*$/ } : null;
  }
  return EditorState.languageData.of(() => [{ autocomplete }]);
}
