import { digest, inputRecord, NativeRequestError } from "../plan.js";

type Locator = {
  /** Accessibility role supplied by the target. */
  role: string;
  /** Control label, never the contents of a text field. */
  name: string;
  /** Semantic identifier supplied by the target, if available. */
  identifier: string;
};

export type Control = Locator & {
  /** Selection is absent for momentary actions. */
  selected?: boolean;
  /** Native actions advertised by this control, not inferred from its role. */
  actions: string[];
  /** Ephemeral window identity, not retained in demonstration evidence. */
  window?: string;
};

export type Example = {
  /** App in which to verify the provider independently. */
  application: string;
  /** One state transition used only for the verification challenge. */
  control: Locator;
  /** Expected observed outcome. */
  selected: boolean;
  /** Advertised action to test against that outcome. */
  action: string;
};

export type DesktopScope = {
  /** Exact set of applications the reviewer is authorizing. */
  applications: string[];
  /** Upper bound on runtime discovery. */
  actions: string[];
};

export type DesktopEvidence = DesktopScope & {
  /** Driver contract version bound to the approval. */
  version: 1;
  /** An example is never used to choose the target of an ordinary execution. */
  example: Example;
};

export type DesktopDriver = {
  /** Returns the stop function after sampling the authorized window. */
  observe(
    application: string,
    sample: (controls: Control[]) => void,
    fail: (error: Error) => void,
    activate?: boolean,
  ): Promise<() => void>;
  /** Read current controls and actions. Only standalone reads may use a background window. */
  snapshot(
    application: string,
    activate?: boolean | "running",
    allowBackgroundRead?: boolean,
  ): Promise<Control[]>;
  /** Resolve a current control again, mark it, invoke the action once, and read back state. */
  perform(
    application: string,
    control: Control,
    action: string,
    expectedText?: string,
  ): Promise<{
    /** Fresh controls from the original window after the action. */
    controls: Control[];
    /** Only true for a newly visible, unique match of the requested non-sensitive label. */
    matchedText?: boolean;
  }>;
};

const invalid = () =>
  new NativeRequestError(422, "A unique, observable desktop control is required.");
export const capability = "desktop.control";
export function applicationId(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/u.test(value) ||
    value.length > 255
  )
    throw new NativeRequestError(400, "Expected an application bundle identifier.");
  return value;
}

export function actionName(value: unknown) {
  if (typeof value !== "string" || !/^AX[A-Za-z0-9_.:-]{1,125}$/u.test(value)) throw invalid();
  return value;
}

export function locator(value: unknown) {
  const { role, name, identifier } = inputRecord(value);
  if (
    typeof role !== "string" ||
    !/^AX[A-Za-z0-9]+$/u.test(role) ||
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 128 ||
    typeof identifier !== "string" ||
    identifier.length > 256 ||
    Array.from(name + identifier).some((character) => character < " " || character === "\u007f")
  )
    throw invalid();
  return { role, name, identifier };
}

export const controlKey = (control: Locator) => JSON.stringify(locator(control));

export function uniqueControls(controls: Control[]) {
  const index = new Map<string, Control | undefined>();
  for (const control of controls) {
    const id = controlKey(control);
    if (
      !Array.isArray(control.actions) ||
      (control.selected !== undefined && typeof control.selected !== "boolean")
    )
      throw invalid();
    index.set(id, index.has(id) ? undefined : control);
  }
  return index;
}

export function evidenceDigest(evidence: DesktopEvidence) {
  return digest(JSON.stringify(evidence));
}

/** Infer a verification challenge from a clear change. No event sequence is kept. */
export class Demonstration {
  private readonly application: string;
  private previous?: ReturnType<typeof uniqueControls>;
  private example?: Example;
  constructor(application: string) {
    this.application = applicationId(application);
  }

  sample(controls: Control[]) {
    if (this.example) return;
    const current = uniqueControls(controls);
    const changed: Example[] = [];
    for (const [id, item] of current) {
      const before = this.previous?.get(id);
      if (!item || !before || item.selected === undefined || before.selected !== !item.selected)
        continue;
      if (!before.actions.includes("AXPress")) throw invalid();
      changed.push({
        application: this.application,
        control: locator(item),
        selected: item.selected,
        action: "AXPress",
      });
    }
    if (changed.length) {
      const selected = changed.filter((item) => item.selected);
      const example =
        changed.length === 1
          ? changed[0]
          : changed.length === 2 &&
              selected.length === 1 &&
              changed.every(({ control }) => control.role === "AXRadioButton")
            ? selected[0]
            : undefined;
      if (!example || (example.control.role === "AXRadioButton" && !example.selected))
        throw invalid();
      this.example = example;
    }
    this.previous = current;
  }

  finish(): Example {
    if (!this.example) throw invalid();
    return structuredClone(this.example);
  }
}
