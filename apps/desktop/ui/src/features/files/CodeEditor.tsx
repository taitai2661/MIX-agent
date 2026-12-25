/// Lazy CodeMirror 6 editor used by the workspace file preview.
///
/// CodeMirror (including the language packs) is imported dynamically so the
/// editor stays out of the initial shell bundle. The component is controlled
/// through `value` + `onChange`; external resets (reload from disk) are
/// reconciled by comparing the document text before dispatching.

import { appendDraft } from "../chat/draftInsert";
import { Button } from "@/components/ui/button";
import { useEffect, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { t } from "@/lib/i18n";

export interface CodeEditorProps {
  path: string;
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  onBlur?: () => void;
  readOnly?: boolean;
  highlightLine?: number | null;
}

type LanguageLoader = () => Promise<unknown>;

function languageFor(path: string): LanguageLoader | null {
  const ext = path.includes(".") ? path.split(".").pop()!.toLowerCase() : "";
  switch (ext) {
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return async () => {
        const { javascript } = await import("@codemirror/lang-javascript");
        return javascript({ jsx: ext === "jsx" });
      };
    case "ts":
    case "tsx":
      return async () => {
        const { javascript } = await import("@codemirror/lang-javascript");
        return javascript({ jsx: ext === "tsx", typescript: true });
      };
    case "json":
      return async () => {
        const { json } = await import("@codemirror/lang-json");
        return json();
      };
    case "md":
    case "mdx":
      return async () => {
        const { markdown } = await import("@codemirror/lang-markdown");
        return markdown();
      };
    case "py":
      return async () => {
        const { python } = await import("@codemirror/lang-python");
        return python();
      };
    case "rs":
      return async () => {
        const { rust } = await import("@codemirror/lang-rust");
        return rust();
      };
    case "html":
    case "htm":
    case "vue":
    case "svelte":
      return async () => {
        const { html } = await import("@codemirror/lang-html");
        return html();
      };
    case "css":
    case "scss":
    case "less":
      return async () => {
        const { css } = await import("@codemirror/lang-css");
        return css();
      };
    default:
      return null;
  }
}

export function CodeEditor({
  path,
  value,
  onChange,
  onSave,
  onBlur,
  readOnly = false,
  highlightLine = null,
}: CodeEditorProps) {
  const [selection, setSelection] = useState("");
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const onBlurRef = useRef(onBlur);
  const valueRef = useRef(value);
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  onBlurRef.current = onBlur;
  valueRef.current = value;

  // Mount one editor per path. Content language / read-only state changes
  // recreate it, which keeps the extension setup simple and predictable.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let view: EditorView | null = null;

    (async () => {
      const [{ basicSetup }, { EditorView: View, keymap }, { EditorState }] =
        await Promise.all([
          import("codemirror"),
          import("@codemirror/view"),
          import("@codemirror/state"),
        ]);
      if (disposed) return;
      const loader = languageFor(path);
      let language: unknown = null;
      try {
        const ext = loader ? await loader() : null;
        language = ext ?? null;
      } catch {
        language = null;
      }
      if (disposed) return;

      const theme = View.theme({
        "&": {
          backgroundColor: "transparent",
          color: "var(--color-fg)",
          height: "100%",
          fontSize: "12px",
        },
        ".cm-scroller": {
          fontFamily:
            'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
          overflow: "auto",
        },
        ".cm-gutters": {
          backgroundColor: "var(--color-inset)",
          color: "var(--color-faint)",
          border: "none",
        },
        ".cm-activeLine": { backgroundColor: "var(--color-hover-subtle)" },
        ".cm-activeLineGutter": { backgroundColor: "var(--color-hover)" },
        ".cm-content": { caretColor: "var(--color-fg)" },
      });

      const extensions = [
        basicSetup,
        theme,
        View.updateListener.of((update) => {
          if (update.docChanged || update.selectionSet) {
            const { doc, selection } = update.state;
            const { from, to } = selection.main;
            setSelection(
              from === to
                ? ""
                : doc.lineAt(from).number + "-" + doc.lineAt(to - 1).number,
            );
          }
          if (update.docChanged) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
        View.domEventHandlers({
          blur: () => {
            onBlurRef.current?.();
          },
        }),
        keymap.of([
          {
            key: "Mod-s",
            preventDefault: true,
            run: () => {
              onSaveRef.current();
              return true;
            },
          },
        ]),
        View.editable.of(!readOnly),
        EditorState.readOnly.of(readOnly),
      ];
      if (language) extensions.push(language as never);

      view = new View({
        state: EditorState.create({
          doc: valueRef.current,
          extensions,
        }),
        parent: host,
      });
      viewRef.current = view;

      if (highlightLine && highlightLine > 0) {
        const doc = view.state.doc;
        const line = doc.line(Math.min(highlightLine, doc.lines));
        view.dispatch({
          selection: { anchor: line.from },
          effects: View.scrollIntoView(line.from, { y: "center" }),
        });
      }
    })();

    return () => {
      disposed = true;
      try {
        view?.destroy();
      } catch {
        /* already destroyed */
      }
      viewRef.current = null;
    };
    // highlightLine is handled by the follow-up effect below; recreating the
    // editor on every jump would lose undo history.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, readOnly]);

  // Reconcile external value changes (file reload / revert) without clobbering
  // the cursor while the user is typing (the doc already equals `value`).
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    view.dispatch({
      changes: { from: 0, to: current.length, insert: value },
    });
  }, [value]);

  // Jump to a requested line even when only the line changes.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !highlightLine || highlightLine <= 0) return;
    const doc = view.state.doc;
    const line = doc.line(Math.min(highlightLine, doc.lines));
    view.dispatch({ selection: { anchor: line.from } });
    const domLine = view.domAtPos(line.from).node;
    if (domLine instanceof HTMLElement) {
      domLine.scrollIntoView?.({ block: "center" });
    } else if (domLine.parentElement) {
      domLine.parentElement.scrollIntoView?.({ block: "center" });
    }
  }, [highlightLine]);

  return (
    <>
      {selection && (
        <Button
          size="sm"
          onClick={() => {
            const state = viewRef.current?.state;
            if (!state || state.selection.main.empty) return;
            const {
              doc,
              selection: {
                main: { from, to },
              },
            } = state;
            const start = doc.lineAt(from),
              end = doc.lineAt(to - 1);
            appendDraft(
              "[code " +
                path +
                ":" +
                start.number +
                "-" +
                end.number +
                "]\n" +
                doc.sliceString(start.from, end.to) +
                "\n[/code]",
            );
          }}
        >
          {t("選択行を下書きに追加")} L{selection}
        </Button>
      )}
      <div
        ref={hostRef}
        className="cm-editor-host min-h-0 flex-1 overflow-hidden"
        data-testid="code-editor"
        aria-label={t("コードエディタ")}
      />
    </>
  );
}
