import {
  BROWSER_EVALUATE_RESULT_BYTES,
  browserCdpCommands,
  browserCdpEvents,
  type DeviceToolInput,
} from "@abridge/protocol";

type ApiMethod = Exclude<DeviceToolInput<"browser_api">["method"], "reset">;
type Fields = Record<string, unknown>;
type Invoke = (method: string, args: Fields) => Promise<Fields>;
type InspectOptions = {
  selector?: string;
  limit?: number;
  include?: ("text" | "attributes" | "controls" | "ax")[];
};
type TableRow = { table: number; cells: { text: string; row_span: number; col_span: number }[] };

/**
 * The entire function runs in QuickJS. Its only host bindings are session-scoped
 * bridges. Methods capture a page identity, never a particular turn's operation.
 */
function installBrowserSdk(
  invoke: Invoke,
  publish: (image: string) => void,
  commands: readonly string[],
  events: readonly string[],
  evaluationReceiptLimit: string,
) {
  const api = (method: ApiMethod, params: Fields = {}, page_id?: string) =>
    invoke("api", { method, page_id, params });

  function createPage(page_id?: string) {
    const request = (method: ApiMethod, params: Fields = {}) => api(method, params, page_id);
    const step = (method: ApiMethod, params: Fields) =>
      page_id === undefined ? invoke(method, params) : request(method, params);
    const screenshot = (options: Fields = {}) => request("screenshot", options);

    function scope(frame_selector?: string) {
      const scoped = (params: Fields) =>
        frame_selector === undefined ? params : { ...params, frame_selector };
      const read = (options: Fields = {}) => step("read", scoped(options));
      const wait = async (options: Fields) => {
        if (typeof options === "number")
          throw new TypeError(
            "page.wait expects a condition such as {selector:'#ready'}. For a delay use await page.sleep(ms) with 0–10000 ms. No wait was dispatched.",
          );
        return step("wait", scoped(options));
      };
      const evaluate = async <T, R>(
        expression: string | ((arg: T) => R),
        arg?: T,
        { timeout_ms }: { timeout_ms?: number } = {},
      ): Promise<Awaited<R>> => {
        const source =
          typeof expression === "function"
            ? "(" + expression.toString() + ")(" + JSON.stringify(arg ?? null) + ")"
            : expression;
        const result = await step("evaluate", scoped({ expression: source, timeout_ms }));
        return result.value as Awaited<R>;
      };
      // Shared by $eval and $$eval. The page still does the lookup. count() does not use this.
      function cssQuery(selector: string, kind: "first" | "all") {
        const css = JSON.stringify(selector);
        if (kind === "first") return "document.querySelector(" + css + ")";
        return "Array.from(document.querySelectorAll(" + css + "))";
      }
      function callPageFn(fn: { toString(): string }, matched: string, arg: unknown) {
        return "(" + fn.toString() + ")(" + matched + "," + JSON.stringify(arg ?? null) + ")";
      }

      function locator(selector: string | { role: string; name: string; within?: string }) {
        const act = (action: Fields, { verify, ...options }: Fields & { verify?: Fields } = {}) => {
          return step(
            "locate_act",
            scoped({
              selector,
              action: { ...options, ...action },
              verify: verify && verify.frame_selector === undefined ? scoped(verify) : verify,
            }),
          );
        };
        const actions = {
          click: (options?: Fields) => act({ type: "click" }, options),
          fill: (text: string, options?: Fields) => act({ type: "fill", text }, options),
          press: (key: string, options?: Fields) => act({ type: "press", key }, options),
          select: (values: string | string[], options?: Fields) =>
            act({ type: "select", values: Array.isArray(values) ? values : [values] }, options),
          hover: (options?: Fields) => act({ type: "hover" }, options),
          scroll: (delta_y: number, delta_x = 0, options?: Fields) =>
            act({ type: "scroll", delta_x, delta_y }, options),
        };
        if (typeof selector !== "string") return Object.freeze(actions);
        return Object.freeze({
          ...actions,
          read: (options: Fields = {}) => read({ ...options, selector }),
          waitFor: (options: Fields = {}) => wait({ ...options, selector }),
          // Fixed CSS count. Zero is a normal number. Callers cannot pass an expression.
          // Same api wrapper as screenshot: main page, child page, and frame.
          count: async () => {
            const result = await request("count", scoped({ selector }));
            if (typeof result.value !== "number")
              throw new TypeError("page.locator(css).count() did not return a number");
            return result.value;
          },
          ...(frame_selector === undefined ? { screenshot: () => screenshot({ selector }) } : {}),
        });
      }
      // Missing element: the page returns {found:false} and QuickJS throws. A throw inside the
      // page would be reported as outcome_unknown after the script is submitted. An empty element
      // is still a match. Several matches pass only the first. Do not return null for a miss.
      // false and null are values. The async IIFE lets Runtime.evaluate awaitPromise settle fn
      // before packaging; a sync wrapper would return {found:true,value:Promise}.
      const $eval = async <T, R>(
        selector: string,
        fn: (element: Element, arg: T) => R,
        arg?: T,
        options: { timeout_ms?: number } = {},
      ) => {
        if (typeof selector !== "string" || selector.length === 0)
          throw new TypeError("page.$eval(selector, fn, arg) expects a non-empty CSS selector string");
        if (typeof fn !== "function")
          throw new TypeError(
            "page.$eval(selector, fn, arg) runs fn in the page. Pass a function. It receives the first matching element and the JSON arg.",
          );
        const source =
          "(async()=>{const element=" +
          cssQuery(selector, "first") +
          ";if(element===null)return {found:false};return {found:true,value:await " +
          callPageFn(fn, "element", arg) +
          "};})()";
        const packed = await evaluate<unknown, { found: boolean; value?: Awaited<R> }>(
          source,
          undefined,
          options,
        );
        if (!packed || packed.found !== true) throw new Error("No element matches selector " + selector);
        return packed.value as Awaited<R>;
      };
      // One evaluate call. fn runs in the page, sees every match plus the JSON arg,
      // and only its return value comes back. A frame uses the same path, so that frame's document is queried.
      // Return type is inferred from evaluate. Writing Promise<Awaited<R>> on this async
      // function makes TypeScript compare R with Awaited<R>.
      const $$eval = async <T, R>(
        selector: string,
        fn: (elements: Element[], arg: T) => R,
        arg?: T,
        options: { timeout_ms?: number } = {},
      ) => {
        if (typeof selector !== "string" || selector.length === 0)
          throw new TypeError("page.$$eval(selector, fn, arg) expects a non-empty CSS selector string");
        if (typeof fn !== "function")
          throw new TypeError(
            "page.$$eval(selector, fn, arg) runs fn in the page. Pass a function. It receives the element array and the JSON arg.",
          );
        return evaluate<unknown, R>(callPageFn(fn, cssQuery(selector, "all"), arg), undefined, options);
      };
      return Object.freeze({ read, wait, evaluate, $eval, $$eval, locator });
    }

    async function subscribe(name: string, params: Fields = {}) {
      const result = await request("subscribe", { name, params });
      const subscription_id = result.subscription_id as string;
      let closed = false;
      return Object.freeze({
        id: subscription_id,
        read: () => request("events", { subscription_id }),
        close: async () => {
          if (closed) return;
          await request("unsubscribe", { subscription_id });
          closed = true;
        },
      });
    }

    return Object.freeze({
      id: page_id,
      ...scope(),
      frameLocator: (selector: string) => scope(selector),
      goto: (url: string) => request("open", { url, observe_after: false }),
      observe: (options: Fields = {}) => step("observe", options),
      act: (options: Fields) => request("act", { observe_after: false, ...options }),
      sleep: (ms: number) => invoke("sleep", { ms }),
      info: () => request("info"),
      // Async on purpose. Each call reads info again. Await the string.
      url: async () => (await request("info")).url,
      title: async () => (await request("info")).title,
      close: () => request("close"),
      screenshot,
      cdp: Object.freeze({
        send: (name: string, params: Fields = {}) => request("cdp", { name, params }),
        subscribe,
      }),
      network: Object.freeze({ watch: (options?: Fields) => subscribe("Network.responseReceived", options) }),
      mouse: Object.freeze({
        move: (x: number, y: number) => request("mouse", { action: "move", x, y }),
        click: (x: number, y: number) => request("mouse", { action: "click", x, y }),
        wheel: (delta_x: number, delta_y: number, x = 0, y = 0) =>
          request("mouse", { action: "wheel", x, y, delta_x, delta_y }),
      }),
      keyboard: Object.freeze({
        press: (key: string) => request("keyboard", { action: "press", text: key }),
        type: (text: string) => request("keyboard", { action: "type", text }),
      }),
    });
  }

  function pageById(id: string) {
    if (typeof id !== "string" || !id)
      throw new TypeError("Use a page id from browser.pages() or opened_tabs");
    return createPage(id);
  }

  const browser = Object.freeze({
    page: pageById,
    pages: async () => (await api("pages")).pages,
    newPage: async (url?: string) => pageById((await api("new_page", { url })).id as string),
  });

  // This function is serialized a second time for the page. It has no SDK closures.
  function sampleDom({ selector, include, limit }: Required<InspectOptions>) {
    const matches = document.querySelectorAll<HTMLElement>(selector);
    const items = [];
    let truncated = matches.length > limit;
    for (let index = 0; index < Math.min(limit, matches.length); index++) {
      const node = matches[index];
      const item: Fields = { tag: node.localName };
      if (include.includes("text")) {
        const text = (node.innerText ?? node.textContent ?? "").trim();
        item.text = text.slice(0, 800);
        if (text.length > 800) truncated = true;
      }
      if (include.includes("attributes")) {
        item.attributes = Object.fromEntries(
          [...node.attributes].slice(0, 32).map(({ name, value }) => {
            if (value.length > 256) truncated = true;
            return [name, value.slice(0, 256)];
          }),
        );
        if (node.attributes.length > 32) truncated = true;
      }
      if (include.includes("controls")) {
        const css = "a[href],button,input,select,textarea,[role],[contenteditable=true]";
        const controls = [...node.querySelectorAll<HTMLElement>(css)];
        if (node.matches(css)) controls.unshift(node);
        item.controls = controls.slice(0, 12).map((el) => {
          const label = el.getAttribute("aria-label") || el.innerText || el.getAttribute("placeholder") || "";
          if (label.length > 100) truncated = true;
          return { tag: el.localName, role: el.getAttribute("role"), label: label.slice(0, 100) };
        });
        if (controls.length > 12) truncated = true;
      }
      items.push(item);
    }
    return { items, total: matches.length, truncated };
  }

  type Page = ReturnType<typeof createPage>;
  async function inspect(
    target: Page,
    { selector = "body", limit = 1, include = ["text", "attributes", "controls"] }: InspectOptions = {},
  ) {
    if (!Number.isInteger(limit) || limit < 1)
      throw new RangeError("inspect limit must be a positive integer");
    const sample = await target.evaluate(sampleDom, { selector, limit, include });
    if (!include.includes("ax")) return sample;
    return { ...sample, observation: await target.observe({ selector }) };
  }

  // The extension already freezes the source rows. Follow that snapshot rather
  // than rereading a live table between chunks. Keep distinct keys for repeated headings.
  // captured_rows counts those stored rows, including a header row.
  async function extractTable(
    target: Pick<Page, "read">,
    { selector, header = true }: { selector?: string; header?: boolean } = {},
  ) {
    const first = await target.read({ mode: "tables", selector });
    const rows: Record<string, string>[] = [];
    const columns: string[] = [];
    const used = new Set<string>();
    const spans = new Map<number, { text: string; remaining: number }>();
    const truncated = first.truncated === true;
    let chunk = first;
    let firstRow = true;
    let capturedRows = 0;
    for (;;) {
      for (const row of chunk.rows as TableRow[]) {
        capturedRows += 1;
        if (row.table !== 0) throw new Error("Multiple tables found. Select one table with {selector}.");
        const values: string[] = [];
        for (const [column, span] of spans) {
          values[column] = span.text;
          if (--span.remaining === 0) spans.delete(column);
        }
        let column = 0;
        for (const cell of row.cells) {
          while (values[column] !== undefined) column++;
          for (let i = 0; i < cell.col_span; i++, column++) {
            values[column] = cell.text;
            if (cell.row_span > 1) spans.set(column, { text: cell.text, remaining: cell.row_span - 1 });
          }
        }
        while (columns.length < values.length) {
          const index = columns.length;
          const base = (header && firstRow && values[index]?.trim()) || "column_" + (index + 1);
          let key = base;
          for (let suffix = 2; used.has(key); suffix++) key = base + "_" + suffix;
          used.add(key);
          columns.push(key);
        }
        if (!firstRow || !header)
          rows.push(Object.fromEntries(columns.map((key, i) => [key, values[i] ?? ""])));
        firstRow = false;
      }
      if (chunk.next_offset == null) break;
      chunk = await target.read({ snapshot_id: first.snapshot_id, offset: chunk.next_offset });
    }
    return {
      columns,
      rows,
      coverage: first.coverage,
      source_url: first.source_url,
      snapshot_id: first.snapshot_id,
      truncated,
      captured_rows: capturedRows,
    };
  }

  // Caller opts in and must assign the handle to globalThis. The copy is the
  // original rows; later filter, sort, or map of the input cannot reach it.
  const KEEP_JSON_MAX = 400000;
  const QUERY_ROWS_MAX = 20;
  const QUERY_JSON_MAX = 8000;
  const SAMPLE_ROWS = 3;
  const SAMPLE_JSON_MAX = 2000;
  const META_TEXT_MAX = 1024;
  function assertJson(value: unknown, path: string, seen: object[]) {
    if (value === null || typeof value === "string" || typeof value === "boolean") return;
    if (typeof value === "number") {
      if (!Number.isFinite(value))
        throw new TypeError(
          "sdk.keep cannot store " + String(value) + " at " + path + ". Nothing was stored.",
        );
      return;
    }
    if (typeof value !== "object")
      throw new TypeError("sdk.keep stores JSON values only (" + path + "). Nothing was stored.");
    if (seen.includes(value))
      throw new TypeError("sdk.keep cannot store a cycle at " + path + ". Nothing was stored.");
    seen.push(value);
    if (Object.getOwnPropertySymbols(value).length > 0)
      throw new TypeError("sdk.keep cannot store symbol keys at " + path + ". Nothing was stored.");
    for (const key of Object.getOwnPropertyNames(value)) {
      if (Array.isArray(value) && key === "length") continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || descriptor.get || descriptor.set || !descriptor.enumerable)
        throw new TypeError("sdk.keep cannot store non-JSON properties at " + path + ". Nothing was stored.");
    }
    if (Array.isArray(value)) {
      for (const key of Object.keys(value)) {
        if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)
          throw new TypeError(
            "sdk.keep cannot store extra array properties at " + path + ". Nothing was stored.",
          );
      }
      for (let index = 0; index < value.length; index++) {
        if (!Object.prototype.hasOwnProperty.call(value, index))
          throw new TypeError(
            "sdk.keep cannot store a hole at " + path + "[" + index + "]. Nothing was stored.",
          );
        assertJson(value[index], path + "[" + index + "]", seen);
      }
    } else {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null)
        throw new TypeError("sdk.keep stores plain JSON objects (" + path + "). Nothing was stored.");
      const record = value as Record<string, unknown>;
      for (const key of Object.keys(record)) assertJson(record[key], path + "." + key, seen);
    }
    seen.pop();
  }
  function cloneJson(value: unknown): unknown {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map((item) => cloneJson(item));
    // Define own keys. Assignment onto {} drops a JSON "__proto__" key through the prototype setter.
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, cloneJson(item)]),
    );
  }
  function keep(rows: unknown, options?: { source?: unknown; scope?: unknown }) {
    if (!Array.isArray(rows))
      throw new TypeError("sdk.keep(rows, {source?, scope?}) expects an array. Nothing was stored.");
    let source: string | undefined;
    let scope: string | undefined;
    if (options !== undefined) {
      if (options === null || typeof options !== "object" || Array.isArray(options))
        throw new TypeError("sdk.keep options must be {source?, scope?}. Nothing was stored.");
      for (const key of Object.keys(options)) {
        if (key !== "source" && key !== "scope")
          throw new TypeError("sdk.keep options are source and scope. Nothing was stored.");
      }
      if (Object.prototype.hasOwnProperty.call(options, "source") && options.source !== undefined) {
        if (typeof options.source !== "string")
          throw new TypeError("sdk.keep source must be a string. Nothing was stored.");
        if (options.source.length > META_TEXT_MAX)
          throw new RangeError(
            "sdk.keep source must be at most " + META_TEXT_MAX + " characters. Nothing was stored.",
          );
        source = options.source;
      }
      if (Object.prototype.hasOwnProperty.call(options, "scope") && options.scope !== undefined) {
        if (typeof options.scope !== "string")
          throw new TypeError("sdk.keep scope must be a string. Nothing was stored.");
        if (options.scope.length > META_TEXT_MAX)
          throw new RangeError(
            "sdk.keep scope must be at most " + META_TEXT_MAX + " characters. Nothing was stored.",
          );
        scope = options.scope;
      }
    }
    assertJson(rows, "rows", []);
    let encoded: string;
    try {
      encoded = JSON.stringify(rows);
    } catch (error) {
      throw new TypeError("sdk.keep stores JSON rows. Nothing was stored. " + String(error));
    }
    if (encoded.length > KEEP_JSON_MAX)
      throw new RangeError(
        "sdk.keep stores at most " + KEEP_JSON_MAX + " JSON characters. Nothing was stored.",
      );
    const stored = cloneJson(rows) as unknown[];
    const meta = () => ({
      count: stored.length,
      ...(source !== undefined ? { source } : {}),
      ...(scope !== undefined ? { scope } : {}),
    });
    function rowAt(index: number) {
      if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= stored.length)
        throw new RangeError("sdk.keep index " + index + " is outside " + stored.length + " stored rows.");
      return { index, value: cloneJson(stored[index]) };
    }
    // next() yields one requested index. The window stops at the row or JSON cap
    // and does not copy the rest. A further index only answers query_limited.
    function pack(next: () => number | undefined) {
      const chosen: { index: number; value: unknown }[] = [];
      let queryLimited = false;
      for (;;) {
        if (chosen.length >= QUERY_ROWS_MAX) {
          queryLimited = next() !== undefined;
          break;
        }
        const index = next();
        if (index === undefined) break;
        const item = rowAt(index);
        const payload = { ...meta(), rows: chosen.concat([item]), limit: QUERY_ROWS_MAX };
        if (JSON.stringify(payload).length > QUERY_JSON_MAX) {
          if (chosen.length === 0)
            throw new RangeError(
              "sdk.keep row " +
                item.index +
                " exceeds " +
                QUERY_JSON_MAX +
                " JSON characters for one query. The stored row is unchanged.",
            );
          queryLimited = true;
          break;
        }
        chosen.push(item);
      }
      return {
        ...meta(),
        rows: chosen,
        limit: QUERY_ROWS_MAX,
        ...(queryLimited ? { query_limited: true } : {}),
      };
    }
    function slice(start?: number, end?: number) {
      if (start !== undefined && (typeof start !== "number" || !Number.isInteger(start)))
        throw new TypeError("sdk.keep.slice start must be an integer");
      if (end !== undefined && (typeof end !== "number" || !Number.isInteger(end)))
        throw new TypeError("sdk.keep.slice end must be an integer");
      const size = stored.length;
      const from = start === undefined ? 0 : start < 0 ? Math.max(size + start, 0) : Math.min(start, size);
      const to = end === undefined ? size : end < 0 ? Math.max(size + end, 0) : Math.min(end, size);
      let cursor = from;
      return pack(() => (cursor < to ? cursor++ : undefined));
    }
    function pick(indexes: unknown) {
      if (!Array.isArray(indexes)) throw new TypeError("sdk.keep.pick expects an array of indexes");
      let cursor = 0;
      return pack(() => {
        if (cursor >= indexes.length) return undefined;
        return indexes[cursor++] as number;
      });
    }
    const sample: { index: number; value: unknown }[] = [];
    let sampleOmitted = false;
    for (let index = 0; index < stored.length && sample.length < SAMPLE_ROWS; index++) {
      const item = rowAt(index);
      const payload = {
        ...meta(),
        sample: sample.concat([item]),
        sample_limit: SAMPLE_ROWS,
        sample_omitted: false,
      };
      if (JSON.stringify(payload).length > SAMPLE_JSON_MAX) {
        if (sample.length === 0) sampleOmitted = true;
        break;
      }
      sample.push(item);
    }
    function toJSON() {
      return {
        ...meta(),
        sample: sample.map((item) => ({ index: item.index, value: cloneJson(item.value) })),
        sample_limit: SAMPLE_ROWS,
        ...(sampleOmitted ? { sample_omitted: true } : {}),
      };
    }
    return Object.freeze({
      ...meta(),
      at: rowAt,
      slice,
      pick,
      toJSON,
    });
  }

  function display(image: Fields) {
    if (!image || (typeof image.image_base64 !== "string" && typeof image.image_id !== "string"))
      throw new TypeError("Use display(await page.screenshot())");
    publish(JSON.stringify(image));
  }

  const mainPage = createPage();
  const sdkApi = Object.freeze({ inspect, extractTable, keep });
  const helpTopics: Record<string, string> = {
    browser:
      "await browser.pages() → [{id,url,title,main}]. browser.page(id) selects a task page. await browser.newPage(url?) → Page. await child.close() releases it.",
    page: "await page.info() returns url and title in one call. await page.url() and await page.title() each call info() again and return that string. Omit await and you do not get the string. Body text is (await page.read()).text. page.goto(url) returns navigation details. Finished navigation means the document has loaded. Also observe({selector?,query?}), read(), wait(), evaluate(), $eval(css, fn, arg), $$eval(css, fn, arg), locator(), act(), frameLocator(css), screenshot(), sleep(ms). See help('page.$eval'), help('page.$$eval'), help('page.locator'), or help('page.cdp').",
    "page.frameLocator":
      "page.frameLocator(css) selects one same-origin iframe. Use its locator(), read(), wait(), evaluate(), $eval(), or $$eval(). browser.page(id) has the same methods on a child page.",
    "page.screenshot":
      "display(await page.screenshot({selector?})) or display(await page.screenshot({clip:{x,y,width,height}})). Display a screenshot in the same call.",
    "page.act":
      "await page.act({observation_id,action:{type:'click',element_ref}}). Set observe_after:true for a preview or local changes. Use only the returned observation_id and refs, even when view is unchanged. input_dispatched reports delivery. form.event reports native submit or invalid. Verify the saved result outside the draft.",
    "page.observe":
      "await page.observe({selector?,query?,element_offset?,screenshot?}) → independent snapshot with text, elements and observation_id. Follow element.region via regions[].parent for context. selector must identify one container. Use page.act({observation_id,action:{type:'click',element_ref}}) before navigation or another action.",
    "page.locator":
      "page.locator(css | {role,name,within?}) resolves one target per action. click({hold_ms?,verify?}), fill(text), press(key), select(values), hover(), scroll(deltaY,deltaX?). CSS also supports read(), waitFor(), count() and top-level screenshot(). count() is a read-only CSS query and returns how many elements match, including 0. It does not accept a function or expression. Invalid CSS is invalid_selector and leaves the page unchanged. count() keeps the current observation and does not extend the lifetime of references. page.evaluate, page.$eval, and page.$$eval may write; once submitted they drop observation references. count() does not change the one-target action. Inspect verification.matched before writing again.",
    "page.read":
      "await page.read({selector?,mode:'text'|'tables'|'fields',limit?}). Text mode puts the body on the result: (await page.read()).text. Table mode returns rows. Continue text or tables with {snapshot_id,offset:next_offset}. Fields mode reads a unique selector (one native field or a container). It returns fields with value, checked, or selected_options. Protected values are omitted. It preserves observation refs and their expiry.",
    "page.wait":
      "await page.wait({selector?,text?,state?,value?,timeout_ms?}). States: visible, hidden, attached, detached, value. Supply selector or text. timeout_ms is the 0–20000 deadline. Catch wait_timeout and inspect the page before acting again.",
    "page.sleep":
      "await page.sleep(ms) pauses for 0–10000 integer milliseconds. It is cancellable and counts toward the script timeout. For a page condition, use page.wait({selector}).",
    "page.evaluate":
      "await page.evaluate(fnOrString,arg?,{timeout_ms?}) runs in the page. It inherits the remaining browser_exec budget. An explicit positive timeout_ms can shorten the wait. If that wait expires after submission, check the page before repeating any write. The function cannot capture QuickJS variables. Pass one JSON argument. document, window, and fetch are available there. For the first CSS match use page.$eval. For every match use page.$$eval. Page replies allow " +
      evaluationReceiptLimit +
      " of UTF-8 JSON. result_too_large means the script ran. Submitted page.evaluate, page.$eval, and page.$$eval may write and drop observation references. For a CSS match count use page.locator(css).count(), which does not.",
    "page.$eval":
      "await page.$eval(css, fn, arg, {timeout_ms}?) runs fn in the page through page.evaluate. fn receives the first document.querySelector(css) element and one JSON arg (null if omitted). No match throws Error('No element matches selector …') before fn runs. An empty element still calls fn. Several matches pass only the first. fn cannot capture QuickJS variables. An invalid selector fails in the page. Same limits as page.evaluate. frameLocator(css).$eval reads that same-origin frame. Example: return await page.$eval('.title', (el, prefix) => prefix + (el.textContent || ''), 'Q:')",
    "page.$$eval":
      "await page.$$eval(css, fn, arg, {timeout_ms}?) runs fn in the page through page.evaluate. fn receives Array.from(document.querySelectorAll(css)) and one JSON arg (null if omitted). Map or reduce inside fn. Only the return value is transferred. fn cannot capture QuickJS variables. Zero matches call fn with an empty array. An invalid selector fails in the page. Same limits as page.evaluate. frameLocator(css).$$eval reads that same-origin frame. For the first match use page.$eval. For the number of matches use page.locator(css).count(). Example: return await page.$$eval('.title', (els, prefix) => els.map((el) => prefix + (el.textContent || '')), 'Q:')",
    "page.cdp":
      "await page.cdp.send(name,params?) → protocol result. await page.cdp.subscribe(event,{url?}) → handle. Commands: " +
      commands.join(", ") +
      ". Events: " +
      events.join(", "),
    "page.network":
      "const sub=await page.network.watch({url:'**/api/**'}). Start before clicking. await sub.read() → {events,dropped} since last read. Empty means nothing yet. await sub.close() releases the subscription.",
    "page.mouse":
      "await page.mouse.click(x,y), move(x,y), wheel(deltaX,deltaY,x=0,y=0). Coordinates are viewport CSS pixels.",
    "page.keyboard": "await page.keyboard.press(key) or page.keyboard.type(text) in the focused control.",
    sdk: "await sdk.inspect(page,{selector,limit:1,include:['text','attributes','controls','ax']}) samples DOM nodes. The default selector is body and the default limit is 1. Text, attributes, and controls are truncated. ax adds an observation for one container. page.$eval reads the first CSS match. page.$$eval reads every match. await sdk.extractTable(page,{selector,header:true}) reads one table snapshot into columns and rows. The first row names columns unless header:false. Also returns coverage, source_url, snapshot_id, truncated, and captured_rows. captured_rows counts raw snapshot rows, including a header. truncated means that snapshot was cut, not that a remote dataset is finished. await sdk.keep(rows,{source?,scope?}) copies rows onto a handle you assign to globalThis. See help('sdk.keep').",
    display:
      "display(await page.screenshot({selector?})) or display(await page.screenshot({clip:{x,y,width,height}})). Display a screenshot in the same call. Images are returned separately from text.",
    help: 'help() is this index. help("page.read") shows that call. await help("session") lists saved names, pages, and subscriptions. Example: help("page.read")',
    "browser.pages":
      "await browser.pages() returns [{id,url,title,main}]. Example: return await browser.pages()",
    "browser.page":
      "browser.page(id) returns the Page for an id from browser.pages() or opened_tabs. Example: const child = browser.page(id)",
    "browser.newPage":
      'await browser.newPage(url?) returns a new Page. Example: const child = await browser.newPage("https://example.test")',
    "page.goto":
      'await page.goto(url) returns navigation details. Finished navigation means the document has loaded. Later content uses page.wait({selector}). Example: await page.goto("https://example.test")',
    "page.info": "await page.info() returns url and title in one call. Example: return await page.info()",
    "page.url":
      "await page.url() calls info() again and returns the url string. Omit await and you do not get the string. Example: return await page.url()",
    "page.title":
      "await page.title() calls info() again and returns the title string. Omit await and you do not get the string. Example: return await page.title()",
    "page.close":
      "await child.close() releases a page from browser.newPage or browser.page(id). Example: await child.close()",
    "page.cdp.send":
      'await page.cdp.send(name, params?) returns the protocol result. name is a command from help("page.cdp"). Example: return await page.cdp.send("Page.getLayoutMetrics")',
    "page.cdp.subscribe":
      'await page.cdp.subscribe(event, params?) returns {id, read, close}. read() returns {events, dropped}. Example: const sub = await page.cdp.subscribe("Page.frameNavigated")',
    "page.network.watch":
      'const sub = await page.network.watch({url?}) subscribes to Network.responseReceived. Start it before the click. await sub.read() returns {events, dropped}. Example: const sub = await page.network.watch({url:"**/api/**"})',
    "page.mouse.move":
      "await page.mouse.move(x, y) moves to viewport CSS pixels. Example: await page.mouse.move(5, 6)",
    "page.mouse.click":
      "await page.mouse.click(x, y) clicks viewport CSS pixels. Example: await page.mouse.click(5, 6)",
    "page.mouse.wheel":
      "await page.mouse.wheel(deltaX, deltaY, x?, y?) scrolls at viewport CSS pixels. x and y default to 0. Example: await page.mouse.wheel(0, 100, 5, 6)",
    "page.keyboard.press":
      'await page.keyboard.press(key) presses a named key in the focused control. Example: await page.keyboard.press("Enter")',
    "page.keyboard.type":
      'await page.keyboard.type(text) types into the focused control. Example: await page.keyboard.type("Ada")',
    "page.locator.click":
      'await page.locator(css | {role,name,within?}).click({hold_ms?,verify?}) clicks one target. hold_ms is 0–10000; omit it for a normal click. verify is a page.wait condition. Inspect form.event for validation errors and verification.matched for the expected result before another write. Example: await page.locator("#save").click({verify:{selector:"#saved"}})',
    "page.locator.fill":
      'await page.locator(target).fill(text, {verify?}) fills one field. Example: await page.locator("#name").fill("Ada")',
    "page.locator.press":
      'await page.locator(target).press(key, {verify?}) presses one named key. Example: await page.locator("#name").press("Enter")',
    "page.locator.select":
      'await page.locator(target).select(valueOrValues, {verify?}) selects native option values. Example: await page.locator("#color").select("red")',
    "page.locator.hover":
      'await page.locator(target).hover({verify?}) moves onto one target. Example: await page.locator("#menu").hover()',
    "page.locator.scroll":
      'await page.locator(target).scroll(deltaY, deltaX?) scrolls and returns the actual delta. Example: await page.locator("#list").scroll(200)',
    "page.locator.read":
      'await page.locator(css).read(options?) reads that CSS target. A {role,name} locator has no read(). Limits match help("page.read"). Example: return await page.locator("#total").read()',
    "page.locator.waitFor":
      'await page.locator(css).waitFor(options?) waits on that CSS target. A {role,name} locator has no waitFor(). Example: await page.locator("#ready").waitFor({state:"visible"})',
    "page.locator.count":
      'await page.locator(css).count() returns how many elements match, including 0. CSS only. Invalid CSS is invalid_selector. It does not extend the lifetime of observation references. Example: return await page.locator(".title").count()',
    "page.locator.screenshot":
      'await page.locator(css).screenshot() captures that element on the top-level page. A frame locator has no screenshot(). Example: display(await page.locator("#chart").screenshot())',
    "sdk.inspect":
      'await sdk.inspect(page, {selector?, limit?, include?}) samples DOM nodes. selector defaults to body and limit defaults to 1. Text, attributes, and controls are truncated. include "ax" adds one container observation. Example: return await sdk.inspect(page, {selector:".product", limit:1})',
    "sdk.extractTable":
      'await sdk.extractTable(page, {selector?, header?}) reads one loaded table into columns and rows. Also returns coverage, source_url, snapshot_id, truncated, and captured_rows. header defaults to true. Copy rows with sdk.keep before mapping them. Example: const table = await sdk.extractTable(page, {selector:"#orders"})',
    "sdk.keep":
      "globalThis.rows = sdk.keep(rows, {source?, scope?}) copies a JSON array before filter, sort, map, or return. rows may be extractTable().rows, a page.$$eval list, or an array page.evaluate already returned. " +
      "The handle's JSON form is {count, source?, scope?, sample, sample_limit:" +
      SAMPLE_ROWS +
      "}. source and scope are copied only when you pass own strings of at most " +
      META_TEXT_MAX +
      " characters. They count toward the sample and query JSON budgets. at(index) returns one {index, value}. slice(start, end) and pick(indexes) return {count, rows, limit:" +
      QUERY_ROWS_MAX +
      "}. " +
      "Store at most " +
      KEEP_JSON_MAX +
      " JSON characters or it throws and stores nothing. A query copies at most " +
      QUERY_ROWS_MAX +
      " rows and " +
      QUERY_JSON_MAX +
      " JSON characters, including source and scope. A sample whose JSON would pass " +
      SAMPLE_JSON_MAX +
      " characters is omitted instead of cut. Strings are not shortened. query_limited means this reply was capped. " +
      "Assign the handle to globalThis. A local variable ends with the call. reset:true, session end, or server restart drops it. Navigation does not. Page results can reach QuickJS within the " +
      evaluationReceiptLimit +
      " UTF-8 JSON transfer limit. Example: globalThis.orders = sdk.keep(table.rows, {source: table.source_url, scope: table.snapshot_id}); return orders.slice(0, 2)",
    "sdk.keep.at":
      "kept.at(index) returns {index, value} for one stored row. index is an integer from 0 through count-1. value is a copy. A row larger than the 24000-character host preview can still be stored; return one field if the exec result is value_truncated. Example: return orders.at(0)",
    "sdk.keep.slice":
      "kept.slice(start?, end?) returns original rows for that range. Indexes stay the capture positions. At most " +
      QUERY_ROWS_MAX +
      " rows and " +
      QUERY_JSON_MAX +
      " JSON characters. An oversized row throws and the store is unchanged. Example: return orders.slice(0, 3)",
    "sdk.keep.pick":
      "kept.pick([index, ...]) returns those original rows in the requested order, with the same limits as slice. Example: return orders.pick([0, 2])",
    "page.frameLocator.locator":
      'page.frameLocator(css).locator(css | {role,name,within?}) returns a locator in that frame. CSS supports read(), waitFor(), and count(). No screenshot(). Example: page.frameLocator("#form").locator("#save")',
  };
  const frameExamples: Record<string, string> = {
    read: 'return await page.frameLocator("#form").read()',
    wait: 'await page.frameLocator("#form").wait({selector:"#ready"})',
    evaluate: 'return await page.frameLocator("#form").evaluate(() => document.title)',
    $eval: 'return await page.frameLocator("#form").$eval(".title", (el) => (el.textContent || "").trim())',
    $$eval: 'return await page.frameLocator("#form").$$eval(".title", (els) => els.length)',
  };
  for (const name of Object.keys(frameExamples))
    helpTopics["page.frameLocator." + name] =
      "await page.frameLocator(css)." +
      name +
      '(...) uses that same-origin frame. Same return and limits as help("page.' +
      name +
      '"). Example: ' +
      frameExamples[name];
  const frameActions: Record<string, string> = {
    click: 'await page.frameLocator("#form").locator("button").click()',
    fill: 'await page.frameLocator("#form").locator("#name").fill("Ada")',
    press: 'await page.frameLocator("#form").locator("#name").press("Enter")',
    select: 'await page.frameLocator("#form").locator("#color").select("red")',
    hover: 'await page.frameLocator("#form").locator("#menu").hover()',
    scroll: 'await page.frameLocator("#form").locator("#list").scroll(200)',
    read: 'return await page.frameLocator("#form").locator("#total").read()',
    waitFor: 'await page.frameLocator("#form").locator("#ready").waitFor({state:"visible"})',
    count: 'return await page.frameLocator("#form").locator(".title").count()',
  };
  for (const name of Object.keys(frameActions))
    helpTopics["page.frameLocator.locator." + name] =
      "await page.frameLocator(css).locator(target)." +
      name +
      '(...) follows help("page.locator.' +
      name +
      '") in that frame. A frame locator has no screenshot(). Example: ' +
      frameActions[name];
  const locatorShape = mainPage.locator("body");
  const frameShape = mainPage.frameLocator("iframe");
  const frameLocatorShape = frameShape.locator("body");
  // Method names only. Looking up an unknown topic must not call keep().
  const keepShape = { count: 0, at() {}, slice() {}, pick() {}, toJSON() {} };
  function topicText(key: string): string | undefined {
    if (!Object.prototype.hasOwnProperty.call(helpTopics, key)) return undefined;
    const value = helpTopics[key];
    return typeof value === "string" ? value : undefined;
  }
  const builtins = new Set(Object.getOwnPropertyNames(globalThis));
  function help(topic = "") {
    if (topic === "session") {
      const globals = Object.keys(globalThis)
        .filter((key) => !builtins.has(key))
        .map((key) => {
          const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
          return {
            name: key,
            type: descriptor && "value" in descriptor ? typeof descriptor.value : "accessor",
          };
        });
      // Tabs and subscriptions may disappear outside the VM, e.g. when DevTools detaches.
      return api("pages").then(({ pages, subscriptions }) => {
        const summary = { globals, pages, subscriptions };
        console.log(summary);
        return summary;
      });
    }
    const index =
      'help("page.read") shows one call. await help("session") lists saved names, pages, and subscriptions. ' +
      "browser.pages(), browser.page(id), browser.newPage(url?). " +
      "page.info(), page.url(), page.title(), page.goto(url), page.read(), page.observe(), page.act(), page.wait(), page.sleep(ms), page.evaluate(), page.$eval(), page.$$eval(), page.locator(), page.frameLocator(), page.screenshot(), page.close(). " +
      "page.cdp.send, page.network.watch, page.mouse, page.keyboard. sdk.inspect(), sdk.extractTable(), sdk.keep(rows), display(). " +
      "Web APIs run inside page.evaluate. Assign sdk.keep to globalThis before filter, sort, map, or return. timeout_ms defaults to 20000 and max is 120000. On error check failed_step or last_completed_step before repeating any input.";
    function publish(text: string) {
      console.log(text);
      return text;
    }
    if (!topic) return publish(index);
    const manual = topicText(topic);
    if (manual) return publish(manual);
    if (topic.startsWith("page.cdp.")) {
      const rest = topic.slice("page.cdp.".length);
      if (commands.indexOf(rest) !== -1)
        return publish(
          rest +
            ' is a CDP command. await page.cdp.send("' +
            rest +
            '", params) supplies the parameters that command requires. See help("page.cdp").',
        );
      if (events.indexOf(rest) !== -1)
        return publish(
          rest +
            ' is a CDP event. await page.cdp.subscribe("' +
            rest +
            '", {url?}) records it. See help("page.cdp").',
        );
    }
    if (topic === "page.network.watch.read" || topic === "page.cdp.subscribe.read")
      return publish(
        "await sub.read() returns {events, dropped} since the last read. Empty means nothing yet. Example: return await sub.read()",
      );
    if (topic === "page.network.watch.close" || topic === "page.cdp.subscribe.close")
      return publish("await sub.close() releases the subscription. Example: await sub.close()");
    function walk(object: unknown, parts: string[], index: number): { found: boolean; value: unknown } {
      let current = object;
      for (let cursor = index; cursor < parts.length; cursor++) {
        if (current == null || (typeof current !== "object" && typeof current !== "function"))
          return { found: false, value: undefined };
        const part = parts[cursor]!;
        if (!Object.prototype.hasOwnProperty.call(current, part)) return { found: false, value: undefined };
        current = (current as Record<string, unknown>)[part];
      }
      return { found: true, value: current };
    }
    const parts = topic.split(".");
    let resolved: { found: boolean; value: unknown } = { found: false, value: undefined };
    if (parts[0] === "page" && parts[1] === "locator" && parts.length > 2)
      resolved = walk(locatorShape, parts, 2);
    else if (parts[0] === "page" && parts[1] === "frameLocator" && parts[2] === "locator" && parts.length > 3)
      resolved = walk(frameLocatorShape, parts, 3);
    else if (parts[0] === "page" && parts[1] === "frameLocator" && parts.length > 2)
      resolved = walk(frameShape, parts, 2);
    else if (parts[0] === "sdk" && parts[1] === "keep" && parts.length > 2)
      resolved = walk(keepShape, parts, 2);
    else if (parts[0] === "page") resolved = walk(mainPage, parts, 1);
    else if (parts[0] === "browser") resolved = walk(browser, parts, 1);
    else if (parts[0] === "sdk") resolved = walk(sdkApi, parts, 1);
    else if (topic === "display") resolved = { found: true, value: display };
    else if (topic === "help") resolved = { found: true, value: help };
    if (resolved.found && typeof resolved.value === "function") {
      const dot = topic.lastIndexOf(".");
      const parent = dot === -1 ? "" : topic.slice(0, dot);
      return publish(
        topic +
          " is a real method and has no manual entry. " +
          (parent ? 'help("' + parent + '").' : "help()."),
      );
    }
    if (resolved.found) return publish(topic + " is a real property, not a method.");
    if (topic === "page.$" || topic === "$")
      return publish(
        topic +
          ' is unknown. There is no page.$. Try page.$eval or page.locator. Example: return await page.$eval(".title", (el) => (el.textContent || "").trim())',
      );
    const dot = topic.lastIndexOf(".");
    const parent = dot === -1 ? "" : topic.slice(0, dot);
    const name = dot === -1 ? topic : topic.slice(dot + 1);
    const listed: string[] = [];
    const prefix = parent ? parent + "." : "";
    const siblings: string[] = [];
    for (const key of Object.keys(helpTopics)) {
      if (prefix ? key.startsWith(prefix) : key.indexOf(".") === -1) {
        const rest = prefix ? key.slice(prefix.length) : key;
        if (rest && rest.indexOf(".") === -1) siblings.push(rest);
      }
    }
    const close = siblings.filter((sibling) => near(name, sibling));
    if (close.length === 1) listed.push(parent ? parent + "." + close[0] : close[0]!);
    else if (topic.indexOf("frameLocator") !== -1 && topicText("page.locator." + name))
      listed.push("page.locator." + name);
    else if (topicText("page." + name)) listed.push("page." + name);
    else if (topicText("page.locator." + name)) listed.push("page.locator." + name);
    else {
      const hits: string[] = [];
      for (const key of Object.keys(helpTopics)) {
        const mark = key.lastIndexOf(".");
        const leaf = mark === -1 ? key : key.slice(mark + 1);
        if (leaf === name || near(name, leaf)) hits.push(key);
      }
      hits.sort((a, b) => a.length - b.length);
      const best = hits[0];
      if (best && (hits.length === 1 || best.length < hits[1]!.length)) listed.push(best);
      else if (parent && topicText(parent)) listed.push(parent);
    }
    let text = topic + " is unknown.";
    if (listed.length === 1) text += ' Try help("' + listed[0] + '").';
    else text += " Try help().";
    return publish(text);
  }
  function near(left: string, right: string) {
    if (left === right || Math.abs(left.length - right.length) > 1) return false;
    const a = left.toLowerCase();
    const b = right.toLowerCase();
    if (a === b) return true;
    if (a.length === b.length) {
      let diffs = 0;
      let swap = false;
      for (let index = 0; index < a.length; index++) {
        if (a[index] !== b[index]) {
          diffs++;
          if (index + 1 < a.length && a[index] === b[index + 1] && a[index + 1] === b[index]) swap = true;
        }
      }
      return diffs === 1 || (diffs === 2 && swap);
    }
    const longer = a.length > b.length ? a : b;
    const shorter = a.length > b.length ? b : a;
    let skipped = 0;
    for (let i = 0, j = 0; i < longer.length && j < shorter.length;) {
      if (longer[i] === shorter[j]) {
        i++;
        j++;
      } else {
        skipped++;
        i++;
        if (skipped > 1) return false;
      }
    }
    return true;
  }
  const bindings = {
    browser,
    page: mainPage,
    sdk: sdkApi,
    display,
    help,
  };
  for (const [key, value] of Object.entries(bindings))
    Object.defineProperty(globalThis, key, { value, configurable: false, writable: false });
}

// tsx decorates named functions with __name in development. QuickJS runs the
// same self-contained factory as the production bundle, without Node globals.
export const browserSdkSource = `{
  const __name = fn => fn;
  (${installBrowserSdk.toString()})(invoke, __display, ${JSON.stringify(browserCdpCommands)}, ${JSON.stringify(browserCdpEvents)}, ${JSON.stringify(`${BROWSER_EVALUATE_RESULT_BYTES / 1024} KiB`)});
}`;
