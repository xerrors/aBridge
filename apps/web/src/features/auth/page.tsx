import { useEffect, useState } from "preact/hooks";
import { Brand } from "../../components/brand.js";
import { Field, Form } from "../../components/forms.js";
import type { AuthPhase } from "./session.js";
/** 保留设备绑定入口，不转发其他查询中的凭据或外部返回地址。 */
export function oidcLoginPath(search: string, hash: string): string {
  const returnTo = /^\?authorize=[A-Za-z0-9_-]{1,160}$/.test(search) ? "/" + search : "/" + hash;
  return "/api/auth/oidc/login?return_to=" + encodeURIComponent(returnTo);
}
export function ExternalLogin() {
  const [oidcEnabled, setOidcEnabled] = useState(false);
  useEffect(() => {
    let active = true;
    void fetch("/api/auth/oidc/config")
      .then((response) => (response.ok ? response.json() : null))
      .then((value: unknown) => {
        if (active && value && typeof value === "object" && "enabled" in value && value.enabled === true)
          setOidcEnabled(true);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  return oidcEnabled ? (
    <a class="button" href={oidcLoginPath(window.location.search, window.location.hash)}>
      使用统一账户登录
    </a>
  ) : null;
}
function LoginVisual() {
  return (
    <div class="login-visual" aria-hidden="true">
      <img src="/static/login-bridge-studio.webp" alt="" />
    </div>
  );
}
export function Authentication({
  phase,
  notice,
  authenticate,
}: {
  phase: AuthPhase;
  notice: string;
  authenticate: (data: FormData) => Promise<void>;
}) {
  if (phase === "loading")
    return (
      <main class="login-wrap" id="main" tabIndex={-1}>
        <div class="login-loading" role="status">
          <Brand />
          <p class="muted">正在加载管理台…</p>
        </div>
      </main>
    );
  return (
    <main class="login-wrap" id="main" tabIndex={-1}>
      <div class="login-shell">
        <LoginVisual />
        <section class="login-form" aria-labelledby="login-title">
          <div class="login-inner">
            <Brand />
            <div class="login-heading">
              <h1 id="login-title">登录管理台</h1>
              <p>管理你的设备、Agent 授权与操作记录</p>
            </div>
            <ExternalLogin />
            <Form label="登录" onSubmit={authenticate}>
              <Field name="username" label="账户" />
              <Field name="password" label="密码" type="password" minLength={1} passwordPurpose="current" />
            </Form>
            {notice && (
              <p class="error" role="alert">
                {notice}
              </p>
            )}
          </div>
        </section>
      </div>
    </main>
  );
}
