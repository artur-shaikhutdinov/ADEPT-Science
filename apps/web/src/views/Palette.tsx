import { useShallow } from "zustand/react/shallow";
import { CommandPalette, type PaletteAction } from "../components/CommandPalette.tsx";
import type { Preferences } from "../hooks/usePreferences.ts";
import { chatTitle } from "../lib/chatTitle.ts";
import { quiet } from "../lib/dispatcher.ts";
import { formatProjectDisplayName } from "../lib/projectDisplay.ts";
import type { WindowCommands } from "../lib/windowCommands.ts";
import { openData, openProjectId, shownResults, useProjectData } from "../store/projectData.ts";
import { useProjectList } from "../store/projectList.ts";
import { readFile } from "../store/projectQueries.ts";
import { useTransferStore } from "../store/transfer.ts";
import { useAppStore } from "../store/useAppStore.ts";

const { setDrawerOpen, setInspectorTab, setPaletteOpen, setRightRailOpen, setViewMode } = useAppStore.getState();

type Props = { commands: WindowCommands; preferences: Preferences; openImport: () => void };

/** The command palette: what the user can do, and everything in the project to go to. */
export function Palette({ commands, preferences, openImport }: Props) {
  const { dispatch, navigation, t } = commands;
  const { locale, setLocale, theme, toggleTheme } = preferences;
  const open = useAppStore(s => s.paletteOpen);
  const projects = useProjectList(s => s.projects);
  const { files } = useProjectData(openData);
  const { summary } = useProjectData(useShallow(shownResults));
  const activeProjectId = useProjectData(s => s.activeProjectId);
  const projectThreads = useAppStore(s => (activeProjectId ? s.byProject[activeProjectId]?.threads : undefined)) ?? [];

  const actions: PaletteAction[] = [
    {
      id: "import-data",
      group: "commands",
      label: t("common.importData"),
      run: openImport,
    },
    {
      id: "export-project-archive",
      group: "commands",
      label: t("transfer.paletteExport"),
      run: () => useTransferStore.getState().openExport(openProjectId()),
    },
    {
      id: "import-project-archive",
      group: "commands",
      label: t("transfer.paletteImport"),
      run: () => useTransferStore.getState().openImport(null),
    },
    {
      id: "open-settings",
      group: "commands",
      label: t("palette.openSettings"),
      hint: "Ctrl+,",
      run: () => setViewMode("settings"),
    },
    {
      id: "lang-en",
      group: "commands",
      label: t("palette.switchEn"),
      hint: "EN",
      run: () => setLocale("en"),
    },
    {
      id: "lang-ru",
      group: "commands",
      label: t("palette.switchRu"),
      hint: "RU",
      run: () => setLocale("ru"),
    },
    {
      id: "toggle-theme",
      group: "commands",
      label: t("palette.toggleTheme"),
      hint: theme,
      run: toggleTheme,
    },
    {
      id: "toggle-drawer",
      group: "commands",
      label: t("palette.toggleDrawer"),
      hint: "Ctrl+J",
      run: () => setDrawerOpen(v => !v),
    },
    {
      id: "run-osc",
      group: "commands",
      label: t("composer.sampleOscillatorIsolated"),
      run: () => void commands.projects.openOscillator(),
    },
    {
      id: "run-checks",
      group: "commands",
      label: t("center.quickChecks"),
      run: () => void commands.runQuickChecks(),
    },
    {
      id: "tab-diff",
      group: "commands",
      label: t("inspector.tabDiff"),
      run: () => {
        setRightRailOpen(true);
        setInspectorTab("diff");
        void commands.refreshWorkspace();
      },
    },
    {
      id: "tab-graph",
      group: "commands",
      label: t("inspector.tabGraph"),
      run: () => {
        setRightRailOpen(true);
        setInspectorTab("graph");
      },
    },
    ...projects.map(p => ({
      id: `proj-${p.projectId}`,
      group: "projects" as const,
      label: formatProjectDisplayName(t, p.root, projects),
      hint: `seq ${p.sequence}`,
      run: () => void commands.projects.open(p.projectId),
    })),
    ...projectThreads.map(th => ({
      id: `thread-${th.threadId}`,
      group: "threads" as const,
      label: chatTitle(t, th),
      hint: th.triage,
      run: () => {
        const pid = openProjectId();
        if (pid) useAppStore.getState().setActiveThreadId(pid, th.threadId);
      },
    })),
    ...(summary?.attempts ?? []).map(a => ({
      id: `attempt-${a.id}`,
      group: "attempts" as const,
      label: `${a.id}${a.primaryValue != null ? ` · ${Number(a.primaryValue).toFixed(6)} ${a.primaryUnit ?? ""}` : ""}`,
      hint: a.published ? t("inspector.published") : a.freshness || "",
      run: () => void navigation.loadEvidence(summary?.projectId, a.id),
    })),
    ...files
      .filter(f => f.kind === "file")
      .slice(0, 30)
      .map(f => ({
        id: `file-${f.path}`,
        group: "files" as const,
        label: f.path,
        hint: `${f.sizeBytes ?? 0} B`,
        run: () => {
          setRightRailOpen(true);
          setInspectorTab("diff");
          void dispatch(({ client, projectId }) => readFile(client, projectId, f.path), quiet);
        },
      })),
  ];

  return <CommandPalette locale={locale} open={open} actions={actions} onClose={() => setPaletteOpen(false)} />;
}
