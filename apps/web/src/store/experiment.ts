import { create } from "zustand";
const choices = create<Record<string, string | undefined>>(() => ({}));
export function useExperiment(project: string | null, thread: string | null) {
  const key = JSON.stringify([project, thread]);
  const id = choices(state => state[key]);
  return {
    id,
    select: (value?: string) => {
      if (project && thread) choices.setState({ [key]: value });
    },
  };
}
