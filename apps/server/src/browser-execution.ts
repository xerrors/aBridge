import {
  observationIdSchema,
  operationErrorSchema,
  type BrowserCompletedStep,
  type BrowserStepFailure,
  type DeviceToolArguments,
  type OperationError,
} from "@abridge/protocol";
import { z } from "zod";
import { BrowserRuntime, BrowserRuntimeError, BrowserStepError } from "./browser-runtime.js";
import {
  BridgeError,
  object,
  type BrowserExecProgress,
  type JsonObject,
  type OperationResponse,
  type OperationState,
} from "./types.js";

const STEP_TOOLS = {
  api: "browser_api",
  open: "browser_open",
  observe: "browser_observe",
  read: "browser_read",
  wait: "browser_wait",
  evaluate: "browser_evaluate",
  locate_act: "browser_locate_act",
} as const;
type StepMethod = keyof typeof STEP_TOOLS;
type StepTool = (typeof STEP_TOOLS)[StepMethod];

/** All child steps enter ControlService's normal authorization and operation admission. */
interface ExecutionOperations {
  identifyStep(key: string): string;
  executeStep(tool: StepTool, args: JsonObject, key: string, signal: AbortSignal): Promise<OperationResponse>;
  exists(id: string): boolean;
  receipt(id: string): OperationResponse | undefined;
  complete(status: OperationState, result?: unknown, error?: OperationError): void;
}
interface Execution {
  id: string;
  sessionId: string;
  controller: AbortController;
  completedSteps: number;
  stepIndex: number;
  /** Monotonic deadline for the script and every evaluation it dispatches. */
  deadlineMs: number;
  inFlightStep?: { operation_id: string; method: string };
  lastCompletedStep?: BrowserCompletedStep;
  invalidatedObservationId?: string;
  operations: ExecutionOperations;
}

/** Owns script scheduling and VM state, but never persists or publishes an operation result. */
export class BrowserExecutions {
  private readonly runtime = new BrowserRuntime();
  private readonly subscribed = new Set<string>();
  private readonly sessions = new Map<string, Execution>();
  private readonly executions = new Map<string, Execution>();

  owner(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.id;
  }
  remainingMilliseconds(operationId: string): number {
    const execution = this.executions.get(operationId);
    return execution ? Math.max(0, Math.floor(execution.deadlineMs - performance.now())) : 0;
  }
  cancel(operationId: string, reason: string): void {
    this.executions.get(operationId)?.controller.abort(new Error(reason));
  }
  closeSession(sessionId: string): void {
    this.subscribed.delete(sessionId);
    this.runtime.close(sessionId);
  }
  closeAll(): void {
    this.subscribed.clear();
    this.runtime.closeAll();
  }
  /** Snapshot a confirmed child receipt before aborting; retain the lock until the VM settles. */
  end(operationId: string): JsonObject | undefined {
    const execution = this.executions.get(operationId);
    if (!execution) return undefined;
    const progress = this.progress(execution);
    execution.controller.abort(new Error("Browser execution ended"));
    return progress;
  }
  /**
   * Facts for a script that is still running. The current step stays out of failed_step;
   * that field is only for a step that has already ended without a confirmed success.
   */
  runningProgress(operationId: string): BrowserExecProgress | undefined {
    const execution = this.executions.get(operationId);
    if (!execution) return undefined;
    const logs = this.runtime.recentLogs(execution.sessionId);
    const receipt = this.inFlightReceipt(execution);
    return {
      steps_completed: this.confirmedSteps(execution, receipt),
      remaining_ms: this.remainingMilliseconds(operationId),
      ...(execution.inFlightStep ? { method: execution.inFlightStep.method } : {}),
      ...(logs.lines.length ? { output: logs.lines } : {}),
      ...(logs.truncated ? { output_truncated: true as const } : {}),
    };
  }
  private pendingStep(execution: Execution): BrowserStepFailure | undefined {
    const step = execution.inFlightStep;
    if (!step) return undefined;
    if (!execution.operations.exists(step.operation_id))
      return {
        ...step,
        status: "refused",
        error:
          step.method === "evaluate" &&
          execution.controller.signal.reason instanceof BridgeError &&
          execution.controller.signal.reason.code === "browser_execution_timeout"
            ? {
                code: "evaluation_budget_exhausted",
                message: "Browser execution budget ran out before page evaluation was dispatched",
              }
            : { code: "step_not_dispatched", message: "The step ended before device dispatch" },
      };
    return {
      ...step,
      status: "outcome_unknown",
      error: {
        code: "step_receipt_unconfirmed",
        message:
          step.method === "evaluate"
            ? "The Server attempted to deliver the evaluation. Page submission and result are unconfirmed. Check the page before repeating any write."
            : "Execution ended before this step had a confirmed terminal receipt",
      },
    };
  }
  /** The in-flight step's receipt, or none. Callers pass this into confirmedSteps instead of reading it again. */
  private inFlightReceipt(execution: Execution): OperationResponse | undefined {
    const stepId = execution.inFlightStep?.operation_id;
    return stepId === undefined ? undefined : execution.operations.receipt(stepId);
  }
  private confirmedSteps(execution: Execution, receipt: OperationResponse | undefined): number {
    // A receipt may arrive before the awaiting runtime resumes. Count that step once.
    return execution.completedSteps + (receipt?.status === "executed" ? 1 : 0);
  }
  private progress(execution: Execution): JsonObject {
    const step = this.pendingStep(execution);
    const receipt = this.inFlightReceipt(execution);
    // Never describe an already confirmed step as an unknown side effect.
    return {
      steps_completed: this.confirmedSteps(execution, receipt),
      ...(step && receipt?.status !== "executed"
        ? {
            failed_step: {
              ...step,
              status:
                receipt && ["refused", "failed", "cancelled"].includes(receipt.status)
                  ? receipt.status
                  : step.status,
              error: receipt?.error ?? step.error,
            },
          }
        : {}),
    };
  }
  start(
    operationId: string,
    sessionId: string,
    args: DeviceToolArguments<"browser_exec">,
    operations: ExecutionOperations,
  ): void {
    const execution: Execution = {
      id: operationId,
      sessionId,
      controller: new AbortController(),
      completedSteps: 0,
      stepIndex: 0,
      deadlineMs: performance.now() + args.timeout_ms,
      operations,
    };
    this.sessions.set(sessionId, execution);
    this.executions.set(operationId, execution);
    const timeout = setTimeout(
      () =>
        execution.controller.abort(
          new BridgeError("browser_execution_timeout", "Browser execution timed out"),
        ),
      args.timeout_ms,
    );
    void this.run(execution, sessionId, args)
      .then(
        (result) =>
          operations.complete("executed", {
            ...result,
            ...(execution.invalidatedObservationId
              ? { invalidated_observation_id: execution.invalidatedObservationId }
              : {}),
          }),
        (error: unknown) => {
          if (!(error instanceof BrowserRuntimeError)) {
            operations.complete("outcome_unknown", undefined, {
              code: "browser_execution_failed",
              message:
                error instanceof Error
                  ? error.message
                  : "Browser execution failed; inspect the page before continuing",
            });
            return;
          }
          const { result } = error;
          let message = error.message;
          if (error.code === "browser_code_failed" && execution.lastCompletedStep && !result.failed_step) {
            result.last_completed_step = execution.lastCompletedStep;
            message =
              `QuickJS failed after ${execution.completedSteps} completed browser step(s). Last completed step: ${execution.lastCompletedStep.method}. Check the page before repeating input. ` +
              message;
          }
          operations.complete(error.status, result, {
            ...(object(result.failed_step) ? operationErrorSchema.parse(result.failed_step.error) : {}),
            code: error.code,
            message: message.slice(0, 2000),
          });
        },
      )
      .finally(() => {
        clearTimeout(timeout);
        if (this.sessions.get(sessionId) === execution) this.sessions.delete(sessionId);
        if (this.executions.get(operationId) === execution) this.executions.delete(operationId);
      });
  }
  private async run(execution: Execution, sessionId: string, args: DeviceToolArguments<"browser_exec">) {
    // Reset only the script's subscriptions. The device keeps its tabs and debugger.
    const clearSubscriptions = async () => {
      const result = await this.step(execution, "api", { method: "reset", params: {} });
      this.subscribed.delete(sessionId);
      return object(result)
        ? {
            unread_events_discarded: result.unread_events_discarded,
            ...(result.network_disable_failures
              ? { network_disable_failures: result.network_disable_failures }
              : {}),
          }
        : {};
    };
    // Cancellation forbids further dispatch. Finish any interrupted cleanup
    // before giving a fresh context access to the same task pages.
    if (args.code === undefined || (this.subscribed.has(sessionId) && !this.runtime.has(sessionId))) {
      try {
        const cleanup = await clearSubscriptions();
        if (args.code === undefined) {
          this.runtime.reset(sessionId);
          return { runtime_reset: true, ...cleanup, steps_completed: execution.completedSteps };
        }
      } catch (error) {
        if (!(error instanceof BrowserStepError)) throw error;
        const step = error.failure;
        throw new BrowserRuntimeError(
          step.error.code,
          step.error.message,
          { failed_step: step, steps_completed: 0 },
          step.status,
        );
      }
    }

    try {
      return await this.runtime.run(
        sessionId,
        args.code,
        (method, params) => {
          if (method === "api" && params.method === "subscribe") this.subscribed.add(sessionId);
          return this.step(execution, method, params);
        },
        execution.controller.signal,
        () => this.pendingStep(execution),
      );
    } catch (error) {
      if (
        error instanceof BrowserRuntimeError &&
        error.result.runtime_reset &&
        this.subscribed.has(sessionId)
      ) {
        try {
          Object.assign(error.result, await clearSubscriptions());
        } catch {
          error.result.subscription_cleanup_pending = true;
        }
      }
      throw error;
    }
  }
  private async step(execution: Execution, method: string, args: JsonObject): Promise<unknown> {
    if (execution.controller.signal.aborted) throw new Error("Browser execution cancelled");
    if (!Object.hasOwn(STEP_TOOLS, method)) throw new Error("Unknown browser runtime method");
    const key = `step_${execution.id}_${++execution.stepIndex}`;
    const id = execution.operations.identifyStep(key);
    const action = method === "api" && typeof args.method === "string" ? args.method.slice(0, 32) : method;
    execution.inFlightStep = { operation_id: id, method: action };
    let response: OperationResponse;
    try {
      response = await execution.operations.executeStep(
        STEP_TOOLS[method as StepMethod],
        args,
        key,
        execution.controller.signal,
      );
    } catch (caught) {
      execution.inFlightStep = undefined;
      // Admission only creates a record after validation and authorization. An
      // existing record means delivery or a receipt may already be in flight.
      const message =
        caught instanceof z.ZodError
          ? "Invalid " + action + " arguments. " + z.prettifyError(caught)
          : caught instanceof Error
            ? caught.message
            : String(caught);
      throw new BrowserStepError({
        operation_id: id,
        method: action,
        status: execution.operations.exists(id) ? "outcome_unknown" : "refused",
        error: {
          code: (caught instanceof BridgeError ? caught.code : "invalid_browser_step").slice(0, 100),
          message: message.slice(0, 2000),
        },
      });
    }
    execution.inFlightStep = undefined;
    if (response.status !== "executed") {
      const options = method === "api" ? args.params : args;
      const canContinue =
        action === "evaluate" &&
        object(options) &&
        typeof options.timeout_ms === "number" &&
        response.error?.cause?.code === "evaluation_timeout" &&
        this.remainingMilliseconds(execution.id) > 0;
      throw new BrowserStepError(
        {
          operation_id: id,
          method: action,
          status: ["refused", "failed", "cancelled"].includes(response.status)
            ? (response.status as "refused" | "failed" | "cancelled")
            : "outcome_unknown",
          error: response.error ?? {
            code: "browser_step_failed",
            message: "Browser step did not complete",
          },
        },
        canContinue,
      );
    }
    execution.completedSteps++;
    const result = response.result;
    if (object(result)) {
      const invalidated = observationIdSchema.safeParse(result.invalidated_observation_id);
      if (invalidated.success) execution.invalidatedObservationId = invalidated.data;
    }
    const lastCompletedStep: BrowserCompletedStep = { operation_id: id, method: action };
    if (["act", "locate_act", "mouse", "keyboard"].includes(action) && object(result)) {
      if (result.input_dispatched === true) lastCompletedStep.input_dispatched = true;
      const event = object(result.form) ? result.form.event : undefined;
      if (event === "invalid" || event === "submit" || event === "unconfirmed")
        lastCompletedStep.form_event = event;
      if (object(result.verification) && typeof result.verification.matched === "boolean")
        lastCompletedStep.verification_matched = result.verification.matched;
    }
    execution.lastCompletedStep = lastCompletedStep;
    return result;
  }
}
