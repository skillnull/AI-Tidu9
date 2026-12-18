import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { NativeRequestError } from "../plan.js";
import type { Control, DesktopDriver } from "./recipe.js";

// System bridge declarations stay here so that no platform frameworks load in the Node process.
type SessionRequest =
  | { application: string; mode: "observe"; activate?: boolean }
  | {
      application: string;
      mode: "snapshot";
      activate?: boolean | "running";
      allowBackgroundRead?: boolean;
    }
  | {
      application: string;
      mode: "perform";
      control: Control;
      action: string;
      expectedText?: string;
    };
type Native = object;
type RunningApplication = {
  processIdentifier: number;
  bundleIdentifier: Native;
  activateWithOptions(options: number): boolean;
};
type Point = { x: number; y: number };
type Size = { width: number; height: number };
type Rect = { origin: Point; size: Size };
type Panel = {
  opaque: boolean;
  readonly isVisible: boolean;
  readonly isOnActiveSpace: boolean;
  backgroundColor: Native;
  ignoresMouseEvents: boolean;
  hasShadow: boolean;
  level: number;
  contentView: Native;
  orderFrontRegardless: undefined;
  orderOut(sender: null): void;
};
type Path = {
  moveToPoint(point: Point): void;
  lineToPoint(point: Point): void;
  closePath: undefined;
  fill: undefined;
  stroke: undefined;
  lineWidth: number;
  lineJoinStyle: number;
};
declare const ObjC: {
  import(name: string): void;
  unwrap(value: Native): unknown;
  bindFunction(name: string, types: [string, string[]]): void;
};
declare function Ref(): { 0?: Native };
declare const $: {
  (value: string): { dataUsingEncoding(encoding: number): Native };
  AXIsProcessTrustedWithOptions(options: Native): boolean;
  kAXTrustedCheckOptionPrompt: Native;
  NSDictionary: { dictionaryWithObjectForKey(value: Native, key: Native): Native };
  NSNumber: { numberWithBool(value: boolean): Native };
  AXUIElementCreateApplication(pid: number): Native;
  AXUIElementCopyAttributeValue(
    element: Native,
    name: Native,
    result: ReturnType<typeof Ref>,
  ): number;
  AXUIElementCopyActionNames(element: Native, result: ReturnType<typeof Ref>): number;
  AXUIElementPerformAction(element: Native, action: Native): number;
  AXValueGetValue(value: Native, type: number, output: Native): boolean;
  CFEqual(first: Native, second: Native): boolean;
  NSMutableData: { dataWithLength(length: number): { mutableBytes: Native } };
  NSValue: {
    valueWithBytesObjCType(data: Native, type: string): { pointValue: Point; sizeValue: Size };
  };
  NSWorkspace: {
    sharedWorkspace: {
      openURL(url: Native): boolean;
      URLForApplicationWithBundleIdentifier(identifier: string): Native & { isNil(): boolean };
      frontmostApplication: RunningApplication;
      runningApplications: {
        count: number;
        objectAtIndex(index: number): RunningApplication;
      };
    };
  };
  NSFileHandle: {
    fileHandleWithStandardInput: { readDataToEndOfFile: Native };
    fileHandleWithStandardOutput: { writeData(data: Native): void };
  };
  NSString: { alloc: { initWithDataEncoding(data: Native, encoding: number): Native } };
  NSUTF8StringEncoding: number;
  NSApplication: { sharedApplication: Native };
  NSScreen: { screens: { count: number; objectAtIndex(index: number): { frame: Rect } } };
  NSPanel: {
    alloc: {
      initWithContentRectStyleMaskBackingDefer(
        frame: Rect,
        style: number,
        backing: number,
        defer: boolean,
      ): Panel;
    };
  };
  NSWindowStyleMaskNonactivatingPanel: number;
  NSBackingStoreBuffered: number;
  NSStatusWindowLevel: number;
  NSColor: {
    clearColor: Native;
    whiteColor: { setStroke: undefined };
    colorWithWhiteAlpha(white: number, alpha: number): { setFill: undefined; setStroke: undefined };
  };
  NSImage: {
    alloc: { initWithSize(size: Size): { lockFocus: undefined; unlockFocus: undefined } };
  };
  NSImageView: { alloc: { initWithFrame(frame: Rect): { image: Native } } };
  NSBezierPath: { bezierPath: Path };
  NSMakePoint(left: number, top: number): Point;
  NSMakeSize(width: number, height: number): Size;
  NSMakeRect(left: number, top: number, width: number, height: number): Rect;
  NSRunLoop: { currentRunLoop: { runUntilDate(date: Native): void } };
  NSDate: { dateWithTimeIntervalSinceNow(seconds: number): Native };
};

/** This fixed TypeScript function is compiled once and run by the system JavaScript bridge.
 * All request data travels on stdin, never in source, process arguments or the environment. */
function desktopSession() {
  ObjC.import("AppKit");
  ObjC.import("ApplicationServices");
  // Use object references consistently for toll-free bridged values and arrays.
  ObjC.bindFunction("AXUIElementCreateApplication", ["id", ["int"]]);
  ObjC.bindFunction("AXIsProcessTrustedWithOptions", ["bool", ["id"]]);
  ObjC.bindFunction("AXUIElementCopyAttributeValue", ["int", ["id", "id", "id*"]]);
  ObjC.bindFunction("AXUIElementCopyActionNames", ["int", ["id", "id*"]]);
  ObjC.bindFunction("AXUIElementPerformAction", ["int", ["id", "id"]]);
  ObjC.bindFunction("AXValueGetValue", ["bool", ["id", "int", "pointer"]]);
  ObjC.bindFunction("CFEqual", ["bool", ["id", "id"]]);
  const send = (message: object) =>
    $.NSFileHandle.fileHandleWithStandardOutput.writeData(
      $(`${JSON.stringify(message)}\n`).dataUsingEncoding($.NSUTF8StringEncoding),
    );
  const read = (element: Native, name: string) => {
    const output = Ref();
    if ($.AXUIElementCopyAttributeValue(element, $(name), output) === 0) return output[0];
  };
  const attribute = (element: Native, name: string) => {
    const value = read(element, name);
    if (value) return ObjC.unwrap(value);
  };
  const text = (element: Native, name: string) => {
    const value = attribute(element, name);
    return typeof value === "string" ? value.trim() : "";
  };
  const wait = (ms: number) =>
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(ms / 1000));
  const frame = (element: Native) => {
    const position = read(element, "AXPosition");
    const size = read(element, "AXSize");
    const originBuffer = $.NSMutableData.dataWithLength(16);
    const sizeBuffer = $.NSMutableData.dataWithLength(16);
    if (
      !position ||
      !size ||
      !$.AXValueGetValue(position, 1, originBuffer.mutableBytes) ||
      !$.AXValueGetValue(size, 2, sizeBuffer.mutableBytes)
    )
      throw new Error("geometry");
    const origin = $.NSValue.valueWithBytesObjCType(
      originBuffer.mutableBytes,
      "{CGPoint=dd}",
    ).pointValue;
    const extent = $.NSValue.valueWithBytesObjCType(
      sizeBuffer.mutableBytes,
      "{CGSize=dd}",
    ).sizeValue;
    if (
      ![origin.x, origin.y, extent.width, extent.height].every(Number.isFinite) ||
      extent.width <= 0 ||
      extent.height <= 0
    )
      throw new Error("geometry");
    return { origin, size: extent };
  };
  function arrow(rect: Rect) {
    const screens = $.NSScreen.screens;
    const bottom =
      screens.objectAtIndex(0).frame.size.height - rect.origin.y - rect.size.height / 2;
    const center = rect.origin.x + rect.size.width / 2;
    let screen: Rect | undefined;
    for (let index = 0; index < screens.count; index++) {
      const current = screens.objectAtIndex(index).frame;
      if (
        center >= current.origin.x &&
        center < current.origin.x + current.size.width &&
        bottom >= current.origin.y &&
        bottom < current.origin.y + current.size.height
      )
        screen = current;
    }
    if (!screen) throw new Error("geometry");
    // AppKit uses points. Keep the pointer compact even on high-density screens.
    const tipX = center - Math.min(4, rect.size.width / 4);
    const tipY = bottom + Math.min(4, rect.size.height / 4);
    const left = tipX - 6;
    const base = tipY - 20;
    if (tipX + 15 > screen.origin.x + screen.size.width || tipY - 14 < screen.origin.y)
      throw new Error("geometry");
    const panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer(
      $.NSMakeRect(left, base, 26, 26),
      $.NSWindowStyleMaskNonactivatingPanel,
      $.NSBackingStoreBuffered,
      false,
    );
    panel.opaque = false;
    panel.hasShadow = true;
    panel.ignoresMouseEvents = true;
    panel.backgroundColor = $.NSColor.clearColor;
    panel.level = $.NSStatusWindowLevel;
    const image = $.NSImage.alloc.initWithSize($.NSMakeSize(26, 26));
    void image.lockFocus;
    const path = $.NSBezierPath.bezierPath;
    path.moveToPoint($.NSMakePoint(6, 20));
    path.lineToPoint($.NSMakePoint(20, 17));
    path.lineToPoint($.NSMakePoint(14, 13));
    path.lineToPoint($.NSMakePoint(11, 7));
    void path.closePath;
    path.lineJoinStyle = 1;
    path.lineWidth = 2.4;
    void $.NSColor.colorWithWhiteAlpha(0.12, 0.42).setStroke;
    void path.stroke;
    void $.NSColor.colorWithWhiteAlpha(0.35, 0.97).setFill;
    void path.fill;
    void $.NSColor.colorWithWhiteAlpha(0.98, 0.93).setStroke;
    path.lineWidth = 1.1;
    void path.stroke;
    void image.unlockFocus;
    const view = $.NSImageView.alloc.initWithFrame($.NSMakeRect(0, 0, 26, 26));
    view.image = image;
    panel.contentView = view;
    void panel.orderFrontRegardless;
    return panel;
  }
  try {
    const encoded = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
    const request: SessionRequest = JSON.parse(
      String(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(encoded, $.NSUTF8StringEncoding))),
    );
    // The OS prompts asynchronously only if access is missing. Check on every invocation.
    const options = $.NSDictionary.dictionaryWithObjectForKey(
      $.NSNumber.numberWithBool(true),
      $.kAXTrustedCheckOptionPrompt,
    );
    if (!$.AXIsProcessTrustedWithOptions(options)) throw new Error("accessibility");
    if (request.mode === "perform") void $.NSApplication.sharedApplication;
    const front = () => $.NSWorkspace.sharedWorkspace.frontmostApplication;
    const uniqueProcess = () => {
      const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
      let selected: RunningApplication | undefined;
      for (let index = 0; index < apps.count; index++) {
        const item = apps.objectAtIndex(index);
        if (ObjC.unwrap(item.bundleIdentifier) !== request.application) continue;
        if (selected) throw new Error("application");
        selected = item;
      }
      if (
        !selected ||
        !Number.isInteger(selected.processIdentifier) ||
        selected.processIdentifier <= 0
      )
        throw new Error("application");
      return selected;
    };
    const running =
      request.mode === "snapshot" && request.activate === "running" ? uniqueProcess() : undefined;
    const needsActivation =
      request.mode !== "perform" &&
      (request.activate === true || running !== undefined) &&
      ObjC.unwrap(front().bundleIdentifier) !== request.application;
    if (needsActivation) {
      if (running) {
        // Ask only the existing instance for focus. Never launch or reopen it on refusal.
        if (!running.activateWithOptions(0)) throw new Error("foreground");
      } else {
        const url = $.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier(
          request.application,
        );
        if (!url || url.isNil() || !$.NSWorkspace.sharedWorkspace.openURL(url))
          throw new Error("application");
      }
    }
    if (needsActivation || running) {
      const deadline = Date.now() + 3800;
      // Activation is asynchronous. The request alone cannot prove the intended window is ready.
      while (Date.now() < deadline) {
        const current = front();
        if (
          (!running || current.processIdentifier === running.processIdentifier) &&
          ObjC.unwrap(current.bundleIdentifier) === request.application &&
          read($.AXUIElementCreateApplication(current.processIdentifier), "AXFocusedWindow")
        )
          break;
        wait(40);
      }
    }
    const initial = front();
    if (running && initial.processIdentifier !== running.processIdentifier)
      throw new Error("foreground");
    const inFront = ObjC.unwrap(initial.bundleIdentifier) === request.application;
    // Only public inspection can read a background window. Action preflights stay foreground-only.
    const backgroundRead =
      request.mode === "snapshot" &&
      request.allowBackgroundRead === true &&
      !request.activate &&
      !inFront;
    const background = backgroundRead || (request.mode === "observe" && !request.activate);
    if (!background && !inFront) throw new Error("foreground");
    const pid = background ? uniqueProcess().processIdentifier : initial.processIdentifier;
    const app = $.AXUIElementCreateApplication(pid);
    const currentWindow = () => {
      if (request.mode === "observe")
        return read(app, "AXMainWindow") ?? read(app, "AXFocusedWindow");
      const focus = read(app, "AXFocusedWindow");
      if (!backgroundRead) return focus;
      const main = read(app, "AXMainWindow");
      if (main && focus && !$.CFEqual(main, focus)) throw new Error("window");
      return main ?? focus;
    };
    const window = currentWindow();
    if (!window) throw new Error("window");
    const identifier = text(window, "AXIdentifier");
    const windowId = `${pid}/${identifier}`;
    const expectedText = request.mode === "perform" ? request.expectedText : undefined;
    let occurrences = 0;
    const active = () => {
      // A demonstrator may operate the selected window without taking keyboard focus.
      // Never follow it to a different process or sample a replacement window.
      if ((backgroundRead || running) && uniqueProcess().processIdentifier !== pid)
        throw new Error("application");
      if (!backgroundRead && request.mode !== "observe") {
        const current = front();
        if (
          current.processIdentifier !== pid ||
          ObjC.unwrap(current.bundleIdentifier) !== request.application
        )
          throw new Error("foreground");
      }
      const bound = currentWindow();
      if (!bound || !$.CFEqual(window, bound)) throw new Error("window");
      if (request.mode === "observe") return;
      // Multiple documents can advertise the same window identifier and control names.
      const windows = read(app, "AXWindows") as
        | { count: number; objectAtIndex(index: number): Native }
        | undefined;
      if (!windows?.count) throw new Error("window");
      let found = false;
      for (let index = 0; index < windows.count; index++) {
        const candidate = windows.objectAtIndex(index);
        if (text(candidate, "AXIdentifier") !== identifier) continue;
        if (found || !$.CFEqual(candidate, window)) throw new Error("window");
        found = true;
      }
      if (!found) throw new Error("window");
    };
    function snapshot() {
      active();
      occurrences = 0;
      const result: { control: Control; element: Native }[] = [];
      const pending: Native[] = window ? [window] : [];
      let visited = 0;
      while (pending.length) {
        const element = pending.pop();
        if (!element || ++visited > 1500) throw new Error("complexity");
        const role = text(element, "AXRole");
        // Compare in the bridge only. Never return static text or sample it during observation.
        if (
          role === "AXStaticText" &&
          expectedText &&
          text(element, "AXSubrole") !== "AXSecureTextField" &&
          ![true, 1].includes(attribute(element, "AXHidden") as boolean)
        ) {
          const label = text(element, "AXValue").replace(/^[\u200e\u200f]+|[\u200e\u200f]+$/gu, "");
          if (label === expectedText) occurrences++;
        }
        if (
          [
            "AXTextField",
            "AXTextArea",
            "AXSecureTextField",
            "AXWebArea",
            "AXStaticText",
            "AXComboBox",
          ].includes(role) ||
          text(element, "AXSubrole") === "AXSecureTextField"
        )
          continue;
        const output = Ref();
        if (
          $.AXUIElementCopyActionNames(element, output) === 0 &&
          output[0] &&
          ![false, 0].includes(attribute(element, "AXEnabled") as boolean)
        ) {
          const list = output[0] as { count: number; objectAtIndex(index: number): Native };
          const actions: string[] = [];
          for (let index = 0; index < list.count; index++) {
            const name = ObjC.unwrap(list.objectAtIndex(index));
            if (typeof name === "string" && /^AX[A-Za-z0-9_.:-]{1,125}$/u.test(name))
              actions.push(name);
          }
          if (actions.length) {
            const state = attribute(
              element,
              ["AXRadioButton", "AXCheckBox", "AXSwitch"].includes(role) ? "AXValue" : "AXSelected",
            );
            const selected = [0, 1, true, false].includes(state as number)
              ? Boolean(state)
              : undefined;
            const name = text(element, "AXTitle") || text(element, "AXDescription");
            const identifier = text(element, "AXIdentifier");
            if (
              name &&
              name.length <= 128 &&
              identifier.length <= 256 &&
              !Array.from(name + identifier).some(
                (character) => character < " " || character === "\u007f",
              ) &&
              /^AX[A-Za-z0-9]+$/u.test(role) &&
              (request.mode !== "observe" || selected !== undefined)
            ) {
              result.push({
                control: {
                  role,
                  name,
                  identifier,
                  selected,
                  actions,
                  window: windowId,
                },
                element,
              });
            }
          }
        }
        {
          const children = read(element, "AXChildren") as
            | { count: number; objectAtIndex(index: number): Native }
            | undefined;
          if (!children) continue;
          if (children.count > 1500) throw new Error("complexity");
          for (let index = 0; index < children.count; index++)
            pending.push(children.objectAtIndex(index));
        }
      }
      active();
      return result;
    }
    if (request.mode === "snapshot") {
      send({ controls: snapshot().map(({ control }) => control) });
    } else if (request.mode === "observe") {
      let previous = "";
      const deadline = Date.now() + 125_000;
      while (Date.now() < deadline) {
        const controls = snapshot().map(({ control }) => control);
        const value = JSON.stringify(controls);
        if (previous !== value) send({ controls });
        previous = value;
        wait(100);
      }
    } else {
      const { control: expected, action } = request;
      const find = () => {
        const matches = snapshot().filter(
          ({ control }) =>
            control.role === expected.role &&
            control.identifier === expected.identifier &&
            control.name === expected.name,
        );
        const item = matches[0];
        if (occurrences !== 0) throw new Error("precondition");
        if (
          matches.length !== 1 ||
          !item ||
          item.control.window !== expected.window ||
          item.control.selected !== expected.selected ||
          !item.control.actions.includes(action)
        )
          throw new Error("locator");
        return item.element;
      };
      const match = find();
      const bounds = frame(match);
      const panel = arrow(bounds);
      try {
        const end = Date.now() + 1400;
        while (Date.now() < end) {
          wait(50);
          active();
          if (JSON.stringify(frame(match)) !== JSON.stringify(bounds)) throw new Error("geometry");
        }
        const target = find();
        if (!panel.isVisible || !panel.isOnActiveSpace) throw new Error("pointer");
        if (!$.CFEqual(target, match) || JSON.stringify(frame(target)) !== JSON.stringify(bounds))
          throw new Error("locator");
        active();
        if ($.AXUIElementPerformAction(target, $(action)) !== 0) throw new Error("press");
      } finally {
        panel.orderOut(null);
      }
      // A successful native dispatch does not by itself prove the user's task is complete.
      const deadline = Date.now() + 1200;
      let controls: Control[];
      do {
        wait(50);
        controls = snapshot().map(({ control }) => control);
      } while (
        (expectedText
          ? occurrences !== 1
          : expected.selected !== undefined &&
            controls.some(
              (item) =>
                item.name === expected.name &&
                item.identifier === expected.identifier &&
                item.role === expected.role &&
                item.selected === expected.selected,
            )) &&
        Date.now() < deadline
      );
      send({ controls, matchedText: expectedText ? occurrences === 1 : undefined });
    }
  } catch (error) {
    send({ failure: error instanceof Error ? error.message : "bridge" });
  }
}

const failures = new Map([
  ["application", "The authorized application could not be resolved."],
  ["accessibility", "The desktop observer needs Accessibility permission."],
  ["foreground", "The authorized application must stay in front."],
  ["window", "The selected application window is unavailable."],
  ["geometry", "The control has no stable on-screen bounds."],
  ["pointer", "The pointer is not visible on the current desktop."],
  ["locator", "The control is unavailable or ambiguous."],
  ["precondition", "Restore the demonstrated starting state first."],
  ["postcondition", "The expected control state was not observed."],
]);

function runSession(
  request: SessionRequest,
  observer?: { sample: (controls: Control[]) => void; fail: (error: Error) => void },
) {
  return new Promise<{ stop: () => void; controls: Control[]; matchedText?: boolean }>(
    (resolve, reject) => {
      if (process.platform !== "darwin")
        return reject(new NativeRequestError(503, "Desktop driver unavailable."));
      const child = spawn(
        "/usr/bin/osascript",
        ["-l", "JavaScript", "-e", `(${desktopSession.toString()})()`],
        {
          env: { PATH: "/usr/bin:/bin" },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: observer ? 130_000 : 10_500,
        },
      );
      let ready = false;
      let result: Control[] | undefined;
      let matchedText: boolean | undefined;
      let stopped = false;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        child.kill();
      };
      const fail = (reason?: string) => {
        if (stopped) return;
        stop();
        // Only emit fixed categories. Native errors may contain text from the user's app.
        const category = reason && failures.has(reason) ? reason : "bridge";
        process.stderr.write(`ANPA desktop ${request.mode} failed (${category}).\n`);
        const error = new NativeRequestError(
          reason === "accessibility" ? 403 : 422,
          (reason && failures.get(reason)) || "Desktop observation or replay interrupted.",
        );
        if (ready) observer?.fail(error);
        else reject(error);
      };
      child.once("error", () => fail());
      child.stdin.on("error", () => fail());
      createInterface({ input: child.stdout }).on("line", (line) => {
        if (stopped) return;
        try {
          const message = JSON.parse(line);
          if (message.failure) return fail(message.failure);
          if (observer && Array.isArray(message.controls)) {
            observer.sample(message.controls);
            ready = true;
            resolve({ stop, controls: message.controls });
          } else if (!observer && Array.isArray(message.controls)) {
            result = message.controls;
            matchedText = message.matchedText === true;
          } else fail();
        } catch {
          fail();
        }
      });
      child.once("close", (code) => {
        if (!observer && result && code === 0) resolve({ stop, controls: result, matchedText });
        else fail();
      });
      child.stdin.end(JSON.stringify(request));
    },
  );
}

export const macDesktop: DesktopDriver = {
  async observe(application, sample, fail, activate) {
    return (await runSession({ application, mode: "observe", activate }, { sample, fail })).stop;
  },
  async snapshot(application, activate, allowBackgroundRead) {
    return (await runSession({ application, mode: "snapshot", activate, allowBackgroundRead }))
      .controls;
  },
  async perform(application, control, action, expectedText) {
    const { controls, matchedText } = await runSession({
      application,
      mode: "perform",
      control,
      action,
      expectedText,
    });
    return { controls, matchedText };
  },
};
