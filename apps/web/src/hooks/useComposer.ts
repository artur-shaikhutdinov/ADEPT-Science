import React from "react";
import type { HostConfig, PermissionMode } from "../../../../packages/contracts/src/browser.ts";
import type { ComposerMode } from "../components/ComposerIsland.tsx";
import type { ReasoningEffort, SpeedMode } from "../components/ModelPicker.tsx";
import {
  composerCeiling,
  composerMode,
  UNKNOWN_PERMISSION,
  withChoice,
  withoutHost,
  withSettings,
  type ComposerPermission,
} from "../lib/composerPermission.ts";
import { readSaved } from "../lib/readSaved.ts";
import { makeThreadKey } from "../lib/sessionRegistry.ts";
import { LAST_CHOICE, loadThreadModelPrefs, saveThreadModelPref } from "../lib/threadModelPrefs.ts";
import { openProjectId } from "../store/projectData.ts";
import { useAppStore } from "../store/useAppStore.ts";
import { useDraftPersistence } from "./useDraftPersistence.ts";

export type Composer = ReturnType<typeof useComposer>;

/** The one composer of the window: the draft, the agent with its model, and the modes. Each chat has its own draft and agent. */
export function useComposer(activeProjectId: string | null, activeThreadId: string | null) {
  const [selectedHarness, setSelectedHarness] = React.useState(() => {
    const last = loadThreadModelPrefs()[LAST_CHOICE];
    return last?.harnessId || "codex";
  });
  const [modelPin, setModelPin] = React.useState(() => {
    const last = loadThreadModelPrefs()[LAST_CHOICE];
    return last?.modelPin || "";
  });
  const restoringThreadPrefRef = React.useRef(false);
  const [reasoning, setReasoning] = React.useState<ReasoningEffort>(() => {
    const last = loadThreadModelPrefs()[LAST_CHOICE];
    return last?.reasoning || readSaved("adept.reasoning", "medium");
  });
  const [speed, setSpeed] = React.useState<SpeedMode>(() => {
    const last = loadThreadModelPrefs()[LAST_CHOICE];
    return last?.speed || readSaved("adept.speed", "standard");
  });
  const [mode, setMode] = React.useState<ComposerMode>("research");
  const [agreePlanFirst, setAgreePlanFirst] = React.useState(false);
  const [composerPermission, setComposerPermission] = React.useState<ComposerPermission>(UNKNOWN_PERMISSION);
  const [prompt, setPrompt] = React.useState("");
  const [modelPickerSeq, setModelPickerSeq] = React.useState(0);

  const { clearDraft } = useDraftPersistence(activeProjectId, activeThreadId, prompt, setPrompt);

  // Per-thread harness & model persistence across thread switches and restarts
  React.useEffect(() => {
    if (!activeProjectId || !activeThreadId) return;
    const key = makeThreadKey(activeProjectId, activeThreadId);
    const prefs = loadThreadModelPrefs();
    const saved = prefs[key];
    if (saved) {
      restoringThreadPrefRef.current = true;
      setSelectedHarness(saved.harnessId || "codex");
      setModelPin(saved.modelPin || "");
      if (saved.reasoning) setReasoning(saved.reasoning);
      if (saved.speed) setSpeed(saved.speed);
      queueMicrotask(() => {
        restoringThreadPrefRef.current = false;
      });
    }
  }, [activeProjectId, activeThreadId]);

  React.useEffect(() => {
    if (restoringThreadPrefRef.current) return;
    const key = activeProjectId && activeThreadId ? makeThreadKey(activeProjectId, activeThreadId) : LAST_CHOICE;
    saveThreadModelPref(key, {
      harnessId: selectedHarness,
      modelPin,
      reasoning,
      speed,
    });
  }, [activeProjectId, activeThreadId, selectedHarness, modelPin, reasoning, speed]);

  return {
    selectedHarness,
    modelPin,
    selectModel: (harnessId: string, pin: string) => {
      setSelectedHarness(harnessId);
      setModelPin(pin);
    },
    /** The host has told which agents there are. */
    keepKnownAgent: (known: { id: string }[]) => {
      if (known.length > 0) setSelectedHarness(prev => (known.some(p => p.id === prev) ? prev : known[0].id));
    },
    /** Goes up each time that the picker is to open. */
    modelPickerSeq,
    openModelPicker: () => setModelPickerSeq(s => s + 1),
    reasoning,
    changeReasoning: (r: ReasoningEffort) => {
      setReasoning(r);
      try {
        window.localStorage.setItem("adept.reasoning", r);
      } catch {
        // The choice holds until the window is closed.
      }
    },
    speed,
    changeSpeed: (s: SpeedMode) => {
      setSpeed(s);
      try {
        window.localStorage.setItem("adept.speed", s);
      } catch {
        // The choice holds until the window is closed.
      }
    },
    mode,
    setMode,
    agreePlanFirst,
    setAgreePlanFirst,
    permissionMode: composerMode(composerPermission),
    permissionCeiling: composerCeiling(composerPermission),
    choosePermission: (p: PermissionMode) => setComposerPermission(prev => withChoice(prev, p)),
    applySettings: (cfg: HostConfig) => setComposerPermission(prev => withSettings(prev, cfg)),
    hostLost: () => setComposerPermission(withoutHost),
    prompt,
    setPrompt,
    clearDraft,
    stashDraft: () => {
      const pid = openProjectId();
      if (!pid || !prompt.trim()) return;
      useAppStore.getState().stashDraft(pid, prompt);
      setPrompt("");
    },
    restoreDraft: (idx: number) => {
      const pid = openProjectId();
      if (!pid) return;
      const d = useAppStore.getState().popDraft(pid, idx);
      if (d) setPrompt(d);
    },
  };
}
