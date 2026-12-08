import { useEffect, useEffectEvent } from "react";

import {
  STANDING_INSTRUCTIONS_MAX_LENGTH,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { useSettingsTextDrafts } from "./useSettingsTextDrafts";

/** The standing instructions draft, saved on end editing and when the section unmounts. */
export function useStandingInstructionsDraft(props: {
  /** Null when the selected targets differ. */
  readonly value: string | null;
  readonly onChange: (patch: ServerSettingsPatch) => void;
}) {
  const drafts = useSettingsTextDrafts({ standingInstructions: props.value });
  const save = () => {
    const value = drafts.unsaved("standingInstructions");
    // Save even while disabled; the route queues behind pending writes and checks access.
    if (value !== undefined)
      props.onChange({ standingInstructions: value.slice(0, STANDING_INSTRUCTIONS_MAX_LENGTH) });
  };
  // Save on exit too: Android Back hides the keyboard without ending editing.
  const saveOnExit = useEffectEvent(save);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves an unsent standing instructions draft to server settings when the section unmounts
  useEffect(() => () => saveOnExit(), []);
  return { edit: (text: string) => drafts.edit("standingInstructions", text), save };
}
