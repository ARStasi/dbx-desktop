import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { basicSetup } from "codemirror";
import { Annotation, EditorState, Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { indentWithTab } from "@codemirror/commands";
import { syntaxHighlighting } from "@codemirror/language";
import { python } from "@codemirror/lang-python";
import { highlight, insertText, theme } from "../sql/Editor";

export interface ScriptEditorHandle {
  /** Inserts text at the cursor and focuses the editor. A block goes on lines of its own. */
  insert(text: string, block?: boolean): void;
  selection(): string;
  replaceSelectionOrAll(text: string): void;
  runTarget(): string;
  position(): {line:number;column:number};
  goTo(line:number): void;
  completeName(name:string): void;
  focus(): void;
  rename(oldKey: string, newKey: string): void;
  forget(key: string): void;
  replace(key: string, text: string): void;
}

const external = Annotation.define<boolean>();

export const ScriptEditor = forwardRef<
  ScriptEditorHandle,
  {
    docKey: string;
    initial: string;
    onChange: (docKey: string, text: string) => void;
    onSelectionChange?: (hasSelection: boolean) => void;
    onRun: () => void;
  }
>(function ScriptEditor(props, ref) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const states = useRef(new Map<string, EditorState>());
  const shown = useRef<string | null>(null);
  const cb = useRef(props);
  cb.current = props;

  const newState = (doc: string) =>
    EditorState.create({
      doc,
      extensions: [
        Prec.highest(
          keymap.of([
            {
              key: "Mod-Enter",
              run: () => {
                cb.current.onRun();
                return true;
              },
            },
          ]),
        ),
        basicSetup,
        keymap.of([indentWithTab]),
        python(),
        syntaxHighlighting(highlight),
        theme,
        EditorView.lineWrapping,
        EditorView.updateListener.of((u) => {
          if (u.selectionSet && cb.current.onSelectionChange) {
            cb.current.onSelectionChange(!u.state.selection.main.empty);
          }
          if (u.docChanged && shown.current !== null && !u.transactions.some((tr) => tr.annotation(external))) {
            cb.current.onChange(shown.current, u.state.doc.toString());
          }
        }),
      ],
    });

  useEffect(() => {
    const v = new EditorView({ parent: host.current!, state: newState(props.initial) });
    view.current = v;
    shown.current = props.docKey;
    return () => {
      v.destroy();
      view.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const v = view.current;
    if (!v || shown.current === props.docKey) return;
    if (shown.current !== null) states.current.set(shown.current, v.state);
    shown.current = props.docKey;
    v.setState(states.current.get(props.docKey) ?? newState(props.initial));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.docKey]);

  useImperativeHandle(ref, () => ({
    insert(text, block) {
      if (view.current) insertText(view.current, text, block);
    },
    selection() {
      const v = view.current;
      if (!v) return "";
      const sel = v.state.selection.main;
      if (sel.empty) return "";
      return v.state.sliceDoc(sel.from, sel.to).trim();
    },
    replaceSelectionOrAll(text) {
      const v = view.current;
      if (!v) return;
      const sel = v.state.selection.main;
      if (!sel.empty) {
        v.dispatch({
          changes: { from: sel.from, to: sel.to, insert: text },
          selection: { anchor: sel.from, head: sel.from + text.length },
          scrollIntoView: true,
        });
      } else {
        v.dispatch({
          changes: { from: 0, to: v.state.doc.length, insert: text },
          scrollIntoView: true,
        });
      }
      v.focus();
    },
    runTarget() {
      const v = view.current;
      if (!v) return "";
      const sel = v.state.selection.main;
      if (!sel.empty) return v.state.sliceDoc(sel.from, sel.to).trim();
      return v.state.doc.toString().trim();
    },
    position() {
      const v=view.current;
      if (!v) return {line:1,column:0};
      const pos=v.state.selection.main.head;
      const line=v.state.doc.lineAt(pos);
      return {line:line.number,column:Array.from(v.state.sliceDoc(line.from,pos)).length};
    },
    goTo(line) {
      const v=view.current;
      if(!v||line<1||line>v.state.doc.lines)return;
      v.dispatch({selection:{anchor:v.state.doc.line(line).from},scrollIntoView:true});
      v.focus();
    },
    completeName(name) {
      const v=view.current;
      if(!v)return;
      const end=v.state.selection.main.head;
      const prefix=v.state.sliceDoc(v.state.doc.lineAt(end).from,end).match(/[a-zA-Z0-9_]*$/)?.[0]??"";
      v.dispatch({changes:{from:end-prefix.length,to:end,insert:name},selection:{anchor:end-prefix.length+name.length},scrollIntoView:true});
      v.focus();
    },
    focus() {
      view.current?.focus();
    },
    rename(oldKey, newKey) {
      const st = states.current.get(oldKey);
      if (st) {
        states.current.delete(oldKey);
        states.current.set(newKey, st);
      }
      if (shown.current === oldKey) shown.current = newKey;
    },
    forget(key) {
      states.current.delete(key);
    },
    replace(key, text) {
      const v = view.current;
      if (v && shown.current === key) {
        if (v.state.doc.toString() !== text) {
          v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text }, annotations: external.of(true) });
        }
      } else {
        states.current.delete(key);
      }
    },
  }));

  return <div className="editor-host" ref={host} />;
});
