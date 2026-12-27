import type { Translate } from "../i18n/index.ts";
import { setAlert } from "../store/banners.ts";
import type { Chats } from "../store/chats.ts";
import { useAppStore } from "../store/useAppStore.ts";
import type { Command } from "./dispatcher.ts";
import { unitsCardText } from "./unitsCard.ts";

/** Checks the oscillator formula with SymPy and its units. Both answers go to the chat that was shown at the click. */
export async function runQuickChecks({ projectId, send }: Command, chats: Chats, t: Translate): Promise<void> {
  const { getSlice, setBusy } = useAppStore.getState();
  const { activeThreadId } = getSlice(projectId);
  setBusy(true);
  setAlert("");
  try {
    const [cas, units] = await Promise.all([
      send("science.cas.verify", { mode: "oscillator", massKg: 1, stiffnessNm: 9 }),
      send("science.units.check", { massKg: 1, stiffnessNm: 9 }),
    ]);
    const now = Date.now();
    const casParams = {
      criterion: String(cas.criterion ?? "SymPy"),
      period: Number(cas.period ?? 0).toFixed(6),
    };
    const unitsText = unitsCardText(units);
    chats.changeItems(projectId, activeThreadId, prev => [
      ...prev,
      {
        id: `cas-${now}`,
        kind: "cas",
        title: t("center.casTitle"),
        titleKey: "center.casTitle",
        passed: Boolean(cas.passed),
        body: t("center.casObserved", casParams),
        bodyKey: "center.casObserved",
        bodyParams: casParams,
        tex: cas.formulaLatex || String.raw`m\ddot{x} + kx = 0 \implies T = 2\pi\sqrt{\frac{m}{k}}`,
      },
      {
        id: `units-${now}`,
        kind: "units",
        title: t("center.unitsTitle"),
        titleKey: "center.unitsTitle",
        passed: units.passed,
        body: t(unitsText.key, unitsText.params),
        bodyKey: unitsText.key,
        bodyParams: unitsText.params,
      },
    ]);
  } finally {
    setBusy(false);
  }
}
