import {
  pastedSecretNameProblem,
  pastedSecretValueValid,
  type preparePastedSecretMessage,
} from "@t3tools/client-runtime/secret-request";
import { PASTED_SECRET_MAX_LENGTH } from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { ScrollView, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { KeyboardSheetBody } from "../../components/ui/KeyboardSheetBody";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { Sheet } from "../../components/ui/Sheet";

export interface ComposerSecretSend {
  readonly isCurrent: () => boolean;
  readonly prepare: (
    text: string,
    isCurrent: () => boolean,
  ) => ReturnType<typeof preparePastedSecretMessage>;
}

export function ComposerSecretSheet(props: {
  readonly names: readonly string[];
  readonly onAttach: (name: string, value: Redacted.Redacted<string>) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  let suggestedName = "SECRET";
  for (let index = 2; props.names.includes(suggestedName); index++)
    suggestedName = `SECRET_${index}`;
  const [name, setName] = useState(suggestedName);
  const [secret, setSecret] = useState("");
  const [problem, setProblem] = useState<"invalid" | "taken" | null>(null);
  const attached = useRef(false);

  function attach(value: string) {
    if (attached.current || !pastedSecretValueValid(value)) return;
    const label = name.trim();
    const issue = pastedSecretNameProblem(label, props.names, value);
    setProblem(issue);
    if (issue !== null) return;
    attached.current = true;
    setSecret("");
    props.onAttach(label, Redacted.make(value));
  }

  return (
    <Sheet title={gt("Attach secret")} onClose={props.onClose}>
      <KeyboardSheetBody>
        <ScrollView keyboardShouldPersistTaps="always" contentContainerClassName="gap-3 pb-4">
          <Text className="text-sm text-foreground-muted">
            {gt("The agent reads it from a temporary file.")}
          </Text>
          <TextInput
            accessibilityLabel={gt("Key name")}
            placeholder={gt("Key name")}
            value={name}
            maxLength={64}
            autoCorrect={false}
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            onChangeText={(next) => {
              setName(next);
              setProblem(null);
            }}
          />
          {/* A label next to a secure field otherwise triggers iOS password saving. */}
          <SecretTextInput
            textContentType="oneTimeCode"
            accessibilityLabel={gt("Secret value")}
            placeholder={gt("Secret value")}
            value={secret}
            onChangeText={(next) => {
              setSecret(next.slice(0, PASTED_SECRET_MAX_LENGTH + 1));
              setProblem(null);
            }}
            editable
            onSubmitEditing={attach}
          />
          {secret.length > PASTED_SECRET_MAX_LENGTH ? (
            <Text accessibilityRole="alert" className="text-sm text-danger">
              {gt("The secret is too long.")}
            </Text>
          ) : null}
          {problem !== null ? (
            <Text accessibilityRole="alert" className="text-sm text-danger">
              {problem === "taken"
                ? gt("This key name is already attached.")
                : gt("Use letters, numbers, or underscores. Start with a letter or underscore.")}
            </Text>
          ) : null}
          <View className="flex-row justify-end gap-2">
            <Button tone="secondary" label={gt("Cancel")} onPress={props.onClose} />
            <Button
              tone="primary"
              label={gt("Attach")}
              disabled={!pastedSecretValueValid(secret)}
              onPress={() => attach(secret)}
            />
          </View>
        </ScrollView>
      </KeyboardSheetBody>
    </Sheet>
  );
}
