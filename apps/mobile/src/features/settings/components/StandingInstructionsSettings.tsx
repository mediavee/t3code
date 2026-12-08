import { useGT } from "gt-react-native";
import { View } from "react-native";

import {
  STANDING_INSTRUCTIONS_MAX_LENGTH,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { SettingsSection } from "./SettingsSection";
import { useStandingInstructionsDraft } from "./useStandingInstructionsDraft";

export function StandingInstructionsSettings(props: {
  /** Null when the selected targets differ. */
  readonly value: string | null;
  readonly disabled: boolean;
  readonly footer?: string | undefined;
  readonly onChange: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  const draft = useStandingInstructionsDraft(props);
  return (
    <SettingsSection title={gt`Agents`} footer={props.footer}>
      <View className="gap-2 px-4 py-3">
        <Text className="text-sm text-foreground-muted">
          {gt`Given to every agent in this scope, on every provider, including the agents they start.`}
        </Text>
        <AppTextInput
          key={props.value}
          accessibilityLabel={gt`Standing instructions`}
          onChangeText={draft.edit}
          defaultValue={props.value ?? ""}
          placeholder={
            props.value === null
              ? gt`Mixed. Enter instructions to apply to all selected targets.`
              : gt`Merge and deploy when checks pass. Ask before restarting shared services.`
          }
          editable={!props.disabled}
          maxLength={STANDING_INSTRUCTIONS_MAX_LENGTH}
          multiline
          autoCapitalize="sentences"
          className="min-h-32 rounded-xl px-3 py-2 text-base text-foreground"
          onEndEditing={draft.save}
        />
      </View>
    </SettingsSection>
  );
}
