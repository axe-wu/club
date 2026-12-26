import {
  pastedSecretNameProblem,
  pastedSecretValueValid,
} from "@t3tools/client-runtime/secret-request";
import { PASTED_SECRET_MAX_LENGTH } from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import { T, useGT } from "gt-react";
import { useId, useRef, useState } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { composerFloatingLayerProps } from "./composerEventScope";
import { SecretValueInput } from "./SecretRequestCard";

export function ComposerSecretDialog({
  names,
  onAdd,
  onClose,
}: {
  readonly names: readonly string[];
  readonly onAdd: (name: string, value: Redacted.Redacted<string>) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const nameId = useId();
  const valueId = useId();
  const errorId = useId();
  const valueRef = useRef<HTMLInputElement>(null);
  const [hasValue, setHasValue] = useState(false);
  const [error, setError] = useState<"invalid" | "taken" | null>(null);
  let suggestedName = "SECRET";
  for (let index = 2; names.includes(suggestedName); index++) suggestedName = `SECRET_${index}`;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup {...composerFloatingLayerProps} className="max-w-sm" initialFocus={valueRef}>
        <DialogHeader>
          <DialogTitle>
            <T>Attach secret</T>
          </DialogTitle>
          <DialogDescription>
            <T>The agent reads it from a temporary file.</T>
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-col"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            const valueInput = valueRef.current;
            if (valueInput === null || !pastedSecretValueValid(valueInput.value)) return;
            const name = String(new FormData(event.currentTarget).get("secret-label") ?? "").trim();
            const problem = pastedSecretNameProblem(name, names, valueInput.value);
            if (problem !== null) {
              setError(problem);
              return;
            }
            const value = Redacted.make(valueInput.value);
            valueInput.value = "";
            onAdd(name, value);
          }}
        >
          <DialogPanel>
            <div className="grid gap-1.5">
              <label className="text-sm font-medium" htmlFor={nameId}>
                <T>Key name</T>
              </label>
              <Input
                id={nameId}
                name="secret-label"
                defaultValue={suggestedName}
                maxLength={64}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                aria-invalid={error !== null || undefined}
                aria-describedby={error !== null ? errorId : undefined}
                onChange={() => setError(null)}
              />
              {error !== null && (
                <p id={errorId} role="alert" className="text-xs text-destructive">
                  {error === "taken"
                    ? gt("This key name is already attached.")
                    : gt(
                        "Use a letter or underscore first, then letters, numbers, or underscores.",
                      )}
                </p>
              )}
            </div>
            <div className="grid gap-1.5">
              <label className="text-sm font-medium" htmlFor={valueId}>
                <T>Secret value</T>
              </label>
              <SecretValueInput
                ref={valueRef}
                id={valueId}
                maxLength={PASTED_SECRET_MAX_LENGTH}
                onChange={(event) => setHasValue(pastedSecretValueValid(event.currentTarget.value))}
              />
            </div>
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button type="button" variant="outline" onClick={onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!hasValue}>
              <T>Attach</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
