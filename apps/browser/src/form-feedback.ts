// These functions run in the target's document, including a same-origin frame.
export function submitForm(this: Node, action: string, key: string) {
  const node = this.nodeType === 1 ? (this as Element) : this.parentElement;
  const control = node?.closest<HTMLInputElement | HTMLButtonElement>("input,button");
  if (!control?.form) return null;
  const submitter = control.type === "submit" || control.type === "image";
  if (action === "click" && submitter) return control.form;
  if (action === "press" && (key === "Enter" || (key === "Space" && submitter))) return control.form;
  return null;
}

export function watchForm(this: HTMLFormElement) {
  const form = this;
  let submission: Event | undefined;
  let invalid: { field: string; message: string } | undefined;
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const scope = form.getRootNode();
  scope.addEventListener(
    "submit",
    (event) => {
      if (event.isTrusted && event.target === form) submission = event;
    },
    options,
  );
  scope.addEventListener(
    "invalid",
    (event) => {
      const field = event.target as HTMLInputElement;
      if (!event.isTrusted || field.form !== form || invalid) return;
      invalid = {
        field: (field.labels?.[0]?.textContent?.trim() || field.name || field.id || field.type || "").slice(
          0,
          100,
        ),
        message: (field.validationMessage || "").slice(0, 200),
      };
    },
    options,
  );
  // Also release listeners if the debugger disconnects before collecting the receipt.
  const timer = setTimeout(() => controller.abort(), 15000);
  return () => {
    clearTimeout(timer);
    controller.abort();
    if (submission) return { event: "submit", default_prevented: submission.defaultPrevented };
    if (invalid) return { event: "invalid", ...invalid };
    return { event: "unconfirmed" };
  };
}
