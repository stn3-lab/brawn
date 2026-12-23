/**
 * Reactive Preact hook subscribing to live `i18n` language changes.
 */

import { useLayoutEffect, useState } from "preact/hooks";
import { getLanguage, onLanguageChange, type ResolvedLanguage } from "../i18n";

export function useLanguage(): ResolvedLanguage {
  const [language, setLanguageState] = useState<ResolvedLanguage>(() =>
    getLanguage(),
  );

  useLayoutEffect(() => {
    setLanguageState(getLanguage());
    return onLanguageChange((next) => setLanguageState(next));
  }, []);

  return language;
}
