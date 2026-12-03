import "./webview-compat";
import React, { useEffect, useRef, useState } from "react";
import "./styles.css";
import { scanDeviceKey } from "./scan-device-key";
import { capabilityStatus, type Capability, type CapabilityState, connectionLabel } from "./capability-state";
import { createRoot } from "react-dom/client";
import type { defaultConfig } from "@tamagui/config/v6";
import { selectionStyles } from "@tamagui/config/v6-base";
import { Button, Input, Separator, TamaguiProvider, Text, XStack, YStack, createTamagui } from "tamagui";

// Vite embeds the upstream tokens and light theme family used by the app.
declare const __ANDROID_TAMAGUI_CONFIG__: typeof defaultConfig;
const config = createTamagui({
  ...__ANDROID_TAMAGUI_CONFIG__,
  settings: { ...__ANDROID_TAMAGUI_CONFIG__.settings, selectionStyles },
});
const ink = "#171A20";
const secondary = "#535E6C";
const line = "#E1E6EC";
const blue = "#0066DD";
const sky = "#EDF4FF";
const white = "#FFFFFF";
const surface = "#FAFAFA";
const neutral = "#F1F3F6";

function Dot({ color = blue }) {
  return <YStack aria-hidden width={6} height={6} borderRadius={6} backgroundColor={color} />;
}

const capabilities = [
  { key: "screen", name: "屏幕观察" },
  { key: "input", name: "触控与文本输入" },
  { key: "files", name: "文件读写" },
] as const;

function DeviceRow({
  title,
  detail,
  trailing,
  variant = "settings",
  onPress,
  disabled,
  label,
}: {
  title: string;
  detail?: string;
  trailing?: React.ReactNode;
  variant?: "settings" | "capability" | "home";
  onPress?: () => void;
  disabled?: boolean;
  label?: string;
}) {
  const Row = onPress ? "button" : "div";
  return (
    <Row
      className={`device-row device-row-${variant}`}
      type={onPress ? "button" : undefined}
      aria-label={label}
      aria-disabled={disabled}
      disabled={disabled}
      onClick={onPress}
    >
      <span className="device-row-text">
        <span>{title}</span>
        {detail && <span className="device-row-detail">{detail}</span>}
      </span>
      {trailing ??
        (onPress && !disabled && (
          <span className="device-row-chevron" aria-hidden>
            ›
          </span>
        ))}
    </Row>
  );
}

function CapabilityRow({
  name,
  description,
  checked,
  onChange,
}: {
  name: string;
  description: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <DeviceRow
      title={name}
      detail={description}
      variant="capability"
      trailing={
        <button
          type="button"
          className="capability-switch"
          role="switch"
          aria-label={name}
          aria-checked={checked}
          onClick={() => onChange(!checked)}
        />
      }
    />
  );
}

type DeviceState = CapabilityState & {
  type: "state";
  bound: boolean;
  server: string;
  standbyEnabled: boolean;
  standbyActive: boolean;
  batteryUnrestricted: boolean;
  accessibilityActive: boolean;
  model: string;
  androidVersion: string;
  appVersion: string;
};
type UpdateState = {
  type: "update";
  status: "idle" | "checking" | "latest" | "available" | "error";
  version?: string;
  message?: string;
};

type Request =
  | {
      type:
        | "ready"
        | "batterySettings"
        | "accessibility"
        | "directory"
        | "revokeDirectory"
        | "unbind"
        | "exit"
        | "checkUpdate"
        | "updateNotes"
        | "downloadUpdate";
    }
  | { type: "bind"; address: string; key: string }
  | { type: "standby"; enabled: boolean }
  | { type: "access"; allowed: boolean }
  | { type: "capability"; name: Capability; enabled: boolean };
type Reply =
  | DeviceState
  | UpdateState
  | { type: "bound" | "back" | "bindingCancelled" | "unbound" | "stopScan" }
  | { type: "error"; message: string };

declare global {
  interface Window {
    aBridgeNative?: {
      postMessage: (message: string) => void;
      onmessage: ((event: MessageEvent<string>) => void) | null;
    };
  }
}

function send(request: Request) {
  window.aBridgeNative?.postMessage(JSON.stringify(request));
}

type Panel = "permissions" | "unbind";

function DeviceDialog({
  panel,
  close,
  state,
}: {
  panel: Panel | null;
  close: () => void;
  state: DeviceState;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (panel && !element?.open) element?.showModal();
    if (!panel && element?.open) element.close();
  }, [panel]);
  const permissions = panel === "permissions";
  const confirming = panel === "unbind";
  function run(request: Request) {
    close();
    send(request);
  }
  return (
    <dialog
      ref={dialog}
      className="device-dialog"
      aria-labelledby="device-dialog-title"
      aria-describedby="device-dialog-description"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        )
          close();
      }}
    >
      <YStack gap={12}>
        <Text id="device-dialog-title" color={ink} fontWeight="700" fontSize={20}>
          {permissions ? "能力设置" : "解除本机绑定？"}
        </Text>
        <Text id="device-dialog-description" color={secondary} fontSize={13}>
          {permissions
            ? "本机授权与生效状态"
            : "此设备将立即停止接收 aBridge 操作。离线时还需在 Server 管理台撤销旧设备。"}
        </Text>
        {permissions ? (
          <YStack borderWidth={1} borderColor={line} borderRadius={12} overflow="hidden">
            {capabilities.map(({ key, name }) => (
              <CapabilityRow
                key={key}
                name={name}
                description={capabilityStatus(state, key) ?? "已生效"}
                checked={state.enabledCapabilities.includes(key)}
                onChange={(enabled) => send({ type: "capability", name: key, enabled })}
              />
            ))}
          </YStack>
        ) : (
          <Button
            height={44}
            color="#A5262B"
            backgroundColor="#FFF1F1"
            onPress={() => run({ type: "unbind" })}
          >
            解除绑定
          </Button>
        )}
        <Button
          height={44}
          borderWidth={0}
          backgroundColor={neutral}
          color={ink}
          fontSize={14}
          onPress={close}
        >
          {confirming ? "取消" : "完成"}
        </Button>
      </YStack>
    </dialog>
  );
}

function BindingForm({
  state,
  editing,
  cancel,
  pending,
  scanning,
  setScanning,
  bind,
}: {
  state: DeviceState;
  editing: boolean;
  cancel: () => void;
  pending: boolean;
  scanning: boolean;
  setScanning: (value: boolean) => void;
  bind: (address: string, key: string) => void;
}) {
  const [address, setAddress] = useState(state.server);
  const [key, setKey] = useState("");
  const [validation, setValidation] = useState("");
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (!scanning || !video.current) return;
    return scanDeviceKey(
      video.current,
      (value) => {
        setKey(value);
        setValidation("");
        setScanning(false);
      },
      (message) => {
        setValidation(message);
        setScanning(false);
      },
    );
  }, [scanning, setScanning]);
  const cleartext = /^http:\/\//i.test(address.trim());
  function submit() {
    const cleanAddress = address.trim();
    const cleanKey = key.trim();
    if (!cleanAddress) {
      setValidation("请填写服务器地址");
      return;
    }
    setValidation("");
    (document.activeElement as HTMLElement | null)?.blur();
    bind(cleanAddress, cleanKey);
  }
  if (scanning)
    return (
      <YStack gap={12}>
        <Text color={ink}>请将管理台的设备凭证二维码对准相机</Text>
        <video
          ref={video}
          muted
          playsInline
          aria-label="扫码取景框"
          style={{ width: "100%", maxHeight: "60vh", background: "#171717" }}
        />
        <Button height={48} onPress={() => setScanning(false)}>
          取消扫码
        </Button>
      </YStack>
    );
  return (
    <YStack gap={12}>
      {!editing && (
        <Text color={ink} fontSize={27} fontWeight="750">
          连接设备
        </Text>
      )}
      <Text color={ink} fontSize={14}>
        服务器地址
      </Text>
      <Input
        id="server"
        aria-label="服务器地址"
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        value={address}
        onChangeText={setAddress}
        placeholder="https://bridge.example.com"
        minHeight={48}
      />
      {cleartext && (
        <YStack gap={2}>
          <Text color="#A5262B" fontSize={13} aria-live="polite">
            HTTP 连接未加密。建议使用 HTTPS。
          </Text>
          <Button
            height={44}
            alignSelf="flex-start"
            backgroundColor="transparent"
            borderWidth={0}
            color={blue}
            onPress={() => setAddress(address.trim().replace(/^http:\/\//i, "https://"))}
          >
            改为 HTTPS
          </Button>
        </YStack>
      )}
      <Text color={ink} fontSize={14}>
        Device Key（可选）
      </Text>
      <Input
        id="device-key"
        aria-label="Device Key"
        value={key}
        placeholder="服务器允许免 Key 时留空"
        onChangeText={setKey}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect={false}
        type="password"
        minHeight={48}
      />
      <Button
        height={48}
        disabled={pending}
        onPress={() => {
          setValidation("");
          setScanning(true);
        }}
      >
        扫码填写 Device Key
      </Button>
      {validation && (
        <Text color="#A5262B" aria-live="polite">
          {validation}
        </Text>
      )}
      <Button
        height={48}
        backgroundColor={pending ? neutral : blue}
        borderWidth={0}
        color={pending ? secondary : white}
        disabled={pending}
        onPress={submit}
      >
        {pending ? "绑定中" : "绑定设备"}
      </Button>
      {editing && (
        <Button height={44} onPress={cancel}>
          取消
        </Button>
      )}
    </YStack>
  );
}

function SettingsSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <YStack gap={7}>
      <Text color={secondary} fontSize={13} fontWeight="600" marginHorizontal={4}>
        {title}
      </Text>
      <YStack backgroundColor={white} borderWidth={1} borderColor={line} borderRadius={12}>
        {children}
      </YStack>
    </YStack>
  );
}

function SettingsRow({
  title,
  detail,
  onPress,
  disabled,
}: {
  title: string;
  detail?: string;
  onPress?: () => void;
  disabled?: boolean;
}) {
  return <DeviceRow title={title} detail={detail} onPress={onPress} disabled={disabled} />;
}

function AccessScreen() {
  const [state, setState] = useState<DeviceState>();
  const [panel, setPanel] = useState<Panel | null>(null);
  const [editing, setEditing] = useState(false);
  const [settings, setSettings] = useState(false);
  const [updatePage, setUpdatePage] = useState(false);
  const [update, setUpdate] = useState<UpdateState>({ type: "update", status: "idle" });
  const [scanning, setScanning] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  function back() {
    setError("");
    if (scanning) setScanning(false);
    else if (panel) setPanel(null);
    else if (editing) setEditing(false);
    else if (updatePage) setUpdatePage(false);
    else if (settings) setSettings(false);
    else send({ type: "exit" });
  }

  useEffect(() => {
    const bridge = window.aBridgeNative;
    if (!bridge) return;
    bridge.onmessage = ({ data }) => {
      const message = JSON.parse(data) as Reply;
      if (message.type === "state") {
        setState(message);
        if (!message.bound) setEditing(false);
      } else if (message.type === "update") {
        setUpdate(message);
      } else if (message.type === "bound") {
        setError("");
        setPending(false);
        setEditing(false);
        setSettings(false);
      } else if (message.type === "unbound") {
        setError("");
        setPending(false);
        setEditing(false);
        setSettings(false);
        setUpdatePage(false);
        setPanel(null);
      } else if (message.type === "stopScan") {
        setScanning(false);
      } else if (message.type === "bindingCancelled") {
        setPending(false);
      } else if (message.type === "error") {
        setError(message.message);
        setPending(false);
      } else if (message.type === "back") {
        back();
      }
    };
    send({ type: "ready" });
    return () => {
      bridge.onmessage = null;
    };
  }, [panel, editing, settings, updatePage, scanning]);

  const allowed = state?.agentAllowed ?? false;
  const effective = state ? capabilities.filter(({ key }) => capabilityStatus(state, key) === null) : [];
  const needsKey = state?.connection === "KeyRequired";
  const needsRebind = state?.connection === "Revoked" || needsKey;
  const action = needsRebind
    ? needsKey
      ? "填写 Device Key"
      : "重新绑定"
    : state?.connection === "ServiceUnavailable" && !allowed
      ? "打开无障碍设置"
      : allowed
        ? "暂停 Agent 操作"
        : "允许 Agent 操作";
  function primary() {
    setError("");
    if (needsRebind) setEditing(true);
    else if (state?.connection === "ServiceUnavailable" && !allowed) send({ type: "accessibility" });
    else send({ type: "access", allowed: !allowed });
  }

  return (
    <YStack
      maxWidth={480}
      marginHorizontal="auto"
      width="100%"
      minHeight="100vh"
      backgroundColor={surface}
      paddingTop={10}
      paddingHorizontal={20}
      paddingBottom={24}
    >
      <XStack minHeight={49} justifyContent="space-between" alignItems="center" marginBottom={19}>
        {settings || editing ? (
          <XStack gap={8} alignItems="center">
            <Button
              backgroundColor="transparent"
              borderWidth={0}
              height={44}
              width={44}
              aria-label="返回"
              color={blue}
              fontSize={26}
              onPress={back}
            >
              ‹
            </Button>
            <Text color={ink} fontSize={20} fontWeight="700">
              {editing ? (state?.bound ? "修改连接" : "连接设备") : updatePage ? "应用更新" : "设置"}
            </Text>
          </XStack>
        ) : (
          <XStack gap={7} alignItems="center">
            <img src="./bridge.svg" width="24" height="17" alt="" />
            <Text color={ink} fontSize={21} fontWeight="700">
              aBridge
            </Text>
          </XStack>
        )}
        {state && !settings && !editing && !scanning && (
          <Button
            aria-label="设置"
            height={44}
            paddingHorizontal={10}
            borderWidth={0}
            backgroundColor="transparent"
            color={blue}
            fontSize={13}
            fontWeight="600"
            onPress={() => {
              setError("");
              setSettings(true);
            }}
          >
            设置
          </Button>
        )}
      </XStack>

      {error && (
        <Text color="#A5262B" aria-live="polite" marginBottom={12}>
          {error}
        </Text>
      )}
      {!state ? (
        <Text color={secondary}>正在载入设备状态</Text>
      ) : settings && !editing ? (
        updatePage && update.status === "available" ? (
          <YStack gap={15}>
            <YStack
              backgroundColor={white}
              borderColor={line}
              borderWidth={1}
              borderRadius={12}
              padding={16}
              gap={9}
            >
              <Text color={ink} fontSize={22} fontWeight="700">
                发现新版本
              </Text>
              <Text color={blue} fontWeight="600">
                可更新至 {update.version}
              </Text>
              <Text color={secondary} fontSize={13}>
                当前版本 {state.appVersion}
              </Text>
              <Button
                backgroundColor="transparent"
                borderWidth={0}
                alignSelf="flex-start"
                color={blue}
                onPress={() => send({ type: "updateNotes" })}
              >
                查看更新说明
              </Button>
            </YStack>
            <Button
              backgroundColor={blue}
              color={white}
              height={48}
              onPress={() => send({ type: "downloadUpdate" })}
            >
              下载更新
            </Button>
            <Text color={secondary} fontSize={13} aria-live="polite">
              {update.message ?? "下载后打开 APK，由 Android 安装器确认更新。"}
            </Text>
          </YStack>
        ) : (
          <YStack gap={19}>
            <SettingsSection title="连接">
              <SettingsRow
                title="服务器地址"
                detail={state.bound ? state.server : "尚未绑定"}
                onPress={() => setEditing(true)}
              />
              {state.bound && state.server.startsWith("http://") && (
                <Text color="#A5262B" fontSize={12} marginHorizontal={14} marginBottom={8}>
                  HTTP 连接未加密
                </Text>
              )}
              <Separator borderColor={line} />
              <SettingsRow title={connectionLabel[state.connection]} />
            </SettingsSection>
            <SettingsSection title="后台待命">
              <CapabilityRow
                name="熄屏保持连接"
                description="开启常驻通知并提高后台连接稳定性，会增加耗电"
                checked={state.standbyEnabled}
                onChange={(enabled) => send({ type: "standby", enabled })}
              />
              {state.standbyEnabled && (
                <>
                  {!state.standbyActive && (
                    <Text color={secondary} fontSize={12} marginHorizontal={14} marginBottom={8}>
                      待命未生效，请检查无障碍和系统后台设置。
                    </Text>
                  )}
                  <Separator borderColor={line} />
                  <SettingsRow
                    title="电池优化"
                    detail={state.batteryUnrestricted ? "已允许不受限制" : "允许后台运行可改善熄屏连接"}
                    onPress={() => send({ type: "batterySettings" })}
                  />
                </>
              )}
            </SettingsSection>
            <SettingsSection title="权限">
              <SettingsRow title="Agent 能力" onPress={() => setPanel("permissions")} />
              <Separator borderColor={line} />
              <SettingsRow
                title="工作目录"
                detail={state.directoryAuthorized ? "已授权，点击更换" : "未授权"}
                onPress={() => send({ type: "directory" })}
              />
              {state.directoryAuthorized && (
                <SettingsRow title="撤销目录授权" onPress={() => send({ type: "revokeDirectory" })} />
              )}
              <Separator borderColor={line} />
              <SettingsRow
                title="无障碍设置"
                detail={state.accessibilityActive ? "已开启" : "未开启"}
                onPress={() => send({ type: "accessibility" })}
              />
            </SettingsSection>
            <SettingsSection title="应用">
              <SettingsRow title="aBridge 版本" detail={`当前版本 ${state.appVersion}`} />
              <Separator borderColor={line} />
              <SettingsRow
                title={
                  update.status === "checking"
                    ? "正在检查更新…"
                    : update.status === "available"
                      ? "查看可用更新"
                      : "检查更新"
                }
                detail={
                  update.status === "latest"
                    ? "已是最新版本"
                    : update.status === "error"
                      ? update.message
                      : undefined
                }
                disabled={update.status === "checking"}
                onPress={() =>
                  update.status === "available" ? setUpdatePage(true) : send({ type: "checkUpdate" })
                }
              />
            </SettingsSection>
            {state.bound && (
              <Button
                backgroundColor="transparent"
                borderWidth={0}
                alignSelf="flex-start"
                color="#A5262B"
                onPress={() => setPanel("unbind")}
              >
                解除设备绑定
              </Button>
            )}
          </YStack>
        )
      ) : !state.bound || editing ? (
        <BindingForm
          key={editing ? "edit" : "bind"}
          state={state}
          editing={editing}
          pending={pending}
          scanning={scanning}
          setScanning={setScanning}
          cancel={() => {
            setEditing(false);
            setError("");
          }}
          bind={(address, key) => {
            setError("");
            setPending(true);
            send({ type: "bind", address, key });
          }}
        />
      ) : (
        <>
          <XStack alignItems="center" justifyContent="space-between" gap={10} marginBottom={15}>
            <YStack flex={1} minWidth={0}>
              <Text color={ink} fontSize={23} fontWeight="750">
                {state.model}
              </Text>
              <Text color={secondary} fontSize={12}>
                Android {state.androidVersion}
              </Text>
            </YStack>
            <XStack
              alignItems="center"
              gap={6}
              paddingHorizontal={8}
              paddingVertical={5}
              borderRadius={8}
              backgroundColor={state.connection === "Online" ? sky : neutral}
            >
              <Dot color={state.connection === "Online" ? blue : "#718098"} />
              <Text color={state.connection === "Online" ? blue : secondary} fontSize={12} fontWeight="600">
                {connectionLabel[state.connection]}
              </Text>
            </XStack>
          </XStack>
          <YStack backgroundColor={white} borderWidth={1} borderColor={line} borderRadius={16} padding={17}>
            <Text color={secondary} fontSize={13} fontWeight="600" marginBottom={9}>
              操作权限
            </Text>
            <XStack alignItems="center" gap={8} minHeight={34}>
              <Dot color={allowed && state.connection === "Online" ? blue : "#718098"} />
              <Text aria-live="polite" color={ink} fontWeight="750" fontSize={24}>
                {allowed ? "Agent 访问已开启" : "Agent 访问已关闭"}
              </Text>
            </XStack>

            <Button
              aria-label={action}
              height={48}
              borderWidth={0}
              borderRadius={10}
              marginTop={13}
              backgroundColor={blue}
              color={white}
              fontWeight="650"
              onPress={primary}
            >
              {action}
            </Button>
          </YStack>
          <DeviceRow
            title="Agent 能力"
            detail={
              effective.map(({ name }) => name).join("、") ||
              (state.connection === "Online" ? "查看状态" : connectionLabel[state.connection])
            }
            label="设置 Agent 能力"
            variant="home"
            onPress={() => {
              setError("");
              setPanel("permissions");
            }}
          />
        </>
      )}
      {state && <DeviceDialog panel={panel} close={() => setPanel(null)} state={state} />}
    </YStack>
  );
}

const root = createRoot(document.getElementById("root")!);

function connectNative(event: MessageEvent) {
  if (event.data !== "aBridgeNative" || event.ports.length !== 1) return;
  window.removeEventListener("message", connectNative);
  window.aBridgeNative = event.ports[0];
  render();
}

function render() {
  root.render(
    <TamaguiProvider config={config} defaultTheme="light">
      <AccessScreen />
    </TamaguiProvider>,
  );
}

window.addEventListener("message", connectNative);
