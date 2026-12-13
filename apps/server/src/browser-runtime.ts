import {
  BROWSER_EXEC_VALUE_PREVIEW_CHARS,
  browserStepFailureSchema,
  MAX_IMAGE_BYTES,
  MAX_MESSAGE_BYTES,
  type BrowserStepFailure,
} from "@abridge/protocol";
import { randomBytes } from "node:crypto";
import { setImmediate as yieldToHost, setTimeout as sleep } from "node:timers/promises";
import {
  getQuickJS,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from "quickjs-emscripten";
import { browserSdkSource } from "./browser-sdk.js";
import { BridgeError, object, type JsonObject } from "./types.js";

type Image = { image_base64: string; mime_type: string };
type BrowserCall = (method: string, args: JsonObject) => Promise<unknown>;
const MAX_BYTES = 1024 * 1024;
const MAX_STEPS = 1000;
// Running snapshots only. The terminal result still keeps its own log buffer.
const LIVE_LOG_LINES = 8;
const LIVE_LOG_CHARS = 800;
const METHODS = new Set(["open", "observe", "read", "wait", "evaluate", "locate_act", "sleep", "api"]);

export class BrowserStepError extends Error {
  readonly failure: BrowserStepFailure;
  constructor(
    failure: BrowserStepFailure,
    readonly canContinue = false,
  ) {
    super(failure.error.message);
    this.failure = browserStepFailureSchema.parse(failure);
  }
}

export class BrowserRuntimeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly result: JsonObject,
    readonly status: "refused" | "failed" | "outcome_unknown" | "cancelled" = "failed",
  ) {
    super(message.slice(0, 2000));
  }
}

/** One context per session. A saved function always sees the current invocation's host bindings. */
class SessionContext {
  readonly vm: QuickJSContext;
  active?: Invocation;
  cpuDeadline = Date.now() + 250;
  interrupted = false;

  constructor(quickJS: QuickJSWASMModule) {
    const runtime = quickJS.newRuntime();
    runtime.setMemoryLimit(16 * MAX_BYTES);
    runtime.setMaxStackSize(512 * 1024);
    runtime.setInterruptHandler(() => {
      this.interrupted = Date.now() >= this.cpuDeadline || !!this.active?.signal.aborted;
      return this.interrupted;
    });
    const vm = runtime.newContext();
    this.vm = vm;
    // quickjs-emscripten 0.32.0 can lose its context pointer when WASM memory grows in
    // executePendingJobs. Its fallback then creates an unowned context and aborts on teardown.
    // This runtime has exactly one context, including for all promise jobs.
    runtime.newContext = () => vm;
    try {
      for (const name of ["__rpc", "__log", "__display"] as const) {
        const fn = vm.newFunction(name, (arg) => {
          if (!this.active || !arg || vm.typeof(arg) !== "string") throw new Error("Invalid host call");
          const text = vm.getString(arg);
          if (name === "__rpc") return this.active.request(text);
          if (name === "__display") this.active.display(text);
          else this.active.log(text);
        });
        vm.setProp(vm.global, name, fn);
        fn.dispose();
      }
      vm.unwrapResult(
        vm.evalCode(
          `
        (() => {
          const invoke = async (method, args = {}) => JSON.parse(await __rpc(JSON.stringify({method,args})));
          const log = (...items) => __log(items.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" "));
          Object.defineProperties(globalThis, {
            state: { value: {}, enumerable: true },
            console: { value: Object.freeze({log,info:log,warn:log,error:log}) }
          });
          ${browserSdkSource}
        })()
      `,
          "browser-sdk.js",
        ),
      ).dispose();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  dispose(): void {
    this.vm.dispose();
    this.vm.runtime.dispose();
  }
}

/** All asynchronous work and output belong to this invocation, including requests from saved helpers. */
class Invocation {
  private readonly vm: QuickJSContext;
  private readonly pending = new Set<QuickJSDeferredPromise>();
  private readonly failures = new Map<QuickJSHandle, BrowserStepFailure>();
  private readonly output: string[] = [];
  private readonly images: Image[] = [];
  private readonly screenshots = new Map<string, Image>();
  private screenshotBytes = 0;
  private imageBytes = 0;
  private outputChars = 0;
  private outputTruncated = false;
  private attempts = 0;
  private steps = 0;
  private inFlight = false;
  private fatal?: Error;
  private queue = Promise.resolve();
  private wake = Promise.withResolvers<void>();

  constructor(
    private readonly context: SessionContext,
    readonly signal: AbortSignal,
    private readonly call: BrowserCall,
    private readonly currentStep?: () => BrowserStepFailure | undefined,
  ) {
    this.vm = context.vm;
  }

  log(text: string): void {
    const available = this.output.length < 100 ? 12000 - this.outputChars : 0;
    if (text.length > available || !available) this.outputTruncated = true;
    if (!available) return;
    this.output.push(text.slice(0, available));
    this.outputChars += Math.min(available, text.length);
  }

  /** Newest console lines for a running snapshot. Counts code points, so a cut never splits an emoji. */
  recentLogs(): { lines: string[]; truncated: boolean } {
    const lines: string[] = [];
    let used = 0;
    for (let index = this.output.length - 1; index >= 0 && lines.length < LIVE_LOG_LINES; index--) {
      const room = LIVE_LOG_CHARS - used;
      if (room < 1) break;
      const line = this.output[index]!;
      const points = [...line];
      const take = Math.min(points.length, room);
      lines.push(take === points.length ? line : points.slice(0, take).join(""));
      used += take;
      if (take < points.length) break;
    }
    lines.reverse();
    const offset = this.output.length - lines.length;
    return {
      lines,
      truncated:
        this.outputTruncated ||
        offset > 0 ||
        lines.some((line, index) => line !== this.output[offset + index]),
    };
  }

  // Base64 and its JSON copies can exceed the guest heap. Expose a turn-local reference instead.
  private capture(value: unknown): unknown {
    if (!object(value)) return value;
    if (object(value.observation) && typeof value.observation.image_base64 === "string")
      return { ...value, observation: this.capture(value.observation) };
    if (typeof value.image_base64 !== "string") return value;
    const { image_base64, ...metadata } = value;
    this.screenshotBytes += Buffer.byteLength(image_base64, "base64");
    if (this.screenshotBytes > MAX_MESSAGE_BYTES) throw new Error("Screenshot budget exhausted");
    const image_id = "img_" + randomBytes(6).toString("base64url");
    this.screenshots.set(image_id, {
      image_base64,
      mime_type: typeof value.mime_type === "string" ? value.mime_type : "image/png",
    });
    return { ...metadata, image_id };
  }

  display(text: string): void {
    const input: unknown = JSON.parse(text);
    const image =
      object(input) && typeof input.image_id === "string" ? this.screenshots.get(input.image_id) : input;
    if (
      !object(image) ||
      typeof image.image_base64 !== "string" ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(image.image_base64)
    )
      throw new Error("display requires a screenshot from this execution");
    const bytes = Buffer.byteLength(image.image_base64, "base64");
    if (this.images.length >= 100 || this.imageBytes + bytes > MAX_IMAGE_BYTES)
      throw new Error("Displayed images exceed the image budget");
    this.imageBytes += bytes;
    this.images.push({
      image_base64: image.image_base64,
      mime_type: typeof image.mime_type === "string" ? image.mime_type : "image/png",
    });
  }

  request(text: string): QuickJSHandle {
    if (Buffer.byteLength(text) > MAX_BYTES) throw new Error("Browser request exceeds one MiB");
    const request: unknown = JSON.parse(text);
    if (
      !object(request) ||
      typeof request.method !== "string" ||
      !METHODS.has(request.method) ||
      !object(request.args)
    )
      throw new Error("Invalid browser call. Use help() for methods and pass an options object.");
    const { method, args } = request;
    if (method === "api" && args.method === "reset")
      throw new Error("Only the host can reset a browser session");
    if (++this.attempts > MAX_STEPS) throw new Error("Browser execution exceeds 1000 steps");
    const deferred = this.vm.newPromise();
    this.pending.add(deferred);
    // Defer dispatch until the guest yields. A synchronous return must not start an unawaited action.
    this.queue = this.queue.then(async () => {
      if (this.stopped) return;
      try {
        let value: unknown;
        if (method === "sleep") {
          const ms = args.ms;
          if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 0 || ms > 10000)
            throw new Error("page.sleep requires an integer from 0 to 10000 milliseconds");
          await sleep(ms, undefined, { signal: this.signal });
        } else {
          this.inFlight = true;
          try {
            value = await this.call(method, args);
            this.steps++;
          } catch (error) {
            if (
              !(error instanceof BrowserStepError) ||
              (error.failure.status === "outcome_unknown" && !error.canContinue) ||
              error.failure.status === "cancelled" ||
              /^(session_|device_|unauthorized$|forbidden$|capability_unavailable$|operation_cancelled$|revoked$)/.test(
                error.failure.error.code,
              )
            )
              this.fatal = error instanceof Error ? error : new Error(String(error));
            throw error;
          } finally {
            this.inFlight = false;
          }
        }
        if (this.stopped) return;
        const json = JSON.stringify(this.capture(value) ?? null);
        if (Buffer.byteLength(json) > MAX_BYTES) throw new Error("Browser result exceeds the RPC budget");
        const handle = this.vm.newString(json);
        deferred.resolve(handle);
        handle.dispose();
      } catch (error) {
        if (this.stopped) return;
        const handle = this.vm.newError(error instanceof Error ? error.message : String(error));
        if (error instanceof BrowserStepError) {
          const {
            operation_id,
            status,
            method,
            error: { code, cause },
          } = error.failure;
          for (const [key, value] of Object.entries({ operation_id, status, method, code })) {
            const field = this.vm.newString(value);
            this.vm.setProp(handle, key, field);
            field.dispose();
          }
          if (cause) {
            const diagnostic = this.vm.newObject();
            for (const [key, value] of Object.entries(cause)) {
              const field = this.vm.newString(value);
              this.vm.setProp(diagnostic, key, field);
              field.dispose();
            }
            this.vm.setProp(handle, "cause", diagnostic);
            diagnostic.dispose();
          }
          // Only the uncaught guest error itself can supply a step receipt. A later throw is unrelated.
          this.failures.set(handle, error.failure);
        }
        deferred.reject(handle);
        if (!this.failures.has(handle)) handle.dispose();
      } finally {
        if (!this.stopped) this.pending.delete(deferred);
        this.wake.resolve();
      }
    });
    return deferred.handle;
  }

  private get stopped(): boolean {
    return this.context.active !== this || this.signal.aborted || !!this.fatal;
  }

  private result(): JsonObject {
    return {
      output: this.output,
      ...(this.outputTruncated ? { output_truncated: true } : {}),
      ...(this.images.length ? { images: this.images } : {}),
      steps_completed: this.steps,
    };
  }

  async execute(code: string): Promise<JsonObject> {
    const { vm, context } = this;
    let root: QuickJSHandle | undefined;
    let exhausted = false;
    const abort = () => this.wake.resolve();
    this.signal.addEventListener("abort", abort, { once: true });
    context.active = this;
    try {
      context.cpuDeadline = Date.now() + 250;
      root = vm.unwrapResult(
        vm.evalCode(
          // One extra character distinguishes a full result from a preview without copying large strings to Node.
          `(async () => {
            const value = await (async () => {${code}\n})();
            return (JSON.stringify(value) ?? "null").slice(0, ${BROWSER_EXEC_VALUE_PREVIEW_CHARS + 1});
          })()`,
          "browser-exec.js",
        ),
      );
      for (;;) {
        if (this.fatal) throw this.fatal;
        if (this.signal.aborted) throw this.signal.reason;
        context.cpuDeadline = Date.now() + 250;
        const jobs = vm.runtime.executePendingJobs(100);
        if (jobs.error) {
          const message = vm.dump(jobs.error) as { message?: string };
          jobs.error.dispose();
          throw new Error(message?.message ?? "Browser code interrupted");
        }
        const settled = vm.getPromiseState(root);
        if (settled.type === "rejected") {
          try {
            for (const [handle, failure] of this.failures)
              if (vm.eq(settled.error, handle)) throw new BrowserStepError(failure);
            const error = vm.dump(settled.error) as { name?: string; message?: string } | string;
            if (
              typeof error === "object" &&
              error?.name === "ReferenceError" &&
              /^'(fetch|document|window)' is not defined$/.test(error.message ?? "")
            )
              throw new Error(
                error.message +
                  " in QuickJS. Run web APIs inside await page.evaluate(fn, arg) and pass data through arg.",
              );
            if (
              typeof error === "object" &&
              error?.name === "ReferenceError" &&
              error.message === "'setTimeout' is not defined"
            )
              throw new Error(
                "setTimeout is unavailable in QuickJS. Use await page.wait({selector: '#ready'}) for a condition or await page.sleep(ms) for a delay (0–10000 integer milliseconds).",
              );
            exhausted =
              typeof error === "object" &&
              error?.name === "InternalError" &&
              error.message === "out of memory";
            const failed = typeof error === "string" ? error : (error?.message ?? "Browser code failed");
            // QuickJS omits the callee name. Keep that text and point at help().
            const hinted =
              typeof error === "object" && error?.name === "TypeError" && failed === "not a function"
                ? failed + " Look up with help()."
                : failed;
            throw new Error(hinted);
          } finally {
            settled.error.dispose();
          }
        }
        if (settled.type === "fulfilled") {
          const json = vm.getString(settled.value);
          settled.value.dispose();
          if (this.pending.size || vm.runtime.hasPendingJob())
            throw new Error("Await every browser operation before returning");
          return {
            ...this.result(),
            ...(json.length <= BROWSER_EXEC_VALUE_PREVIEW_CHARS
              ? { value: JSON.parse(json) as unknown }
              : {
                  value: null,
                  value_truncated: true,
                  value_preview: json.slice(0, BROWSER_EXEC_VALUE_PREVIEW_CHARS),
                }),
          };
        }
        if (vm.runtime.hasPendingJob()) await yieldToHost();
        else {
          await this.wake.promise;
          this.wake = Promise.withResolvers<void>();
        }
      }
    } catch (error) {
      const failure = error instanceof BrowserStepError ? error.failure : undefined;
      const step = failure ?? (this.inFlight ? this.currentStep?.() : undefined);
      const cancelled = this.signal.aborted || failure?.status === "cancelled";
      const reason = this.signal.reason;
      const timeoutStep =
        step?.method === "evaluate" &&
        reason instanceof BridgeError &&
        reason.code === "browser_execution_timeout"
          ? step
          : undefined;
      const unknown =
        step?.status === "outcome_unknown" || (this.inFlight && !step) || (this.fatal && !failure);
      const message = error instanceof Error ? error.message : String(error);
      // A saved resolver can revive an interrupted async function during a subsequent execution.
      const reset = cancelled || context.interrupted || vm.runtime.hasPendingJob() || exhausted;
      throw new BrowserRuntimeError(
        (failure ?? timeoutStep)?.error.code ?? (cancelled ? "operation_cancelled" : "browser_code_failed"),
        this.signal.aborted &&
          !(this.signal.reason instanceof Error && this.signal.reason.name !== "AbortError")
          ? "Browser code cancelled; inspect completed steps"
          : ((failure ?? timeoutStep)?.error.message ?? message),
        {
          ...this.result(),
          ...(step ? { failed_step: step } : {}),
          ...(reset ? { runtime_reset: true } : {}),
        },
        unknown
          ? "outcome_unknown"
          : cancelled
            ? "cancelled"
            : failure && !this.steps
              ? failure.status
              : "failed",
      );
    } finally {
      context.active = undefined;
      this.signal.removeEventListener("abort", abort);
      root?.dispose();
      for (const promise of this.pending) promise.dispose();
      for (const handle of this.failures.keys()) handle.dispose();
    }
  }
}

/** QuickJS exposes only JSON RPC to the session's browser, never Node globals. */
export class BrowserRuntime {
  private readonly contexts = new Map<string, SessionContext>();
  private readonly active = new Map<string, AbortController>();

  has(sessionId: string): boolean {
    return this.contexts.has(sessionId);
  }

  recentLogs(sessionId: string): { lines: string[]; truncated: boolean } {
    return this.contexts.get(sessionId)?.active?.recentLogs() ?? { lines: [], truncated: false };
  }

  reset(sessionId: string): boolean {
    if (this.active.has(sessionId))
      throw new BrowserRuntimeError("session_busy", "Browser code is already running", {}, "refused");
    const context = this.contexts.get(sessionId);
    if (!context) return false;
    this.contexts.delete(sessionId);
    context.dispose();
    return true;
  }

  close(sessionId: string): void {
    const controller = this.active.get(sessionId);
    if (controller) controller.abort();
    else this.reset(sessionId);
  }

  closeAll(): void {
    for (const id of new Set([...this.contexts.keys(), ...this.active.keys()])) this.close(id);
  }

  async run(
    sessionId: string,
    code: string,
    call: BrowserCall,
    signal: AbortSignal,
    currentStep?: () => BrowserStepFailure | undefined,
  ): Promise<JsonObject> {
    if (this.active.has(sessionId))
      throw new BrowserRuntimeError("session_busy", "Browser code is already running", {}, "refused");
    if (Buffer.byteLength(code) > 65536)
      throw new BrowserRuntimeError("invalid_code", "Code exceeds 65536 bytes", {}, "refused");
    const controller = new AbortController();
    const combined = AbortSignal.any([signal, controller.signal]);
    this.active.set(sessionId, controller);
    let discard = false;
    try {
      let context = this.contexts.get(sessionId);
      if (!context) {
        const quickJS = await getQuickJS();
        if (combined.aborted)
          throw new BrowserRuntimeError("operation_cancelled", "Browser code cancelled", {}, "cancelled");
        if (this.contexts.size >= 64)
          throw new BrowserRuntimeError(
            "runtime_full",
            "Close an idle browser session before starting another",
            {},
            "refused",
          );
        context = new SessionContext(quickJS);
        this.contexts.set(sessionId, context);
      }
      if (combined.aborted)
        throw new BrowserRuntimeError("operation_cancelled", "Browser code cancelled", {}, "cancelled");
      return await new Invocation(context, combined, call, currentStep).execute(code);
    } catch (error) {
      discard = error instanceof BrowserRuntimeError && error.result.runtime_reset === true;
      throw error;
    } finally {
      this.active.delete(sessionId);
      if (discard || controller.signal.aborted) this.reset(sessionId);
      controller.abort();
    }
  }
}
