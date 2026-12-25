import { useState } from "react";
import { Folder, GitBranch, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from "@/components/ui/popover";
import { getJSON, setJSON } from "@/lib/storage";
import { useGitStatus } from "@/lib/queries";
import { t } from "@/lib/i18n";

const slots = /\{\{([^{}\n]{1,64})\}\}/g;

export function ProjectContextBar({
  projectId,
  root,
  draft,
  insert,
}: {
  projectId: string;
  root: string;
  draft: string;
  insert: (value: string) => void;
}) {
  const status = useGitStatus(root);
  const branch = status.data?.branch;
  const key = "mix-prompt-templates:" + projectId;
  const [open, setOpen] = useState(false);
  const [templates, setTemplates] = useState(() =>
    getJSON(
      key,
      [],
      (v): v is string[] =>
        Array.isArray(v) && v.every((item) => typeof item === "string"),
    ),
  );
  const [selected, select] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState(false);
  const fields = [
    ...new Set(Array.from(selected.matchAll(slots), (m) => m[1])),
  ];
  function save(next: string[]) {
    const ok = setJSON(key, next);
    setFailed(!ok);
    if (ok) {
      setTemplates(next);
      select("");
      setValues({});
    }
  }
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-muted">
      <Folder size={13} aria-hidden="true" />
      <span className="truncate font-mono" title={root}>
        {root.split(/[\\/]/).filter(Boolean).slice(-2).join("/") || root}
      </span>
      {branch && (
        <span title={branch} className="flex min-w-0 items-center gap-1">
          <GitBranch size={12} />
          <span className="truncate">{branch}</span>
        </span>
      )}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button size="sm" className="ms-auto shrink-0">
            {t("依頼テンプレート")}
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          className="max-h-[50vh] overflow-auto space-y-2 text-xs"
        >
          <p>{t("可変部分は {{名前}} で囲みます。")}</p>
          <Button
            size="sm"
            disabled={!draft.trim() || templates.includes(draft)}
            onClick={() => save([...templates, draft])}
          >
            {t("下書きをこのプロジェクトに保存")}
          </Button>
          {failed && (
            <p role="alert">{t("テンプレートを保存できませんでした")}</p>
          )}
          {templates.map((text) => (
            <div key={text} className="flex items-center gap-1">
              <button
                type="button"
                title={text}
                aria-pressed={selected === text}
                className="flex-1 truncate text-start hover:text-brand aria-pressed:text-brand"
                onClick={() => {
                  select(text);
                  setValues({});
                }}
              >
                {text}
              </button>
              <Button
                size="sm"
                aria-label={t("削除")}
                onClick={() => save(templates.filter((v) => v !== text))}
              >
                <Trash2 size={13} />
              </Button>
            </div>
          ))}
          {selected && (
            <>
              <pre className="whitespace-pre-wrap break-all">{selected}</pre>
              {fields.map((name) => (
                <label key={name} className="block">
                  {name}
                  <Input
                    value={Object.hasOwn(values, name) ? values[name] : ""}
                    onChange={(e) =>
                      setValues({ ...values, [name]: e.target.value })
                    }
                  />
                </label>
              ))}
              <Button
                size="sm"
                disabled={fields.some(
                  (name) =>
                    !Object.hasOwn(values, name) || !values[name].trim(),
                )}
                onClick={() => {
                  insert(selected.replace(slots, (_, name) => values[name]));
                  setOpen(false);
                  setValues({});
                }}
              >
                {t("下書きに追加")}
              </Button>
            </>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}
