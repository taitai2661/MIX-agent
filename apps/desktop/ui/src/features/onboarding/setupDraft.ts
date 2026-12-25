import { useEffect, useState } from "react";
import { getString, setString, removeKey } from "@/lib/storage";

type Field = "step" | "provider" | "preset" | "folder" | "name" | "project";
const prefix = "mix-setup-";
export function useSetupField(key: Field) {
  const [value, setValue] = useState(() => getString(prefix + key) ?? "");
  useEffect(() => {
    setString(prefix + key, value);
  }, [key, value]);
  return [value, setValue] as const;
}
export function clearSetup() {
  for (const key of ["step", "provider", "preset", "folder", "name", "project"])
    removeKey(prefix + key);
}
