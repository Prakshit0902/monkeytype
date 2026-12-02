import { createSignal } from "solid-js";
import { getConfig } from "../../config/store";
import { FunboxProperty, getFunboxObject } from "@monkeytype/funbox";
import { FunboxName } from "@monkeytype/schemas/configs";

const metadata = getFunboxObject();

const [roomFunboxOverride, setRoomFunboxOverrideSignal] = createSignal<
  readonly FunboxName[] | null
>(null);

/**
 * Sets or clears a transient funbox override (e.g., `[]` during competitive
 * room races) without mutating the user's personal Config store.
 */
export function setRoomFunboxOverride(
  funbox: readonly FunboxName[] | null,
): void {
  setRoomFunboxOverrideSignal(funbox === null ? null : [...funbox]);
}

export function getActiveFunboxNames(): readonly FunboxName[] {
  const override = roomFunboxOverride();
  if (override !== null) {
    return override;
  }
  return getConfig.funbox ?? [];
}

export function isFunboxActive(funbox: FunboxName): boolean {
  return getActiveFunboxNames().includes(funbox);
}

export function isFunboxActiveWithProperty(property: FunboxProperty): boolean {
  return getActiveFunboxNames().some((name) =>
    metadata[name]?.properties?.includes(property),
  );
}
