import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const installer = "install-browser-client.sh";
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
const archive = `abridge-client-browser-${version}-linux.tar.gz`;
const linuxOnly = process.platform !== "linux" && "Linux installer and release tools";
const origin = "https://bridge.fixture.invalid";
const binding = { browser_origin: origin, device_id: "fixture-browser", revision: 0 };
const marker = "# Managed by the aBridge browser installer\n";

function put(path: string, content: string, executable = false) {
  mkdirSync(resolve(path, ".."), { recursive: true });
  writeFileSync(path, content, { mode: executable ? 0o755 : 0o600 });
}

function packageFixture(directory: string) {
  for (const file of [
    "package.json",
    "LICENSE",
    "abridge-client-browser",
    "abridge_browser.py",
    "abridge_connect.py",
    "SKILL.md",
    "requirements.txt",
    installer,
  ]) {
    const relative = file === "package.json" || file === "LICENSE" ? file : `apps/browser-client/${file}`;
    const destination = join(directory, relative);
    mkdirSync(resolve(destination, ".."), { recursive: true });
    cpSync(join(root, relative), destination);
  }
  put(join(directory, "dist/browser/manifest.json"), '{"name":"fixture extension"}\n');
  mkdirSync(join(directory, "dist/releases"), { recursive: true });
  symlinkSync(join(root, "node_modules"), join(directory, "node_modules"), "dir");
  mkdirSync(join(directory, "tools"));
  symlinkSync(
    join(root, "tools/package-browser-client.ts"),
    join(directory, "tools/package-browser-client.ts"),
  );
  execFileSync(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), join(root, "tools/package-browser-client.ts")],
    {
      cwd: directory,
    },
  );
  return join(directory, ".local/release/browser-client", installer);
}

// Execute the actual workflow shell blocks; YAML parsing here only selects indentation-delimited steps.
const workflow = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
function workflowRun(name: string) {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.ok(start >= 0, `Missing workflow step: ${name}`);
  const run = lines.findIndex((line, index) => index > start && line === "        run: |");
  assert.ok(run > start);
  const body: string[] = [];
  for (let index = run + 1; lines[index]?.startsWith("          "); index++)
    body.push(lines[index].slice(10));
  return body.join("\n");
}

function shell(command: string, directory: string, env: NodeJS.ProcessEnv = {}) {
  return spawnSync("bash", ["-c", command], {
    cwd: directory,
    env: { ...process.env, LC_ALL: "C", GITHUB_REF_NAME: `v${version}`, ...env },
    encoding: "utf8",
    timeout: 20_000,
  });
}

function succeeded(result: ReturnType<typeof shell>) {
  assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
}

test("browser CLI recovers pending approvals and validates launch options", { skip: linuxOnly }, () => {
  execFileSync("python3", [
    "-I",
    "-B",
    join(root, "tools/tests/browser-connect.py"),
    join(root, "apps/browser-client/abridge-client-browser"),
  ]);
});

test(
  "browser package generates an executable installer and release uploads verified assets",
  { skip: linuxOnly },
  () => {
    const directory = mkdtempSync(join(tmpdir(), "abridge-browser-package-"));
    try {
      const generated = packageFixture(directory);
      // Repack an existing non-executable output, not just a newly created file.
      chmodSync(generated, 0o600);
      succeeded(shell(workflowRun("Build Linux browser distribution"), directory));
      const source = readFileSync(generated, "utf8");
      const digest = createHash("sha256")
        .update(readFileSync(join(directory, "dist/releases", archive)))
        .digest("hex");
      assert.doesNotMatch(source, /@[A-Z_]+@/);
      assert.ok(source.includes(`local version='${version}'`));
      assert.ok(source.includes(`local archive_sha256='${digest}'`));
      assert.equal(statSync(generated).mode & 0o777, 0o755);
      execFileSync("bash", ["-n", generated]);
      assert.match(execFileSync(generated, ["--help"], { encoding: "utf8" }), /用法/);
      function member(name: string) {
        return execFileSync(
          "tar",
          ["-xOf", join(directory, "dist/releases", archive), `abridge-client-browser/${name}`],
          { encoding: "utf8" },
        );
      }
      assert.equal(member("version").trim(), version);
      assert.equal(member("adapter_api").trim(), "1");
      assert.equal(
        member("abridge_connect.py"),
        readFileSync(join(root, "apps/browser-client/abridge_connect.py"), "utf8"),
      );
      const skill = member("SKILL.md");
      assert.ok(skill.includes(version));
      assert.match(skill, /--install-only/);
      assert.doesNotMatch(skill, /@VERSION@/);
      assert.equal(
        member("abridge_browser.py"),
        readFileSync(join(root, "apps/browser-client/abridge_browser.py"), "utf8"),
      );
      assert.equal(
        member("extension/manifest.json"),
        readFileSync(join(directory, "dist/browser/manifest.json"), "utf8"),
      );

      const upload = workflow
        .split("          name: release-Linux\n")[1]
        ?.split("          if-no-files-found:")[0];
      assert.ok(upload);
      const patterns = upload
        .split("\n")
        .filter((line) => line.startsWith("            "))
        .map((line) => line.trim());
      const uploaded = new Set(patterns.flatMap((pattern) => globSync(pattern, { cwd: directory })));
      for (const asset of [archive, `${archive}.sha256`, installer, `${installer}.sha256`]) {
        assert.ok(uploaded.has(`dist/releases/${asset}`), `${asset} must reach release-Linux`);
      }
      const artifact = join(directory, "artifact");
      mkdirSync(artifact);
      for (const file of uploaded) cpSync(join(directory, file), join(artifact, basename(file)));

      for (const corrupt of [false, true]) {
        const workspace = join(directory, corrupt ? "corrupt" : "valid");
        const linux = join(workspace, "linux-client");
        cpSync(artifact, join(workspace, "release"), { recursive: true });
        mkdirSync(linux, { recursive: true });
        for (const target of ["aarch64-unknown-linux-musl", "x86_64-unknown-linux-musl"]) {
          const name = `abridge-client-${version}-${target}.tar.gz`;
          execFileSync("tar", ["-czf", join(linux, name), "-C", directory, "LICENSE"]);
          succeeded(shell(`sha256sum -- '${name}' > '${name}.sha256'`, linux));
        }
        if (corrupt)
          writeFileSync(join(workspace, "release", installer), source + "# corrupted after upload\n");
        const result = shell(workflowRun("Prepare Linux release assets"), linux, {
          GITHUB_WORKSPACE: workspace,
        });
        if (corrupt) {
          assert.notEqual(result.status, 0);
          assert.match(result.stdout + result.stderr, /install-browser-client\.sh: FAILED/);
          continue;
        }
        succeeded(result);
        const release = join(workspace, "release");
        const sums = readFileSync(join(release, "SHA256SUMS"), "utf8");
        assert.ok(sums.includes(`  ${installer}\n`));
        succeeded(shell("sha256sum --check --strict SHA256SUMS", release));
        succeeded(shell(`sha256sum --check --strict '${installer}.sha256'`, release));
        const bin = join(workspace, "bin");
        put(
          join(bin, "gh"),
          '#!/usr/bin/python3\nimport json, os, sys\nopen(os.environ["GH_CAPTURE"], "w").write(json.dumps(sys.argv[1:]))\n',
          true,
        );
        const capture = join(workspace, "gh-args.json");
        succeeded(
          shell(workflowRun("Create GitHub release"), workspace, {
            PATH: `${bin}:${process.env.PATH}`,
            GH_CAPTURE: capture,
          }),
        );
        const args = JSON.parse(readFileSync(capture, "utf8")) as string[];
        for (const name of [installer, `${installer}.sha256`, archive, `${archive}.sha256`, "SHA256SUMS"])
          assert.ok(args.includes(`release/${name}`));
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test("installer default profile uses the passwd account home instead of HOME", { skip: linuxOnly }, () => {
  const source = readFileSync(join(root, "apps/browser-client", installer), "utf8");
  const expected = execFileSync(
    "/usr/bin/python3",
    [
      "-I",
      "-c",
      'import os, pathlib, pwd; print(pathlib.Path(pwd.getpwuid(os.getuid()).pw_dir) / ".local/state/abridge-client-browser")',
    ],
    { encoding: "utf8" },
  ).trim();
  const result = spawnSync(
    "bash",
    [
      "-c",
      source.slice(0, source.lastIndexOf('\nmain "$@"')) +
        '\nresolve_environment /usr/bin/python3 "$FIXTURE_CONFIG" /fixture/nonexistent.service ""',
    ],
    {
      env: {
        ...process.env,
        HOME: "/fixture/not-passwd-home",
        ABRIDGE_BROWSER_HOME: undefined,
        FIXTURE_CONFIG: "LoadState=not-found\nFragmentPath=\nEnvironment=",
      },
      encoding: "utf8",
    },
  );
  succeeded(result);
  assert.equal(result.stdout.split("\n")[0], `ABRIDGE_BROWSER_HOME=${expected}`);
});

const pythonFixture = `#!/usr/bin/python3
import os, pwd, runpy, sys, types
pwd.getpwuid = lambda uid: types.SimpleNamespace(pw_dir=os.environ["FIXTURE_ACCOUNT_HOME"])
args = sys.argv[1:]
assert args.pop(0) == "-I"
if args[0] == "-c":
    sys.argv = ["-c", *args[2:]]
    exec(args[1])
else:
    sys.argv = args
    runpy.run_path(args[0], run_name="__main__")
`;

const launcherFixture = `import contextlib, json, os, pathlib, pwd, runpy, sys, time, types
pwd.getpwuid = lambda uid: types.SimpleNamespace(pw_dir=os.environ["FIXTURE_ACCOUNT_HOME"])
home = pathlib.Path(os.environ.get("ABRIDGE_BROWSER_HOME") or pathlib.Path(pwd.getpwuid(os.getuid()).pw_dir) / ".local/state/abridge-client-browser")
home.mkdir(mode=0o700, parents=True, exist_ok=True)
api = types.ModuleType("playwright.sync_api")
api.Error = RuntimeError
api.sync_playwright = None
sys.modules["playwright"] = types.ModuleType("playwright")
sys.modules["playwright.sync_api"] = api
loaded = runpy.run_path(os.environ["FIXTURE_LAUNCHER"])
g = loaded["main"].__globals__
adapter = g["adapter"]
def event(action):
    with (home / "events").open("a") as out: out.write(action + "\\n")
@contextlib.contextmanager
def playwright():
    try: yield None
    finally: time.sleep(0.4) # lock remains held after a successful stop response
@contextlib.contextmanager
def page(context): yield None
class Browser:
    def on(self, event, callback): pass
    def close(self): pass
    def cookies(self, url): pass
def profile_status(page, timeout=5):
    data = json.loads((home / "profile.json").read_text())
    return {**data, "server": data["browser_origin"], "platform_revision": data["revision"],
            "configured": True, "connected": not data.get("revoked", False)}
def device_request(origin, path, body=None, key=None):
    if key != "fixture-new-key": raise ValueError("invalid fixture key")
    return {"id": "fixture-browser", "kind": "browser", "capabilities": ["browser"]}
def activate_binding(context, home, binding, *, token=None, key=None):
    if key is not None:
        data = json.loads((home / "profile.json").read_text()) if (home / "profile.json").exists() else {}
        (home / "profile.json").write_text(json.dumps({**data, **binding, "revoked": False}))
        adapter.save_binding(home, binding)
        event("bound-new-key")
g.update(sync_playwright=playwright, open_browser=lambda *args, **kwargs: Browser())
adapter.connection_page = page
adapter.profile_status = profile_status
adapter.device_request = device_request
adapter.activate_binding = activate_binding
action = sys.argv[1]
event(action)
if action in {"run", "_serve"}: (home / "server.pid").write_text(str(os.getpid()))
if action == "stop" and os.environ.get("FIXTURE_STOP_FAIL"): sys.exit(1)
if action in {"run", "_serve"} and os.environ.get("FIXTURE_RUNTIME_REVOKE") and (home / "profile.json").exists():
    # 模拟原有服务启动时发现撤销、删除 binding.json 并退出。
    if json.loads((home / "profile.json").read_text()).get("revoked"):
        (home / "binding.json").unlink(missing_ok=True)
        sys.exit(1)
try: g["main"]()
except (RuntimeError, OSError, ValueError, KeyError, TypeError) as exc:
    print(str(exc), file=sys.stderr)
    sys.exit(1)
`;

const systemctlFixture = `#!/usr/bin/python3
import fcntl, json, os, pathlib, shlex, subprocess, sys, time
account = pathlib.Path(os.environ["FIXTURE_ACCOUNT"])
state = account / "service-environment.json"
environment = json.loads(state.read_text())
manager = [word for word in os.environ.get("FIXTURE_MANAGER_ENVIRONMENT", "").splitlines() if "=" in word]
service_env = dict(os.environ)
service_env.pop("ABRIDGE_BROWSER_HOME", None)
service_env.update(word.split("=", 1) for word in manager)
service_env.update(word.split("=", 1) for word in environment)
home = pathlib.Path(service_env.get("ABRIDGE_BROWSER_HOME") or pathlib.Path(os.environ["FIXTURE_ACCOUNT_HOME"]) / ".local/state/abridge-client-browser")
args = sys.argv[1:]
with (account / "systemctl-events").open("a") as out: out.write(" ".join(args) + "\\n")
service = "abridge-browser.service"
unit = pathlib.Path(os.environ["XDG_CONFIG_HOME"]) / "systemd/user" / service
def show_quote(word):
    escaped = {chr(34), chr(92), chr(96), "$"}
    if not any(char in escaped or char in " *?[]'()<>|&;!" for char in word): return word
    return chr(34) + "".join((chr(92) if char in escaped else "") + char for char in word) + chr(34)
if "show-environment" in args:
    print("\\n".join(manager))
    sys.exit(0)
if "show" in args:
    if "--property=Version" in args: print("fixture")
    else:
        fragment = os.environ.get("FIXTURE_FRAGMENT") or (str(unit) if unit.exists() else "")
        print("LoadState=" + ("loaded" if fragment else "not-found"))
        print("FragmentPath=" + fragment)
        print("DropInPaths=" + os.environ.get("FIXTURE_DROPINS", ""))
        if not os.environ.get("FIXTURE_ENVIRONMENT_MISSING"):
            print("Environment=" + os.environ.get("FIXTURE_ENVIRONMENT_OUTPUT", " ".join(map(show_quote, environment)) if fragment else ""))
    sys.exit(0)
if "is-active" in args: sys.exit(0 if os.environ.get("FIXTURE_ACTIVE") else 3)
if "stop" in args:
    if os.environ.get("FIXTURE_SERVICE_STOP_FAIL"): sys.exit(1)
    result = subprocess.run([sys.executable, "-I", os.environ["FIXTURE_CLIENT"], "stop"], env=service_env)
    if result.returncode == 0:
        # systemctl stop waits for process exit, unlike the launcher's socket acknowledgement.
        with (home / "profile.lock").open("a") as lock: fcntl.flock(lock, fcntl.LOCK_EX)
    sys.exit(result.returncode)
if "restart" in args:
    if (home / "control.sock").exists():
        subprocess.run([sys.executable, "-I", os.environ["FIXTURE_CLIENT"], "stop"], env=service_env, check=True)
        for _ in range(100):
            if not (home / "control.sock").exists(): break
            time.sleep(0.01)
        time.sleep(0.5)
    child = subprocess.Popen([sys.executable, "-I", os.environ["FIXTURE_CLIENT"], os.environ.get("FIXTURE_MODE", "run")],
        env=service_env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        start_new_session=True, close_fds=True)
    for _ in range(100):
        if (home / "control.sock").exists(): sys.exit(0)
        if child.poll() is not None:
            # Type=exec 加上 Restart=on-failure：进程崩溃后服务仍算已启动。
            sys.exit(0 if os.environ.get("FIXTURE_RUNTIME_REVOKE") else 1)
        time.sleep(0.02)
    sys.exit(1)
if "daemon-reload" in args:
    environment = [word.replace("%%", "%") for line in unit.read_text().splitlines()
                   if line.startswith("Environment=") for word in shlex.split(line[len("Environment="):])]
    state.write_text(json.dumps(environment))
    sys.exit(0)
if "enable" in args: sys.exit(0)
sys.exit("unexpected fixture systemctl command")
`;

const terminalFixture = `import errno, os, pty, select, signal, sys, time
pid, fd = pty.fork()
if pid == 0: os.execvpe("bash", ["bash", sys.argv[1], sys.argv[2]], os.environ)
out = bytearray()
sent = False
deadline = time.monotonic() + 15
try:
    while True:
        if time.monotonic() > deadline: raise TimeoutError("installer timed out")
        if select.select([fd], [], [], 0.1)[0]:
            try: data = os.read(fd, 65536)
            except OSError as exc:
                if exc.errno == errno.EIO: break
                raise
            if not data: break
            out.extend(data)
            if not sent and b"Browser Device Key:" in out:
                os.write(fd, os.environ.get("FIXTURE_KEY", "fixture-new-key").encode() + b"\\n")
                sent = True
    _, status = os.waitpid(pid, 0)
    sys.stdout.buffer.write(out)
    sys.exit(os.waitstatus_to_exitcode(status))
finally:
    os.close(fd)
    try: os.kill(pid, signal.SIGKILL)
    except ProcessLookupError: pass
`;

// 产品保护会拒绝位于外来 service cgroup 的存活进程；CI runner 正是这种情况，只跳过依赖它的场景。
function foreignServiceGroups() {
  const uid = process.getuid?.();
  if (uid === undefined) return [];
  let content: string;
  try {
    content = readFileSync("/proc/self/cgroup", "utf8");
  } catch {
    return [];
  }
  const groups = content
    .split("\n")
    .flatMap((line) => line.split(":").slice(2).join(":").split("/"))
    .filter(
      (group) =>
        group.endsWith(".service") && group !== `user@${uid}.service` && group !== "abridge-browser.service",
    );
  return [...new Set(groups)];
}

// 这些场景在 validate_runtime 之前已被拒绝，必须在任何 cgroup 下继续执行。
const rejectedBeforeRuntime = [
  "differentHome",
  "missingEnvironment",
  "malformedEnvironment",
  "custom",
  "fragment",
  "dropins",
  "platform",
  "otherOrigin",
];

function needsAcceptedLiveProcess(scenario: Record<string, unknown>) {
  return Boolean(scenario.running) && !rejectedBeforeRuntime.some((flag) => scenario[flag]);
}

test(
  "installer binding lifecycle protects live profiles and custom services",
  { skip: linuxOnly || (process.getuid?.() === 0 && "Installer requires non-root") },
  async (t) => {
    const directory = mkdtempSync("/tmp/abridge-bi-");
    try {
      const generated = packageFixture(directory);
      const scenarios = [
        { name: "install without a terminal or binding", installOnly: true, expected: 0 },
        {
          name: "first install prefers explicit profile over manager defaults",
          installOnly: true,
          managerEnvironment: ["ABRIDGE_BROWSER_HOME=/fixture/other"],
          expected: 0,
        },
        {
          name: "first install inherits the manager profile when omitted",
          installOnly: true,
          managerHome: true,
          omitHome: true,
          expected: 0,
        },
        { name: "install requires noninteractive sudo", installOnly: true, denySudo: true, expected: 1 },
        { name: "install preserves custom units", installOnly: true, custom: true, expected: 1 },
        {
          name: "install preserves managed profiles",
          installOnly: true,
          platform: true,
          bound: true,
          expected: 1,
        },
        {
          name: "upgrade keeps live binding and service environment",
          installOnly: true,
          managed: true,
          running: true,
          omitHome: true,
          expected: 0,
        },
        { name: "first binding", expected: 0, bind: true },
        { name: "existing stopped binding", bound: true, expected: 0 },
        { name: "existing ordinary running binding", running: true, expected: 0, stopped: true },
        { name: "existing installer service", running: true, managed: true, expected: 0 },
        {
          name: "custom home rerun without environment",
          running: true,
          managed: true,
          omitHome: true,
          expected: 0,
        },
        {
          name: "explicit different home preserves service",
          running: true,
          managed: true,
          differentHome: true,
          expected: 1,
        },
        {
          name: "revoked service with different home is untouched",
          running: true,
          revoked: true,
          managed: true,
          differentHome: true,
          expected: 1,
        },
        {
          name: "stopped service with different home is untouched",
          bound: true,
          managed: true,
          differentHome: true,
          expected: 1,
        },
        {
          name: "default home first binding ignores HOME",
          defaultHome: true,
          omitHome: true,
          expected: 0,
          bind: true,
        },
        {
          name: "default home rerun ignores HOME",
          defaultHome: true,
          omitHome: true,
          running: true,
          managed: true,
          expected: 0,
        },
        {
          name: "default home rejects explicit different directory",
          defaultHome: true,
          running: true,
          managed: true,
          differentHome: true,
          expected: 1,
        },
        {
          name: "space path matches managed home",
          pathName: "state with spaces",
          running: true,
          managed: true,
          expected: 0,
        },
        {
          name: "percent specifiers stay literal",
          pathName: "state-%h-%%",
          running: true,
          managed: true,
          omitHome: true,
          expected: 0,
        },
        {
          name: "backslash and quotes stay literal",
          pathName: 'state-\\\\quoted"',
          running: true,
          managed: true,
          expected: 0,
        },
        {
          name: "dollar and backtick escaping stays literal",
          pathName: "state-\\\\$HOME-\\\\`value`",
          running: true,
          managed: true,
          expected: 0,
        },
        {
          name: "missing service environment is refused",
          running: true,
          managed: true,
          missingEnvironment: true,
          expected: 1,
        },
        {
          name: "malformed service environment is refused",
          running: true,
          managed: true,
          malformedEnvironment: true,
          expected: 1,
        },
        {
          name: "revoked ordinary process rebinds",
          running: true,
          revoked: true,
          expected: 0,
          bind: true,
          stopped: true,
        },
        {
          name: "revoked installer service rebinds",
          running: true,
          revoked: true,
          managed: true,
          expected: 0,
          bind: true,
          stopped: true,
        },
        { name: "custom unit is preserved", running: true, custom: true, expected: 1 },
        {
          name: "global custom unit is preserved",
          running: true,
          fragment: "/fixture/custom.service",
          expected: 1,
        },
        {
          name: "managed unit drop-in is preserved",
          running: true,
          managed: true,
          dropins: "/fixture/override.conf",
          expected: 1,
        },
        {
          name: "revoked platform browser is untouched",
          running: true,
          revoked: true,
          platform: true,
          expected: 1,
        },
        {
          name: "unbound platform supervisor is untouched even without binding metadata",
          running: true,
          platform: true,
          missingBinding: true,
          expected: 1,
        },
        {
          name: "revoked other-origin browser is untouched",
          running: true,
          revoked: true,
          otherOrigin: true,
          expected: 1,
        },
        {
          name: "failed stop prevents binding",
          running: true,
          revoked: true,
          stopFail: true,
          expected: 1,
          stopped: true,
        },
        {
          name: "failed systemd stop prevents binding",
          running: true,
          revoked: true,
          managed: true,
          serviceStopFail: true,
          expected: 1,
        },
        {
          name: "invalid new key leaves service stopped",
          running: true,
          revoked: true,
          managed: true,
          invalidKey: true,
          expected: 1,
          stopped: true,
        },
        {
          name: "existing service environment survives the unit rewrite",
          bound: true,
          managed: true,
          serviceEnvironment: ["PLAYWRIGHT_BROWSERS_PATH=/fixture/browsers", "XDG_CACHE_HOME=/fixture/cache"],
          keepEnvironment: ["PLAYWRIGHT_BROWSERS_PATH=/fixture/browsers", "XDG_CACHE_HOME=/fixture/cache"],
          expected: 0,
        },
        {
          name: "manager environment profile is not orphaned",
          bound: true,
          managed: true,
          omitHome: true,
          unitWithoutHome: true,
          managerHome: true,
          managerEnvironment: ["PLAYWRIGHT_BROWSERS_PATH=/fixture/manager-browsers"],
          keepEnvironment: ["PLAYWRIGHT_BROWSERS_PATH=/fixture/manager-browsers"],
          expected: 0,
        },
        {
          name: "runtime revoke after start rebinds",
          bound: true,
          runtimeRevoke: true,
          rebind: true,
          expected: 0,
          bind: true,
          stopped: true,
        },
        {
          name: "failed runtime rebind leaves no started service",
          bound: true,
          runtimeRevoke: true,
          rebind: true,
          invalidKey: true,
          expected: 1,
          stopped: true,
        },
      ];
      const foreignServices = foreignServiceGroups();
      for (const [index, scenario] of scenarios.entries()) {
        await t.test(
          scenario.name,
          {
            skip:
              foreignServices.length > 0 && needsAcceptedLiveProcess(scenario as Record<string, unknown>)
                ? `运行于外来 service cgroup（${foreignServices.join(", ")}），安装器按设计拒绝存活进程`
                : false,
          },
          () => {
            const account = join(directory, `account-${index}`);
            const accountHome = join(account, "passwd-home");
            const home = scenario.defaultHome
              ? join(accountHome, ".local/state/abridge-client-browser")
              : join(account, scenario.pathName ?? "state");
            const targetHome = scenario.differentHome ? join(account, "different-state") : home;
            const config = join(account, "config");
            const bin = join(account, "bin");
            const install = join(account, `.local/lib/abridge-client-browser-${version}`);
            mkdirSync(home, { recursive: true, mode: 0o700 });
            const client = join(install, "abridge-client-browser");
            const bundle = resolve(generated, "../abridge-client-browser");
            cpSync(join(bundle, "abridge-client-browser"), join(install, "launcher"));
            for (const module of ["abridge_browser.py", "abridge_connect.py"])
              cpSync(join(bundle, module), join(install, module));
            put(client, launcherFixture, true);
            put(join(install, ".installed"), "");
            mkdirSync(join(install, ".venv/bin"), { recursive: true });
            put(join(install, ".venv/bin/python"), pythonFixture, true);
            put(join(bin, "systemctl"), systemctlFixture, true);
            put(
              join(bin, "sudo"),
              `#!/usr/bin/python3
import sys
if sys.argv[1:-1] != ${scenario.installOnly ? '["-n","loginctl","enable-linger"]' : '["loginctl","enable-linger"]'}:
    sys.exit("unexpected sudo command")
sys.exit(${scenario.denySudo ? 1 : 0})
`,
              true,
            );
            put(join(bin, "uname"), '#!/usr/bin/python3\nprint("x86_64")\n', true);
            put(join(bin, "apt-get"), '#!/usr/bin/python3\nraise SystemExit("unexpected apt-get")\n', true);
            const unit = join(config, "systemd/user/abridge-browser.service");
            const environment = [
              ...(scenario.defaultHome || scenario.unitWithoutHome ? [] : [`ABRIDGE_BROWSER_HOME=${home}`]),
              ...(scenario.serviceEnvironment ?? []),
            ];
            const managerEnvironment = [
              ...(scenario.managerHome ? [`ABRIDGE_BROWSER_HOME=${home}`] : []),
              ...(scenario.managerEnvironment ?? []),
            ];
            put(join(account, "service-environment.json"), JSON.stringify(environment));
            const initialUnit = scenario.custom
              ? "# Custom service\n"
              : marker +
                "[Service]\n" +
                environment
                  .map((word) => `Environment=${JSON.stringify(word.replaceAll("%", "%%"))}\n`)
                  .join("");
            if (scenario.managed || scenario.custom) put(unit, initialUnit);
            const initial = {
              ...binding,
              revision: scenario.platform ? 7 : 0,
              browser_origin: scenario.otherOrigin ? "https://other.fixture.invalid" : origin,
            };
            const policy = { paused: true, capabilities: { browser: false }, login: "fixture-session" };
            if (scenario.bound || scenario.running) {
              put(join(home, "binding.json"), JSON.stringify(initial));
              put(join(home, "profile.json"), JSON.stringify({ ...initial, ...policy, revoked: false }));
            }
            if (scenario.runtimeRevoke)
              put(join(home, "profile.json"), JSON.stringify({ ...initial, ...policy, revoked: true }));
            const env: NodeJS.ProcessEnv = {
              ...process.env,
              HOME: account,
              XDG_CONFIG_HOME: config,
              ABRIDGE_BROWSER_HOME: scenario.omitHome ? undefined : targetHome,
              FIXTURE_ACCOUNT: account,
              FIXTURE_ACCOUNT_HOME: accountHome,
              FIXTURE_ENVIRONMENT_MISSING: scenario.missingEnvironment ? "1" : "",
              FIXTURE_MANAGER_ENVIRONMENT: managerEnvironment.join("\n"),
              PATH: `${bin}:${process.env.PATH}`,
              FIXTURE_CLIENT: client,
              FIXTURE_LAUNCHER: join(install, "launcher"),
              FIXTURE_MODE: scenario.missingBinding ? "_serve" : "run",
              FIXTURE_ACTIVE: scenario.managed ? "1" : "",
              FIXTURE_FRAGMENT: scenario.fragment ?? "",
              FIXTURE_DROPINS: scenario.dropins ?? "",
              FIXTURE_STOP_FAIL: scenario.stopFail ? "1" : "",
              FIXTURE_SERVICE_STOP_FAIL: scenario.serviceStopFail ? "1" : "",
              FIXTURE_RUNTIME_REVOKE: scenario.runtimeRevoke ? "1" : "",
              FIXTURE_KEY: scenario.invalidKey ? "bad-key" : "fixture-new-key",
            };
            if (scenario.malformedEnvironment)
              env.FIXTURE_ENVIRONMENT_OUTPUT = '"ABRIDGE_BROWSER_HOME=unterminated';
            try {
              if (scenario.running) {
                succeeded(shell("systemctl --user restart abridge-browser.service", account, env));
                if (scenario.missingBinding) rmSync(join(home, "binding.json"));
                if (scenario.revoked)
                  put(join(home, "profile.json"), JSON.stringify({ ...initial, ...policy, revoked: true }));
              }
              // Start setup events are irrelevant to the installer assertions.
              put(join(home, "events"), "");
              put(join(account, "systemctl-events"), "");
              const profileBefore = existsSync(join(home, "profile.json"))
                ? readFileSync(join(home, "profile.json"), "utf8")
                : undefined;
              const pidBefore = scenario.running ? readFileSync(join(home, "server.pid"), "utf8") : undefined;
              const result = spawnSync(
                scenario.installOnly ? "bash" : "/usr/bin/python3",
                scenario.installOnly
                  ? [generated, "--install-only"]
                  : ["-I", "-c", terminalFixture, generated, origin],
                { env, encoding: "utf8", timeout: 20_000 },
              );
              assert.equal(
                result.status,
                scenario.expected,
                result.error?.message ?? result.stdout + result.stderr,
              );
              const events = readFileSync(join(home, "events"), "utf8").trim().split("\n");
              const serviceEvents = readFileSync(join(account, "systemctl-events"), "utf8");
              if (scenario.installOnly) {
                assert.deepEqual(events, [""]);
                assert.doesNotMatch(serviceEvents, /--user (enable|restart|start|stop) /);
                if (scenario.expected === 0) {
                  assert.match(serviceEvents, /--user daemon-reload/);
                  assert.match(result.stdout, /connect --server .* --json/);
                  assert.ok(readFileSync(unit, "utf8").includes(`ABRIDGE_BROWSER_HOME=${home}`));
                } else {
                  assert.doesNotMatch(serviceEvents, /daemon-reload/);
                  if (scenario.custom) assert.equal(readFileSync(unit, "utf8"), initialUnit);
                  else assert.ok(!existsSync(unit));
                  if (scenario.denySudo) assert.match(result.stderr, /sudo -n/);
                }
                if (scenario.running || scenario.bound) {
                  assert.deepEqual(JSON.parse(readFileSync(join(home, "binding.json"), "utf8")), initial);
                  assert.equal(readFileSync(join(home, "profile.json"), "utf8"), profileBefore);
                } else assert.ok(!existsSync(join(home, "binding.json")));
                if (pidBefore) process.kill(Number(pidBefore), 0);
                return;
              }
              assert.equal(events.includes("bound-new-key"), scenario.bind ?? false);
              assert.equal(
                events.includes("bind"),
                (scenario.bind ?? false) || (scenario.invalidKey ?? false),
              );
              if (scenario.bind && scenario.running)
                assert.ok(events.indexOf("stop") < events.indexOf("bind"));
              if (scenario.stopped) assert.ok(events.includes("stop"));
              if (scenario.managed && scenario.revoked && !scenario.platform && !scenario.differentHome)
                assert.match(serviceEvents, /--user stop abridge-browser.service/);
              if (scenario.differentHome || scenario.missingEnvironment || scenario.malformedEnvironment) {
                assert.deepEqual(events, [""]);
                assert.doesNotMatch(serviceEvents, /--user stop /);
                assert.equal(readFileSync(unit, "utf8"), initialUnit);
                assert.equal(readFileSync(join(home, "profile.json"), "utf8"), profileBefore);
                if (scenario.differentHome) {
                  assert.match(result.stdout, /ABRIDGE_BROWSER_HOME 与已有服务的 Profile 不同/);
                  assert.ok(!existsSync(targetHome));
                }
                if (scenario.running) {
                  assert.equal(readFileSync(join(home, "server.pid"), "utf8"), pidBefore);
                  process.kill(Number(pidBefore), 0);
                }
              }
              if (scenario.expected === 0) {
                assert.match(result.stdout, /浏览器已上线/);
                assert.ok(existsSync(join(home, "control.sock")));
                assert.equal(
                  JSON.parse(readFileSync(join(home, "binding.json"), "utf8")).browser_origin,
                  origin,
                );
                if (scenario.running || scenario.bound) {
                  const profile = JSON.parse(
                    readFileSync(join(home, "profile.json"), "utf8"),
                  ) as typeof policy;
                  assert.equal(profile.paused, true);
                  assert.deepEqual(profile.capabilities, policy.capabilities);
                  assert.equal(profile.login, policy.login);
                }
                const installed = JSON.parse(
                  readFileSync(join(account, "service-environment.json"), "utf8"),
                ) as string[];
                assert.ok(installed.includes(`ABRIDGE_BROWSER_HOME=${home}`));
                for (const word of scenario.keepEnvironment ?? [])
                  assert.ok(installed.includes(word), `${word} must survive the unit rewrite`);
                if (scenario.managerHome)
                  assert.ok(!existsSync(join(accountHome, ".local/state/abridge-client-browser")));
              } else {
                if (!scenario.rebind)
                  assert.doesNotMatch(serviceEvents, /--user (enable|restart|daemon-reload) /);
                if (scenario.rebind) {
                  // 重新绑定失败后不得留下启动的服务。
                  assert.equal(
                    serviceEvents.match(/--user restart abridge-browser\.service/g)?.length ?? 0,
                    1,
                  );
                  assert.match(serviceEvents, /--user stop abridge-browser\.service/);
                  assert.ok(!existsSync(join(home, "control.sock")));
                }
                if (!scenario.stopped && !scenario.serviceStopFail) {
                  assert.ok(!events.includes("stop"));
                  assert.equal(existsSync(join(home, "control.sock")), scenario.running ?? false);
                  if (scenario.missingBinding) assert.ok(!existsSync(join(home, "binding.json")));
                  else
                    assert.deepEqual(JSON.parse(readFileSync(join(home, "binding.json"), "utf8")), initial);
                }
                if (scenario.custom) assert.equal(readFileSync(unit, "utf8"), "# Custom service\n");
                if (scenario.stopFail || scenario.serviceStopFail) assert.match(result.stdout, /无法停止/);
                if (scenario.invalidKey) assert.match(result.stdout, /绑定未完成，安装器未启动服务/);
              }
            } finally {
              // Kill only the fixture process, then wait for its real profile flock before removing files.
              for (const profileHome of new Set([
                home,
                targetHome,
                join(accountHome, ".local/state/abridge-client-browser"),
              ])) {
                if (!existsSync(join(profileHome, "server.pid"))) continue;
                const pid = Number(readFileSync(join(profileHome, "server.pid"), "utf8"));
                try {
                  process.kill(pid, "SIGTERM");
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
                }
                execFileSync(
                  "/usr/bin/python3",
                  [
                    "-I",
                    "-c",
                    'import fcntl, pathlib, sys\nwith (pathlib.Path(sys.argv[1]) / "profile.lock").open("a") as lock: fcntl.flock(lock, fcntl.LOCK_EX)\n',
                    profileHome,
                  ],
                  { timeout: 5_000 },
                );
              }
              rmSync(account, { recursive: true, force: true });
            }
          },
        );
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
