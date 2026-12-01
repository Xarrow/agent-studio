/** 后端 API 客户端（类型化 fetch 封装）。 */

import type { TimelineItem } from "@/lib/timeline";
import type {
  WorkPreview,
  BgProcInfo,
  BrowserRun,
  BrowserStep,
  SearchHit,
  SessionJob,
  EvalCompareRead,
  EvalRunDetail,
  EvalRunRead,
  EvalSuiteRead,
  AttentionRead,
  TicketItem,
  Delegation,
  TicketList,
  GuardrailsRead,
  FileAuditRow,
  AutoStartResult,
  RouteDecision,
  RouteRule,
  SkillLifecycle,
  TranscodeResult,
  WorkProbe,
  SkillRepoScan,
  SkillSource,
  SkillGroupList,
  SkillUpdate,
  RemoteSettings,
  UsageBucket,
  WorkflowAuto,
  ActivityList,
  Agent,
  AgentDefinition,
  Credential,
  CredentialChatResult,
  CredentialModelsResult,
  CredentialDetectResult,
  CredentialTestResult,
  DbDriverInfo,
  ExternalMemoryConfig,
  ExportSection,
  InstallJob,
  EnvRuntimes,
  ModelTestRecord,
  RemoteAgentCallRecord,
  RemoteAgentEventRecord,
  RemoteAgentParsed,
  KnowledgeCategory,
  KnowledgeDoc,
  KnowledgeTag,
  OrganizeDraft,
  OrganizeJob,
  KnowledgeMigration,
  KnowledgeStorage,
  DocTagLink,
  DocVersion,
  SkillDraft,
  RecallStats,
  PipelineDoc,
  RemoteAgentRecord,
  StudioPeer,
  StudioPeerAgent,
  StudioPeerRemote,
  DbStatus,
  DbTestResult,
  Issue,
  LlmCallPayload,
  Memory,
  MemoryExtractResult,
  MemoryPolicy,
  MemoryStats,
  McpProbeResult,
  McpServer,
  McpServerInput,
  Orchestration,
  OrchestrationDetail,
  OrchStep,
  Workflow,
  WorkflowGraph,
  WorkflowRunBrief,
  WorkflowRunResult,
  Provider,
  Run,
  RunDeleteResult,
  RunEvent,
  RunTrace,
  RuntimeCapabilities,
  Session,
  SessionDetail,
  Skill,
  Tool,
  UploadConfigRead,
  UploadItem,
} from "./types";

/** 内网/本机地址判定：这些主机名直连后端端口，不绕公网 */
/**
 * 访问口令（公网访问平台时需要）。
 *
 * 为什么口令存在前端、而不是让浏览器弹原生框：
 *   平台分两个域名（页面 dev.zeit.ccwu.cc / API dev-api.zeit.ccwu.cc）。
 *   浏览器的原生 Basic 认证弹窗是**按域名各弹一次**的，而且跨域 fetch
 *   **不会**自动带上缓存的口令 —— 靠浏览器原生弹窗根本走不通。
 *   所以改成：自己存、自己带，用户只需在页面上输一次。
 *
 * 内网直连（192.168.2.11:3000）后端不校验口令，本地开发完全不受影响。
 */
const TOKEN_KEY = "studio_access_token";

/** 认证失效时广播出去，由 AccessGate 弹输入框 */
export const AUTH_REQUIRED_EVENT = "studio:auth-required";

export function getAccessToken(): string {
  if (typeof window === "undefined") return "";
  const stored = window.localStorage.getItem(TOKEN_KEY);
  if (stored) return stored;
  // 兜底：前端 Basic 认证通过时，middleware 会写一个普通 cookie，
  // 让浏览器这边也能拿到口令去调 API —— 用户因此只需输一次口令。
  const m = document.cookie.match(/(?:^|;\s*)studio_token=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

export function setAccessToken(token: string): void {
  if (typeof window === "undefined") return;
  if (token) window.localStorage.setItem(TOKEN_KEY, token);
  else window.localStorage.removeItem(TOKEN_KEY);
  /* 同时写 cookie：**浏览器导航（刷新、直接输网址、新标签）带不上自定义头**，
     只存 localStorage 的结果是「过闸成功 → 一刷新又变成 401 白页」。
     后端 cookie 优先于 query，所以写一次之后 ?token= 就不再需要了。 */
  try {
    const base = `studio_token=${encodeURIComponent(token)}; path=/; max-age=2592000; samesite=lax`;
    const secure = window.location.protocol === "https:" ? "; secure" : "";
    document.cookie = token ? base + secure : "studio_token=; path=/; max-age=0; samesite=lax";
  } catch {
    /* 隐私模式写不了 cookie：退回 localStorage + ?token= 那条老路 */
  }
}

/**
 * 给 SSE 地址带上口令。
 *
 * **EventSource 无法自定义请求头** —— 所以流式接口（对话、Playground、Runs）
 * 只能通过查询参数传口令，否则这些页面会全部 401 断流。
 */
export function withToken(url: string): string {
  const t = getAccessToken();
  if (!t) return url;
  return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(t)}`;
}

/**
 * 后端 API 地址 —— **运行时**决定，绝不能构建时写死。
 *
 * 同一份构建产物要同时服务两种访问方式，而它们的正确地址完全不同：
 *
 *   ・内网直连 http://192.168.2.11:3000 → 后端 http://192.168.2.11:8848
 *     同网段直连最短，不用绕公网
 *   ・公网域名 https://dev.zeit.ccwu.cc → 后端 https://dev-api.zeit.ccwu.cc
 *     **必须是 HTTPS**：浏览器会以「混合内容」为由拦掉 HTTPS 页面发起的
 *     HTTP 请求 —— 这是硬拦截，跟内网通不通无关。
 *
 * 早先写死了内网 IP，结果公网打开页面时界面能显示、数据全部加载失败
 * （报错就是 `fetch 192.168.2.11:8848 失败`）。
 *
 * 注意：SSE（EventSource）也走这里，所以它必须能在浏览器里被调用，
 * 不能依赖只在服务端可用的配置。
 */
export function apiBase(): string {
  // 同源直连（默认）：页面由 FastAPI 同进程托管（单端口），API 就在同一 origin
  // —— 浏览器同源请求不触发 CORS，SSE/EventSource 也天然可用。
  // 仍保留 NEXT_PUBLIC_API_BASE 给「前后端分开部署」的形态（构建期内联）。
  if (process.env.NEXT_PUBLIC_API_BASE) return process.env.NEXT_PUBLIC_API_BASE;
  return "";
}

/**
 * 从错误响应里读出一句**人能看懂**的话。
 *
 * 为什么不能直接 `String(detail)`：FastAPI 的 422 返回的 detail 是**数组**
 * （每个元素是 {type, loc, msg, input} 的校验错误），`String()` 一下就成了
 * `[object Object]` —— 用户看到的就是这个，完全无从下手，而我们自己也丢了线索。
 * 这里把两种形状都处理掉：字符串原样用，数组拼成"字段 位置：原因"。
 */
function readErrorDetail(body: unknown, fallback: string): string {
  if (!body || typeof body !== "object") return fallback;
  const raw = (body as { detail?: unknown }).detail;
  if (typeof raw === "string" && raw.trim()) return raw;
  if (Array.isArray(raw)) {
    const parts = raw
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const o = item as { loc?: unknown[]; msg?: string; type?: string };
          const where = Array.isArray(o.loc)
            ? o.loc.filter((x) => x !== "body" && x !== "query").join(".")
            : "";
          const msg = o.msg || o.type || "参数不合法";
          return where ? `${where}：${msg}` : msg;
        }
        return "";
      })
      .filter(Boolean);
    if (parts.length) return parts.join("；");
  }
  // 兜底：把对象序列化出来，至少不是 [object Object]
  try {
    const json = JSON.stringify(raw ?? body);
    if (json && json !== "{}") return json.slice(0, 300);
  } catch {
    /* 序列化失败就退回原文本 */
  }
  return fallback;
}

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getAccessToken();
  // 上传（FormData）时**不能**自己设 Content-Type —— 必须让浏览器带 boundary
  const isForm = typeof FormData !== "undefined" && init?.body instanceof FormData;
  const res = await fetch(`${apiBase()}${path}`, {
    ...init,
    headers: {
      ...(isForm ? {} : { "Content-Type": "application/json" }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init?.headers ?? {}),
    },
    cache: "no-store",
  });

  // 口令失效/未提供 —— 广播出去让 AccessGate 弹输入框，而不是抛一个看不懂的错
  if (res.status === 401 && typeof window !== "undefined") {
    window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
  }

  if (res.status === 204) return undefined as T;

  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }

  if (!res.ok) {
    const detail = readErrorDetail(body, text || res.statusText);
    throw new ApiError(detail, res.status);
  }
  return body as T;
}

const post = <T>(p: string, body?: unknown) =>
  request<T>(p, { method: "POST", body: JSON.stringify(body ?? {}) });
const get = <T>(p: string) => request<T>(p);
const put = <T>(p: string, body?: unknown) =>
  request<T>(p, { method: "PUT", body: JSON.stringify(body ?? {}) });
const del = <T = void,>(p: string) => request<T>(p, { method: "DELETE" });


/** 一个浏览器驱动的自检结果：装好了 ≠ 能用 */
export type BrowserDriverVerify = {
  ok: boolean;
  problem?: string;
  hint?: string;
  missing?: string[];
  stderr?: string;
  sample?: string;
  checked_at?: number;
};

/** 一个浏览器驱动（系统装的或平台托管的） */
export type BrowserDriverRow = {
  kind: string;
  label: string;
  proto: string;
  version: string;
  path: string;
  source: string;
  dir?: string;
  size_mb?: number;
  active?: boolean;
  custom?: boolean;
  /** 设置里选的浏览器在本机找不到 → 实际回退系统 Chromium，界面要说清楚 */
  stale?: boolean;
  stale_reason?: string;
  configured_path?: string;
  /** 跨机迁移时自动纠正过：原路径（提示用） */
  corrected_from?: string;
  verify?: BrowserDriverVerify | Record<string, never>;
};

/** 浏览器插件（扩展）：装的是解压后的目录，启动时 --load-extension 带上 */
export type BrowserExtension = {
  dir: string;
  name: string;
  version: string;
  description?: string;
  manifest_version?: number;
  enabled: boolean;
  size?: number;
  installed_at?: number;
  /** 这个扩展能跑在哪：chrome | firefox | both */
  target?: "chrome" | "firefox" | "both" | string;
  /** 与当前在用的浏览器是否匹配（后端按 proto 算好） */
  usable?: boolean;
};

export type BrowserDriverEngine = {
  kind: string;
  label: string;
  proto: string;
  managed: boolean;
  note: string;
};

/**
 * 浏览器控制权状态 —— **后端给的唯一真相**。
 *
 * 徽章文字、按钮文字、底部文案都在服务端定：前端只渲染，不自己判断。
 * 之前"已暂停但顶部芯片显示运行中"就是因为两处各判各的。
 */
export type BrowserControlState = {
  session_id: string;
  /** none = 这个会话还没开过浏览器 */
  status: "none" | "agent" | "user" | "waiting_user" | "paused" | "closed";
  /** 阶段（唯一口径）：agent_running / agent_idle / user / waiting_user / paused / expired / none */
  phase?: "none" | "agent_running" | "agent_idle" | "user" | "waiting_user" | "paused" | "expired";
  phase_text?: string;
  holder: "agent" | "user" | "none";
  alive: boolean;
  badge: string;
  tone: "live" | "mine" | "warn" | "muted";
  button: string;
  button_action: "take" | "release" | "";
  hint: string;
  footer: string;
  /** 顶部运行条的覆盖文案（空串 = 用执行过程自己的文案） */
  run_bar?: string;
  /** 对话主底部那一行（空串 = 用默认的「助手正在执行…」） */
  chat_status?: string;
  /** 没有实时动作时面板的那一行（避免残留「等你登录」） */
  action_line?: string;
  /** 非 user 态下用户操作画面时显示的人话（点击处就地显示） */
  denied_hint?: string;
  url: string;
  title: string;
  reason: string;
  since: number;
  expires_at: number;
  round_ended: boolean;
  /** 现在有没有一轮真的在跑（交还后没人跑时徽章是"助手待命"） */
  running: boolean;
  can_click: boolean;
  /** 页面上的第一个可见输入框（空串=没有）。有的话提示用户直接在对话里说要填什么 */
  has_input?: string;
  /** 当前在用的浏览器驱动 + 画面推送方式（用户要求：页面上要提示用的驱动） */
  driver?: { label: string; version: string; proto: string; stream: string; smooth: boolean };
  run_id: string;
  /** 本轮浏览器步数（唯一口径；缩略条/右栏/浮层/刷新前后都读它） */
  step_count?: number;
  step_label?: string;
  /** 画面推流实测（WebRTC/兼容模式、fps、码率、延迟估算） */
  stream?: BrowserStreamState;
  /** 页面坐标系（永远是 1280×800 这类页面尺寸，不是画面像素）—— 点击换算要用它 */
  viewport?: { width: number; height: number };
};

/**
 * 画面推流状态 —— 服务端按 2s 一次把实测值推过来（SSE `browser_stream`）。
 * `mode=webrtc` 才是主链路；`jpeg` 是兼容模式（画面 5fps，但能操作）。
 */
export type BrowserStreamState = {
  mode: "webrtc" | "jpeg";
  state?: "connecting" | "live" | "failed" | "closed" | "off";
  reason?: string;
  fps: number;
  kbps: number;
  latency_ms: number;
  rtt_ms?: number;
  width?: number;
  height?: number;
  level?: number;
  ice?: string;
};

export type BrowserRtcConfig = {
  enabled: boolean;
  iceServers: RTCIceServer[];
  turn: boolean;
  target_fps: number;
  max_width: number;
  max_height: number;
  session_id: string;
};

export const api = {
  /* ── 浏览器驱动（环境配置）：装哪个、用哪个 ────────────────────── */
  browserDrivers: () =>
    request<{
      active: BrowserDriverRow;
      installed: BrowserDriverRow[];
      engines: BrowserDriverEngine[];
    }>("/api/browser-drivers"),
  browserVersions: (kind: string) =>
    request<{ kind: string; managed: boolean; stable?: string; note?: string; items: { version: string; url: string; stable: boolean }[] }>(
      `/api/browser-drivers/versions?kind=${encodeURIComponent(kind)}`,
    ),
  browserInstall: (kind: string, version: string, url: string) =>
    post<{ id: string }>("/api/browser-drivers/install", { kind, version, url }),
  browserInstallStatus: (id: string) => {
    return request<{
      id: string;
      status: string;
      phase: string;
      percent: number;
      error: string;
      path: string;
      verify?: BrowserDriverVerify;
    }>(`/api/browser-drivers/install/${id}`);
  },
  /** 真拉起跑一次：这台机器上它到底能不能用 */
  browserCheck: (path?: string, kind?: string) =>
    post<{ path: string; kind: string; verify: BrowserDriverVerify }>("/api/browser-drivers/check", {
      kind: kind ?? "",
      path: path ?? "",
    }),
  /** 补系统运行库：能自己装就装，装不了把命令交回来（全新机器常见） */
  browserInstallDeps: () =>
    post<{
      ok: boolean;
      needs_root: boolean;
      command: string;
      output: string;
      active?: BrowserDriverRow;
    }>("/api/browser-drivers/deps", {}),
  browserActivate: (row: { kind: string; path: string; version: string; source: string }) =>
    post<BrowserDriverRow>("/api/browser-drivers/active", row),
  browserReset: () => post<BrowserDriverRow>("/api/browser-drivers/active/reset", {}),
  browserUninstall: (kind: string, version: string) =>
    del<{ removed: string }>(`/api/browser-drivers/installed/${kind}/${version}`),
  /** 编排者的**平台内置职责定义**（Agents 页展示用；文案只存在后端一份，不复制） */
  orchestratorBrief: () => request<{ brief: string; abilities: string }>("/api/agents/orchestrator/brief"),
  /* ── MCP 服务器（注册 / 探测 / 绑定）────────────────────────────────── */
  mcpServers: (limit = 100) => request<McpServer[]>(`/api/mcp?limit=${limit}`),
  createMcpServer: (body: McpServerInput) => post<McpServer>("/api/mcp", body),
  updateMcpServer: (id: string, body: Partial<McpServerInput>) =>
    request<McpServer>(`/api/mcp/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteMcpServer: (id: string) =>
    request<void>(`/api/mcp/${id}`, { method: "DELETE" }),
  /** 重新探测已保存的服务器，结果（工具清单/成败）会写进去 */
  probeMcpServer: (id: string) =>
    post<McpServer>(`/api/mcp/${id}/probe`, {}),
  /** 保存前先试连（不落库）—— 让"连不上"在保存之前就暴露 */
  probeMcpDraft: (body: McpServerInput) => post<McpProbeResult>("/api/mcp/probe", body),
  /** 直接吃标准 mcpServers JSON（Claude Desktop / Cursor 那份粘进来即可），一次可多条 */
  importMcpServers: (payload: unknown) => post<McpServer[]>("/api/mcp/import", payload),

  // 健康
  health: () =>
    request<{ status: string; version: string; runtimes: string[] }>(
      "/api/health",
    ),

  // Provider 与 LLM 配置
  providers: () => request<Provider[]>("/api/providers"),
  /** 当前构建：版本号 / commit / 是否带未提交改动 / 启动时间 */
  version: () =>
    request<{
      build: number;
      version: string;
      commit: string;
      commit_source: string;
      commit_dirty: boolean;
      web_dist: string;
      web_files: number;
      started_at: number;
    }>("/api/version"),
  credentials: (provider?: string) =>
    request<Credential[]>(
      `/api/credentials${provider ? `?provider=${provider}` : ""}`,
    ),
  createCredential: (body: {
    default_model?: string | null;
    name: string;
    provider: string;
    api_key: string;
    base_url?: string | null;
  }) => post<Credential>("/api/credentials", body),
  updateCredential: (
    id: string,
    body: {
      name?: string;
      provider?: string;
      api_key?: string;
      base_url?: string | null;
      /** 空串 = 清空该字段 */
      default_model?: string;
    },
  ) => put<Credential>(`/api/credentials/${id}`, body),
  deleteCredential: (id: string) => del(`/api/credentials/${id}`),
  /**
   * 查看某个配置的**明文 API Key**。
   * 注意：这个接口没有额外鉴权 —— 谁能访问 API 谁就能拿到明文 key，
   * 所以不要在没有前置认证的情况下把平台暴露到公网。
   */
  revealCredentialKey: (id: string) =>
    request<{ id: string; name: string; api_key: string }>(`/api/credentials/${id}/key`),
  testCredential: (id: string, model?: string) =>
    post<CredentialTestResult>(`/api/credentials/${id}/test`, { model }),
  /**
   * 直接用这条凭据聊一句 —— **不经过任何 Agent**。
   *
   * 为什么要有它：配好模型要验证两件独立的事 ——「这把 key+端点+模型能不能
   * 对话」和「这个助手配得对不对」。混在一起测，报错分不清是哪一层。
   */
  credentialChat: (
    id: string,
    body: {
      model?: string;
      messages: { role: "system" | "user" | "assistant"; content: string }[];
    },
  ) => post<CredentialChatResult>(`/api/credentials/${id}/chat`, body),
  /** 探测某凭据下可用的模型清单（编辑配置时让用户挑模型） */
  credentialModels: (id: string) =>
    request<CredentialModelsResult>(`/api/credentials/${id}/models`),
  /** 粘贴即用：只给 Key，让服务端认服务商并验证（未保存） */
  detectCredential: (body: { api_key: string; provider?: string; base_url?: string | null }) =>
    post<CredentialDetectResult>("/api/credentials/detect", body),
  probeCredential: (body: {
    default_model?: string | null;
    name: string;
    provider: string;
    api_key: string;
    base_url?: string | null;
  }) => post<CredentialTestResult>("/api/credentials/probe", body),

  // 运行时
  /* ── 任务卡的上传附件 ──────────────────────────────────────────────
     存储目录可由用户在「环境配置」页自定义（uploadConfig / setUploadConfig） */
  uploadFile: (file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    return request<UploadItem>("/api/uploads", { method: "POST", body: fd });
  },
  uploadConfig: () => request<UploadConfigRead>("/api/uploads/config"),
  setUploadConfig: (dir: string) =>
    request<UploadConfigRead>("/api/uploads/config", {
      method: "PUT",
      body: JSON.stringify({ dir }),
    }),
  deleteUpload: (id: string) =>
    request<{ deleted: number }>(`/api/uploads/file/${id}`, { method: "DELETE" }),

  runtimes: () => request<RuntimeCapabilities[]>("/api/runtimes"),
  runtimeCapabilities: (name: string) =>
    request<RuntimeCapabilities>(`/api/runtimes/${name}/capabilities`),
  validate: (definition: AgentDefinition) =>
    post<{ ok: boolean; issues: Issue[] }>("/api/runtimes/validate", {
      definition,
    }),

  // Agent
  agents: () => request<Agent[]>("/api/agents"),
  agent: (id: string) => request<Agent>(`/api/agents/${id}`),
  createAgent: (body: {
    name: string;
    description?: string;
    definition: AgentDefinition;
  }) => post<Agent>("/api/agents", body),
  updateAgent: (
    id: string,
    body: {
      name?: string;
      description?: string;
      definition?: AgentDefinition;
      /** 只改开关时不必带 definition（服务端不会因此产生新版本） */
      expose_remote?: boolean;
      expose_note?: string;
      /** 自动保存传 false：只改内容、不生成新版本（版本留给「记为一版」） */
      bump_version?: boolean;
      /** 「记为一版」时填的一句备注（可空） */
      version_note?: string;
    },
    /** 我读到的那一版：并发编辑时服务端据此拒绝静默覆盖 */
    version?: number,
  ) =>
    request<Agent>(`/api/agents/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
      headers: version ? { "If-Match": String(version) } : undefined,
    }),
  deleteAgent: (id: string) => del(`/api/agents/${id}`),
  // ---- 知识中心 ----
  knowledgeDocs: (p: { q?: string; status?: string; kind?: string; limit?: number; offset?: number } = {}) => {
    const sp = new URLSearchParams();
    if (p.q) sp.set("q", p.q);
    if (p.status) sp.set("status", p.status);
    if (p.kind) sp.set("kind", p.kind);
    sp.set("limit", String(p.limit ?? 100));
    sp.set("offset", String(p.offset ?? 0));
    return request<{ total: number; items: KnowledgeDoc[] }>(`/api/knowledge/documents?${sp.toString()}`);
  },
  knowledgeUpload: (files: File[], category = "未分类") => {
    const fd = new FormData();
    for (const f of files) fd.append("files", f);
    fd.append("category", category);
    return request<{ documents: KnowledgeDoc[]; duplicates: { id: string; name: string }[] }>(
      "/api/knowledge/documents",
      { method: "POST", body: fd },
    );
  },
  knowledgePatchDoc: (id: string, body: { name?: string; category?: string; sub_category?: string; tags?: string[] }) =>
    request<KnowledgeDoc>(`/api/knowledge/documents/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  knowledgeDoc: (id: string) => request<KnowledgeDoc & { chunks: number }>(`/api/knowledge/documents/${id}`),
  knowledgeText: (id: string) =>
    request<{ chunks: { ord: number; text: string; page?: number | null; sheet?: string }[] }>(
      `/api/knowledge/documents/${id}/text`,
    ),
  knowledgeReparse: (id: string) => post<{ ok: boolean }>(`/api/knowledge/documents/${id}/reparse`, {}),
  knowledgeDelete: (id: string) => request<void>(`/api/knowledge/documents/${id}`, { method: "DELETE" }),
  knowledgeSearch: (q: string) => request<{ items: unknown[] }>(`/api/knowledge/search?q=${encodeURIComponent(q)}`),
  knowledgeFromUrl: (p: { url: string; name?: string; category?: string }) =>
    post<{ document: KnowledgeDoc; final_url: string; text_length: number }>(
      "/api/knowledge/documents/from-url",
      p,
    ),
  knowledgeOrganize: (p: { agent_id: string; doc_ids: string[]; kinds?: string[] }) =>
    post<{ job: { id: string; status: string; doc_count: number } }>("/api/knowledge/organize", p),
  knowledgeJobs: () => request<{ items: OrganizeJob[] }>("/api/knowledge/organize/jobs"),
  knowledgeDrafts: (p: { status?: string; job_id?: string } = {}) => {
    const sp = new URLSearchParams();
    sp.set("status", p.status ?? "pending");
    if (p.job_id) sp.set("job_id", p.job_id);
    return request<{ items: OrganizeDraft[] }>(`/api/knowledge/organize/drafts?${sp.toString()}`);
  },
  knowledgeSkillDraft: (docId: string, agentId: string) =>
    post<{ job: { id: string } }>(`/api/knowledge/documents/${docId}/skill-draft`, { agent_id: agentId }),
  knowledgeAcceptDraft: (id: string) =>
    post<{ ok: boolean; applied?: Record<string, unknown> }>(`/api/knowledge/organize/drafts/${id}/accept`, {}),
  knowledgeRejectDraft: (id: string) =>
    post<{ ok: boolean }>(`/api/knowledge/organize/drafts/${id}/reject`, {}),
  knowledgeCategories: () => request<{ items: KnowledgeCategory[] }>("/api/knowledge/categories"),
  knowledgeCreateCategory: (p: { name: string; parent_id?: string }) =>
    post<{ id: string }>("/api/knowledge/categories", p),
  knowledgeRenameCategory: (id: string, name: string) =>
    request<{ ok: boolean }>(`/api/knowledge/categories/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  knowledgeDeleteCategory: (id: string) =>
    request<void>(`/api/knowledge/categories/${id}`, { method: "DELETE" }),
  knowledgeTags: () => request<{ items: KnowledgeTag[] }>("/api/knowledge/tags"),
  knowledgeCreateTag: (name: string) => post<{ id: string }>("/api/knowledge/tags", { name }),
  knowledgeDeleteTag: (id: string) => request<void>(`/api/knowledge/tags/${id}`, { method: "DELETE" }),
  knowledgeGraph: (limitDocs = 60) =>
    request<{ nodes: { id: string; kind: string; label: string }[]; edges: { from: string; to: string; kind: string }[] }>(
      `/api/knowledge/graph?limit_docs=${limitDocs}`,
    ),
  knowledgeCreateStorage: (p: {
    name: string;
    type: "local" | "s3";
    params: Record<string, string>;
    secrets?: Record<string, string>;
    path_template?: string;
    is_default?: boolean;
  }) => post<KnowledgeStorage>("/api/knowledge/storage", p),

  // ── 知识库流程（版本 / 标签 / Skill 草稿 / 召回）────────────────────────
  knowledgePaste: (p: { title?: string; text: string; category?: string; tags?: string[] }) =>
    post<{ document: KnowledgeDoc }>("/api/knowledge/documents/paste", p),
  knowledgeKeywords: (id: string, topK = 8) =>
    post<{ items: { tag_id: string; name: string }[]; note?: string }>(
      `/api/knowledge/documents/${id}/keywords`,
      { top_k: topK },
    ),
  knowledgeSkillFromDoc: (id: string, agentId?: string) =>
    post<{ draft: SkillDraft }>(`/api/knowledge/documents/${id}/skill`, agentId ? { agent_id: agentId } : {}),
  knowledgeSampleQueries: (id: string) =>
    request<{ items: string[]; note: string }>(`/api/knowledge/documents/${id}/sample-queries`),
  knowledgeRecallProbe: (query: string, limit = 5) =>
    post<{ query: string; items: { id: string; name: string; snippet: string; score?: number; matched_path: string }[]; latency_ms: number }>(
      "/api/knowledge/recall/probe",
      { query, limit },
    ),
  knowledgePipeline: () =>
    request<{ items: PipelineDoc[]; embed_configured: boolean }>("/api/knowledge/pipeline"),
  knowledgeEmbed: (id: string) =>
    post<{ ok: boolean; chunks: number; dim: number; model: string }>(
      `/api/knowledge/documents/${id}/embed`,
      {},
    ),
  knowledgeDocTags: (id: string) =>
    request<{ items: DocTagLink[]; accepted: DocTagLink[]; candidates: DocTagLink[] }>(
      `/api/knowledge/documents/${id}/tags`,
    ),
  knowledgeAddDocTag: (id: string, body: { name?: string; tag_id?: string; source?: "model" | "user" }) =>
    request<{ tag_id: string; name: string; status: string }>(`/api/knowledge/documents/${id}/tags`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  knowledgeAcceptDocTag: (id: string, tagId: string) =>
    post<{ ok: boolean; name: string }>(`/api/knowledge/documents/${id}/tags/${tagId}/accept`, {}),
  knowledgeRemoveDocTag: (id: string, tagId: string) =>
    request<void>(`/api/knowledge/documents/${id}/tags/${tagId}`, { method: "DELETE" }),
  knowledgeMergeTag: (id: string, intoId: string) =>
    post<{ moved: number; into: string }>(`/api/knowledge/tags/${id}/merge`, { into_id: intoId }),
  knowledgeTagUsage: () =>
    request<{ items: { id: string; name: string; origin: string; doc_count: number }[] }>(
      "/api/knowledge/tags/usage",
    ),
  knowledgeVersions: (id: string) =>
    request<{ items: DocVersion[]; current: number }>(`/api/knowledge/documents/${id}/versions`),
  knowledgeAddVersion: (id: string, file: File, note = "") => {
    const fd = new FormData();
    fd.append("file", file);
    return request<{ version: number }>(
      `/api/knowledge/documents/${id}/versions?note=${encodeURIComponent(note)}`,
      { method: "POST", body: fd },
    );
  },
  knowledgeRollback: (id: string, version: number) =>
    post<{ version: number }>(`/api/knowledge/documents/${id}/versions/${version}/rollback`, {}),
  knowledgeTrash: () => request<{ items: KnowledgeDoc[] }>("/api/knowledge/trash"),
  knowledgeRestore: (id: string) => post<{ ok: boolean }>(`/api/knowledge/documents/${id}/restore`, {}),
  knowledgePurge: (id: string) =>
    request<void>(`/api/knowledge/documents/${id}?hard=true`, { method: "DELETE" }),
  knowledgeCreateSkillDraft: (p: { tag_id?: string; doc_ids?: string[]; agent_id?: string }) =>
    post<{ draft: SkillDraft }>("/api/knowledge/skill-drafts", p),
  knowledgeSkillDrafts: (status = "draft") =>
    request<{ items: SkillDraft[] }>(`/api/knowledge/skill-drafts?status=${status}`),
  knowledgePublishDraft: (id: string) =>
    post<{ skill_id: string; name: string }>(`/api/knowledge/skill-drafts/${id}/publish`, {}),
  knowledgeDiscardDraft: (id: string) =>
    post<{ ok: boolean }>(`/api/knowledge/skill-drafts/${id}/discard`, {}),
  knowledgeAgentsCoverage: () =>
    request<{ items: { id: string; name: string; has_search: boolean; skills: string[] }[] }>(
      "/api/knowledge/agents-coverage",
    ),
  knowledgeToggleAgentSearch: (id: string, enabled: boolean) =>
    post<{ agent_id: string; has_search: boolean }>(`/api/knowledge/agents/${id}/search-tool`, { enabled }),
  knowledgeIndexStatus: () =>
    request<{ ready: boolean; docs: number; chunks: number; available: boolean; reason?: string }>(
      "/api/knowledge/index/status",
    ),
  knowledgeIndexRebuild: () =>
    post<{ ok: boolean; docs: number; chunks: number }>("/api/knowledge/index/rebuild", {}),
  knowledgeRecall: () => request<RecallStats>("/api/knowledge/recall"),
  knowledgeMigrate: (p: { from_id?: string; to_id: string; keep_source?: boolean }) =>
    post<{ job: KnowledgeMigration }>("/api/knowledge/storage/migrate", p),
  knowledgeMigrations: () =>
    get<{ items: KnowledgeMigration[] }>("/api/knowledge/storage/migrations"),
  knowledgeStorages: () => request<{ items: KnowledgeStorage[] }>("/api/knowledge/storage"),
  knowledgeTestStorage: (id: string) =>
    post<{ ok: boolean; latency_ms?: number; error?: string }>(`/api/knowledge/storage/${id}/test`, {}),
  knowledgeSetDefaultStorage: (id: string) =>
    post<{ ok: boolean }>(`/api/knowledge/storage/${id}/default`, {}),

  // ---- 节点联邦（Studio ↔ Studio） ----
  studioPeers: () => request<{ peers: StudioPeer[] }>("/api/studios"),
  studioPeersPreview: (url: string) =>
    post<{ name?: string; agents: { id: string; name?: string; description?: string }[]; private: boolean }>(
      "/api/studios/preview",
      { url },
    ),
  studioPeerConnect: (url: string, mutual = true, token = "") =>
    post<{ peer: StudioPeer; notes: string[] }>("/api/studios", { url, mutual, token }),
  studioPeerAgents: (id: string, live = false) =>
    request<{
      peer: StudioPeer;
      agents: StudioPeerAgent[];
      /** 点开节点时顺手读到的对端名片（读不到时为 null + remote_error） */
      remote: StudioPeerRemote | null;
      remote_error: string;
      /** true = 对端此刻连不上，remote 是上次读到的快照 */
      remote_stale: boolean;
      remote_age_ms?: number | null;
    }>(`/api/studios/${id}/agents${live ? "?live=1" : ""}`),
  studioToken: () => request<{ token: string }>("/api/studios/token"),
  studioTokenRotate: () => post<{ token: string }>("/api/studios/token/rotate", {}),
  studioPeerSetToken: (id: string, token: string) =>
    post<{ ok: boolean; has_token: boolean }>(`/api/studios/${id}/token`, { token }),
  studioPeerSync: (id: string) =>
    post<{ synced: string[]; count: number }>(`/api/studios/${id}/sync`, {}),
  studioPeerAccept: (id: string, url?: string) =>
    post<{ peer: StudioPeer }>(`/api/studios/${id}/accept`, url ? { url } : {}),
  studioPeerReject: (id: string) => post<{ ok: boolean }>(`/api/studios/${id}/reject`, {}),
  studioPeerRemove: (id: string) =>
    request<{ ok: boolean; removed: number }>(`/api/studios/${id}`, { method: "DELETE" }),
  duplicateAgent: (id: string, body?: { name?: string }) =>
    post<Agent>(`/api/agents/${id}/duplicate`, body ?? {}),
  agentLineage: (id: string) => request<Agent[]>(`/api/agents/${id}/lineage`),
  agentTools: (id: string) =>
    request<{ id: string; name: string; kind: string }[]>(
      `/api/agents/${id}/tools`,
    ),
  mountTool: (agentId: string, toolId: string) =>
    post<void>(`/api/agents/${agentId}/tools/${toolId}`),
  unmountTool: (agentId: string, toolId: string) =>
    del(`/api/agents/${agentId}/tools/${toolId}`),
  mountSkill: (agentId: string, skillId: string) =>
    post<void>(`/api/agents/${agentId}/skills/${skillId}`),
  unmountSkill: (agentId: string, skillId: string) =>
    del(`/api/agents/${agentId}/skills/${skillId}`),
  agentRuns: (id: string, limit = 20) =>
    request<
      {
        id: string;
        status: string;
        started_at: number;
        ended_at: number | null;
        usage: Record<string, number>;
      }[]
    >(`/api/agents/${id}/runs?limit=${limit}`),

  // 工具
  tools: (kind?: string) =>
    request<Tool[]>(`/api/tools${kind ? `?kind=${kind}` : ""}`),
  createTool: (body: {
    kind: string;
    name: string;
    description: string;
    input_schema?: Record<string, unknown>;
    impl?: Record<string, unknown>;
    flags?: Record<string, unknown>;
  }) => post<Tool>("/api/tools", body),
  updateTool: (
    id: string,
    body: {
      name?: string;
      description?: string;
      input_schema?: Record<string, unknown>;
      impl?: Record<string, unknown>;
      flags?: Record<string, unknown>;
    },
  ) => put<Tool>(`/api/tools/${id}`, body),
  deleteTool: (id: string) => del(`/api/tools/${id}`),
  /** 批量删除工具：平台/运行时提供的会被跳过，返回跳过的名单与原因 */
  bulkDeleteTools: (ids: string[]) =>
    post<{ deleted: number; skipped: { id: string; name: string; reason: string }[] }>(
      "/api/tools/bulk-delete",
      { ids },
    ),
  syncBuiltins: (runtime = "agentscope") =>
    post<{
      runtime: string;
      discovered: number;
      created: number;
      updated?: number;
      unsupported?: { name: string; reason: string }[];
    }>(`/api/tools/sync-builtins?runtime=${runtime}`),
  testTool: (id: string, args: Record<string, unknown>) =>
    post<{
      ok: boolean;
      skipped?: boolean;
      applicable?: boolean;
      kind?: string;
      duration_ms?: number;
      result_preview?: string;
      result_size?: number;
      note?: string;
      reason?: string;
      error?: string;
      hint?: string;
      required?: string[];
    }>(`/api/tools/${id}/test`, { args }),

  // 平台级小配置（白名单键；目前只有对话页的快捷标签）
  appSetting: (key: string) =>
    request<{ key: string; value: unknown }>(`/api/app-settings/${key}`),
  setAppSetting: (key: string, value: unknown) =>
    put<{ key: string; value: unknown }>(`/api/app-settings/${key}`, { value }),

  // 文件操作审计（设置页「危险模式」下面就是它）
  fileAudit: (limit = 30) =>
    request<{
      items: FileAuditRow[];
      total: number;
      danger_mode: boolean;
      results: { value: string; label: string }[];
      protected: string[];
    }>(`/api/file-audit?limit=${limit}`),

  // Skill
  skills: () => request<Skill[]>("/api/skills"),
  /** 内置搜索通道自检（设置页用；GET 只读，POST 才真搜） */
  searchHealth: () =>
    request<{
      ok: boolean | null;
      checked_at: number;
      engine: string;
      interval_s: number;
      threshold: number;
      probes: { query: string; ok: boolean; latency_ms: number; relevance: number; first: string; error: string }[];
    }>("/api/search/health"),
  checkSearchHealth: () =>
    request<{
      ok: boolean | null;
      checked_at: number;
      engine: string;
      interval_s: number;
      threshold: number;
      probes: { query: string; ok: boolean; latency_ms: number; relevance: number; first: string; error: string }[];
    }>("/api/search/health/check", { method: "POST", body: "{}" }),
  /** 上传技能包（.zip / .skills / .tar.gz / .md / .json），可选解压目录 */
  uploadSkill: (file: File, dir?: string) => {
    const fd = new FormData();
    fd.append("file", file);
    if (dir) fd.append("dir", dir);
    return request<{
      kind: string;
      archive: string;
      extracted_to: string;
      count: number;
      items: { id: string; name: string; updated: boolean }[];
    }>("/api/skills/upload", { method: "POST", body: fd });
  },
  /** 单个附件正文（详情接口只给名单，点开才拉这一个） */
  skillFile: (id: string, path: string) =>
    request<{ path: string; content: string }>(
      `/api/skills/${id}/file?path=${encodeURIComponent(path)}`,
    ),
  /** 这个技能被哪些助手挂着 */
  skillAgents: (id: string) => request<{ id: string; name: string; enabled: boolean }[]>(`/api/skills/${id}/agents`),
  skill: (id: string) => request<Skill>(`/api/skills/${id}`),
  /** 浏览器插件：列表 / 上传 / 启停 / 删除 */
  browserExtensions: () =>
    request<{
      items: BrowserExtension[];
      count: number;
      enabled: number;
      note: string;
      browser?: "chrome" | "firefox";
    }>("/api/browser-drivers/extensions"),
  uploadBrowserExtension: (file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    return request<BrowserExtension>("/api/browser-drivers/extensions", { method: "POST", body: fd });
  },
  toggleBrowserExtension: (dir: string, enabled: boolean) =>
    post<BrowserExtension>(`/api/browser-drivers/extensions/${encodeURIComponent(dir)}/enabled`, { enabled }),
  deleteBrowserExtension: (dir: string) =>
    del<{ ok: boolean; removed: string }>(`/api/browser-drivers/extensions/${encodeURIComponent(dir)}`),

  /** 技能导出（打包成 zip）：不传 ids 就是全部；返回可直接塞进 <a href> 下载的地址 */
  skillExportUrl: (ids?: string[]) => {
    const q = ids && ids.length ? `?ids=${encodeURIComponent(ids.join(","))}` : "";
    return withToken(`${apiBase()}/api/skills/export${q}`);
  },
  deleteSkill: (id: string) => del(`/api/skills/${id}`),
  updateSkill: (id: string, body: { name?: string; description?: string; content?: string }) =>
    put<Skill>(`/api/skills/${id}`, body),
  importSkill: (body: {
    source: "local" | "url" | "git" | "inline";
    path?: string;
    url?: string;
    ref?: string;
    subpath?: string;
    content?: string;
    name?: string;
  }) =>
    post<{ count: number; items: { id: string; name: string }[] }>(
      "/api/skills/import",
      body,
    ),
  /** 预览仓库里有哪些技能（= `npx skills add owner/repo --list`） */
  scanSkillRepo: (body: { ref?: string; command?: string; ref_pin?: string }) =>
    post<SkillRepoScan>("/api/skills/scan", body),
  /** 从仓库安装（= `npx skills add owner/repo`，可带选中的 paths / --skill） */
  installSkillRepo: (body: {
    ref?: string;
    command?: string;
    ref_pin?: string;
    paths?: string[];
    skill?: string;
    all?: boolean;
    agents?: string[];
  }) =>
    post<{
      repo: string;
      ref: string;
      sha: string | null;
      count: number;
      items: { id: string; name: string; updated: boolean; path: string }[];
      attached: string[];
      agents_missing: string[];
    }>("/api/skills/install", body),
  /** npx 影子命令的内容与用法（部署机零 Node 时用） */
  skillsCli: () =>
    request<{
      dir_default: string;
      names: string[];
      usage: string[];
      env: Record<string, string>;
      script: string;
    }>("/api/skills/cli"),
  /** 把这台机器上的 npx / skills 换成影子命令（只写用户目录，不动系统） */
  installSkillsCli: (dir?: string, force?: boolean) =>
    post<{
      dir: string;
      written: string[];
      skipped: string[];      // 已有同名命令且没覆盖
      unchanged: string[];    // 已经是影子命令
      backed_up: string[];    // force 替换前的备份
      on_path: boolean;
      hint: string;
      notes: string[];
    }>("/api/skills/cli/install", { dir, force }),
  /** 按安装时记下的来源重装（= 更新到最新） */
  // ── 远程技能来源 ──────────────────────────────────────────────
  parseSkillSource: (q: string) =>
    request<{ ok: boolean; ref?: Record<string, unknown>; mode?: string; mode_reason?: string; code?: string; message?: string; hint?: string }>(
      `/api/skills/parse?q=${encodeURIComponent(q)}`,
    ),
  remoteScan: (body: { ref?: string; command?: string; ref_pin?: string }) =>
    post<{ ref: Record<string, unknown>; meta: Record<string, unknown>; mode: string; mode_reason: string; skills: { name: string; description: string; path: string; internal: boolean; hash: string; warnings: string[] }[] }>(
      "/api/skills/remote/scan",
      body,
    ),
  remoteInstall: (body: { ref?: string; command?: string; ref_pin?: string; skills?: string[]; paths?: string[]; dry_run?: boolean }) =>
    post<{ ref: Record<string, unknown>; meta: Record<string, unknown>; mode: string; plan?: { name: string; action: string }[]; installed?: { id: string; name: string; updated: boolean }[] }>(
      "/api/skills/remote/install",
      body,
    ),
  setSkillState: (id: string, state: "active" | "archived") =>
    put<{ id: string; state: string }>(`/api/skills/${id}/state`, { state }),
  adoptSkillSource: (repo: string) => post<{ source_id: string; name: string; adopted: number }>("/api/skill-sources/adopt", { repo }),
  skillGroups: () => request<SkillGroupList>("/api/skills/grouped"),
  checkSkillSource: (id: string) =>
    post<{ source_id: string; status: string; has_update?: boolean; changed?: string[]; count?: number; latest_commit?: string; message?: string }>(
      `/api/skill-sources/${id}/check`,
      {},
    ),
  syncSkillSource: (id: string) => post<{ source_id: string; count: number; installed_commit?: string }>(`/api/skill-sources/${id}/sync`, {}),
  uninstallSkillSource: (id: string) => post<{ source_id: string; count: number; removed: string[] }>(`/api/skill-sources/${id}/uninstall`, {}),
  setSkillSourceState: (id: string, state: "active" | "archived") =>
    post<{ source_id: string; state: string; count: number }>(`/api/skill-sources/${id}/state`, { state }),
  skillSources: () => request<SkillSource[]>("/api/skill-sources"),
  createSkillSource: (body: Partial<SkillSource> & { address: string; token?: string }) =>
    post<SkillSource>("/api/skill-sources", body),
  updateSkillSource: (id: string, body: Partial<SkillSource> & { token?: string }) =>
    put<SkillSource>(`/api/skill-sources/${id}`, body),
  deleteSkillSource: (id: string) => del(`/api/skill-sources/${id}`),
  testSkillSource: (id: string) => post<{ host: string; steps: { step: string; ok: boolean; ms?: number; detail?: string; message?: string; code?: string }[] }>(`/api/skill-sources/${id}/test`, {}),
  browseSkillSource: (id: string) =>
    post<{ skills: { name: string; description: string; path: string; internal: boolean; hash: string }[] }>(
      `/api/skill-sources/${id}/browse`,
      {},
    ),
  skillUpdates: (force = false) =>
    request<{ items: SkillUpdate[]; has_updates: SkillUpdate[]; mode: string }>(`/api/skills/updates?force=${force ? "true" : "false"}`),
  updateSkillNow: (id: string) => post<Record<string, unknown>>(`/api/skills/${id}/update`, {}),
  remoteSettings: () => request<RemoteSettings>("/api/skills/remote/settings"),
  saveRemoteSettings: (body: Record<string, unknown>) =>
    put<RemoteSettings>("/api/skills/remote/settings", body),

  reinstallSkill: (id: string) =>
    post<{ ok: boolean; id: string; name: string; ref: string; sha: string | null }>(
      `/api/skills/${id}/reinstall`,
    ),

  // Run
  runs: (agentId?: string, limit = 50) =>
    request<Run[]>(
      `/api/runs?limit=${limit}${agentId ? `&agent_id=${agentId}` : ""}`,
    ),
  /** 某会话里还在跑的 run（刷新后重挂 SSE 用） */
  inFlightRuns: (sessionId: string) =>
    request<Run[]>(`/api/runs?session_id=${sessionId}&in_flight=true&limit=5`),
  run: (id: string) => request<Run>(`/api/runs/${id}`),
  createRun: (body: {
    agent_id: string;
    input: string | Record<string, unknown>;
    timeout_s?: number;
    /** 多轮会话：传了就带上会话历史 + 召回记忆 */
    session_id?: string;
    /** 发起来源：chat（对话页）/ preview（助手页试跑）/ playground（编排）。
     *  只影响「运行记录」怎么分类，不影响执行。 */
    origin?: "chat" | "preview" | "playground";
  }) => post<Run>("/api/runs", body),
  runEvents: (id: string) => request<RunEvent[]>(`/api/runs/events/${id}`),
  /** 单条 LLM 对话测试的完整记录（弹框里要看请求原文与回复） */
  modelTest: (id: string) =>
    request<ModelTestRecord>(`/api/runs/model-tests/${id}`),
  /**
   * 统一的「运行记录」时间线：助手执行（对话/试跑/编排）+ LLM 对话测试。
   * 一次请求拿全，前端不用为了看另一类再切页面。
   */
  // ── 存储体检与事件归档 ─────────────────────────────────────────────────
  /** 当前占用：事件行数 / 明细字节 / 已归档数 / 归档规则 */
  /** 服务器上的存放路径（会话在数据库文件里、执行产物在 runs 目录下） */
  paths: () =>
    request<{
      database_file: string | null;
      database_url: string;
      work_dir: string;
      backup_dir: string;
      note: string;
    }>("/api/maintenance/paths"),
  storage: () => request<{
    event_rows: number;
    stream_rows: number;
    event_payload_bytes: number;
    runs: number;
    runs_archived: number;
    last_archived_at?: number | null;
    last_auto_run_at?: number | null;
    keep_days: number;
    preview_bytes: number;
    enabled: boolean;
    db_bytes?: number | null;
  }>("/api/maintenance/storage"),
  /** 立刻整理一次（只动够老的执行：折叠逐字片段 + 截断超大 payload） */
  compactEvents: () => post<{
    ok: boolean;
    runs_archived?: number;
    rows_removed?: number;
    bytes_before?: number;
    bytes_after?: number;
    reason?: string;
  }>("/api/maintenance/compact", {}),

  // ── 版本历史与回滚 ─────────────────────────────────────────────────────
  /** 某个对象的版本列表（助手 / 流程共用；label 是"改了什么"的人话） */
  revisions: (kind: "agent" | "workflow", targetId: string, withPayload = false) =>
    request<{
      items: { id: string; version: number; label: string; created_at: number; current: boolean; payload?: Record<string, unknown> }[];
      latest_version: number;
    }>(`/api/revisions?kind=${kind}&target_id=${targetId}${withPayload ? "&with_payload=true" : ""}`),
  /** 回到某一版（**新建一条记录，不改写历史**） */
  restoreRevision: (revId: string) => post<{ ok: boolean; version: number; restored_from: number }>(`/api/revisions/${revId}/restore`, {}),
  /** 这一版相对「上一版 / 当前 / 指定版本」改了什么（字段级） */
  revisionDiff: (revId: string, against: "prev" | "current" | string = "prev") =>
    request<{
      id: string;
      version: number;
      against: string;
      against_label: string;
      summary: string;
      changes: {
        path: string;
        before?: unknown;
        after?: unknown;
        added?: string[];
        removed?: string[];
      }[];
      payload: Record<string, unknown>;
      base_payload: Record<string, unknown>;
    }>(`/api/revisions/${revId}/diff?against=${encodeURIComponent(against)}`),
  /** 删掉一条历史（当前配置在助手本身上，不受影响） */
  deleteRevision: (revId: string) => del<{ ok: boolean; id: string }>(`/api/revisions/${revId}`),

  // ── 备份与迁移（数据带走）──────────────────────────────────────────────
  // ── 远程 Agent（A2A 注册治理）────────────────────────────────────────
  /** 已注册的远程 agent（含解析出的技能、状态、被哪些助手挂载） */
  remoteAgents: () => request<RemoteAgentRecord[]>("/api/remote-agents"),
  /** 注册前先解析：给个地址看它是什么、会干什么（不落库） */
  resolveRemoteAgent: (body: { url: string; auth_header?: string; auth_scheme?: string; token?: string }) =>
    request<{ base: string; summary: string; parsed: RemoteAgentParsed; skills: number }>(
      "/api/remote-agents/resolve",
      { method: "POST", body: JSON.stringify(body) },
    ),
  createRemoteAgent: (body: Record<string, unknown>) =>
    request<RemoteAgentRecord>("/api/remote-agents", { method: "POST", body: JSON.stringify(body) }),
  patchRemoteAgent: (id: string, body: Record<string, unknown>) =>
    request<RemoteAgentRecord>(`/api/remote-agents/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  /** 自注册口令（远端推卡片时用 X-Register-Token 带上） */
  selfRegisterToken: (rotate = false) =>
    request<{ token: string; rotated: boolean }>(
      `/api/remote-agents/self/token${rotate ? "?rotate=true" : ""}`,
    ),
  /** 立刻探一遍（ign 间隔）：页面上的「检查可用性」 */
  probeRemoteAgents: (id?: string) =>
    request<{ checked: number; ok: number; flipped: { id: string; name: string; from: string; to: string; error: string }[] }>(
      `/api/remote-agents/probe${id ? `?only_id=${encodeURIComponent(id)}` : ""}`,
      { method: "POST" },
    ),
  refreshRemoteAgent: (id: string) =>
    request<RemoteAgentRecord>(`/api/remote-agents/${id}/refresh`, { method: "POST" }),
  testRemoteAgent: (id: string) =>
    request<{ ok: boolean; ms: number; state: string; task_id: string; answer: string; error: string }>(
      `/api/remote-agents/${id}/test`,
      { method: "POST" },
    ),
  removeRemoteAgent: (id: string) =>
    request<{ deleted: string }>(`/api/remote-agents/${id}`, { method: "DELETE" }),
  /** 操作记录：注册/更新/启停/删除/解析/测试，时间倒序 */
  remoteAgentEvents: (remoteId?: string) =>
    request<RemoteAgentEventRecord[]>(
      `/api/remote-agents/events${remoteId ? `?remote_id=${remoteId}` : ""}`,
    ),
  /** 调用记录：这个远端真正被调用过的执行 */
  remoteAgentCalls: (id: string) =>
    request<RemoteAgentCallRecord[]>(`/api/remote-agents/${id}/calls`),

  // ── AG-UI 协议出口（外部客户端驱动这些助手）──────────────────────────
  /** 协议版本 / 端点 / 可用助手 / 调用示例 */
  aguiInfo: () =>
    request<{
      protocol: string;
      version: string;
      endpoint: string;
      agents: { id: string; name: string; description: string }[];
      example: Record<string, unknown>;
      notes: string;
    }>("/api/agui/info"),

  // ── 运行环境（Python / Node.js 自检与安装）────────────────────────────
  /** 检测当前环境的 python / nodejs（含版本、路径、来源） */
  envRuntimes: () => request<EnvRuntimes>("/api/environment/runtimes"),
  /** 一键安装（后台跑，返回 job_id；日志用 installStatus 轮询） */
  installEnvRuntime: (target: "node" | "python", version?: string) =>
    post<{ started: boolean; job_id: string; note?: string }>("/api/environment/install", {
      target,
      version,
    }),
  envInstallStatus: (jobId: string) => request<InstallJob>(`/api/environment/install/${jobId}`),

  // ── 各个功能配置导入导出 ────────────────────────────────────────────────
  /** 分区清单（有哪些功能可导、各有几条） */
  exportSections: () => request<{ sections: ExportSection[] }>("/api/export/sections"),
  /** 导出全部（助手/工具/技能/凭据/会话/记忆…）。
   *  默认带密钥明文（换机器导入即可用）；不想带就传 includeSecrets=false。 */
  exportBundle: (sections?: string[], opts?: { includeSecrets?: boolean; includeSessions?: boolean }) => {
    const q = new URLSearchParams();
    if (sections && sections.length) q.set("sections", sections.join(","));
    if (opts?.includeSecrets === false) q.set("include_secrets", "0");
    if (opts?.includeSessions === false) q.set("include_sessions", "0");
    const qs = q.toString();
    return request<{
      kind: string;
      version: number;
      exported_at: number;
      note: string;
      agents: { id: string; name: string; definition: Record<string, unknown>; tools: string[]; skills: string[] }[];
      workflows: { name: string; description: string; graph: WorkflowGraph; mode_override: string | null; auto: Record<string, unknown> }[];
      prices: { currency: string; items: { model: string; in_per_mtok: number; out_per_mtok: number }[] };
      memories?: unknown[];
    }>(`/api/export${qs ? `?${qs}` : ""}`);
  },
  /** 修复历史包袱：摘掉助手定义里本机不存在的工具/技能引用（跨机导入留下的） */
  repairRefs: () => post<{ fixed: { id: string; name: string; dropped_tools: number; dropped_skills: number }[]; count: number }>("/api/agents/repair-refs", {}),
  /** 导入一个导出包（**只新增、不覆盖**） */
  importBundle: (bundle: Record<string, unknown>) => post<Record<string, unknown>>("/api/import", { bundle }),

  // ── 自动运行（无人值守）：定时 + 外部触发 ──────────────────────────────
  /** 读自动运行设置（首次打开时后端会顺手生成一把触发凭证） */
  workflowAuto: (id: string) => request<WorkflowAuto>(`/api/workflows/${id}/auto`),
  /** 存自动运行设置（整份提交；后端会立刻把"下次运行时间"排好） */
  saveWorkflowAuto: (
    id: string,
    body: { mode: string; at: string; weekdays: string; default_task: string },
  ) => put<WorkflowAuto>(`/api/workflows/${id}/auto`, body),
  /** 换一把新的触发凭证（旧的立即失效） */
  rotateWorkflowTrigger: (id: string) =>
    post<WorkflowAuto>(`/api/workflows/${id}/auto/rotate`, {}),

  // ── 单价（用量 → 金额）────────────────────────────────────────────────
  prices: () =>
    request<{
      currency: string;
      items: {
        model: string;
        in_per_mtok: number;
        out_per_mtok: number;
        calls: number;
        tokens_in: number;
        tokens_out: number;
        priced: boolean;
      }[];
      /** 用过但还没填单价的模型 —— 界面据此提示「补上才算得准」 */
      unpriced: string[];
    }>("/api/prices"),
  savePrices: (body: { currency?: string; items: { model: string; in_per_mtok: number; out_per_mtok: number }[] }) =>
    put<{ saved: number; cleared: number }>("/api/prices", body),
  // ── 用量与花费汇总 ───────────────────────────────────────────────────
  usage: (days = 7) =>
    request<{
      currency: string;
      days: number;
      today: UsageBucket;
      period: UsageBucket;
      daily: (UsageBucket & { day: string })[];
      by_model: (UsageBucket & { model: string; priced: boolean })[];
      /** 成功率统计（近 N 天）—— 统计带"一眼读"用 */
      stats: { runs: number; ok: number; failed: number; success_rate: number | null };
      unpriced: string[];
    }>(`/api/runs/usage?days=${days}`),

  runTimeline: (params?: {
    kind?: string;
    status?: string;
    agent_id?: string;
    q?: string;
    limit?: number;
    /** 游标：只取这个时间戳（毫秒）之前的记录 —— 分页用「加载更多」而不是页码 */
    before?: number;
    /** 游标 tiebreak：同一毫秒内的记录靠它排序（否则翻页会漏/重） */
    before_id?: string;
  }) => {
    const sp = new URLSearchParams();
    Object.entries(params ?? {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
    });
    const qs = sp.toString();
    return request<ActivityList>(`/api/runs/timeline${qs ? `?${qs}` : ""}`);
  },
  runTrace: (id: string) => request<RunTrace>(`/api/runs/trace/${id}`),
  abortRun: (id: string) => post<{ aborted: boolean }>(`/api/runs/abort/${id}`),
  /** 这个会话的跨轮任务清单（助手自己列的） */
  sessionTodos: (sessionId: string) =>
    request<{ tasks: { id: string; subject: string; state: string }[]; total: number; done: number }>(
      `/api/sessions/${sessionId}/todos`,
    ),
  /** 运行中插话：塞进正在跑的这一轮（不重跑、不打断当前这一步） */
  steerRun: (id: string, text: string) =>
    post<{ delivered: boolean; deferred?: boolean; message: string }>(`/api/runs/${id}/steer`, { text }),
  /** **重跑这一条执行**：记录原地重来（归属不变）——分派的某一项失败时只重跑那一路 */
  rerunRun: (id: string) => post<Run>(`/api/runs/${id}/rerun`, {}),
  /** 评测：用例集 + 跑一次 + 结果 + 两版对比（都挂在助手维度） */
  evalSuites: (agentId: string) => request<EvalSuiteRead[]>(`/api/evals/suites?agent_id=${agentId}`),
  evalCreateSuite: (body: {
    agent_id: string;
    name: string;
    cases: { input: string; must_include?: string; rubric?: string }[];
  }) => post<EvalSuiteRead>("/api/evals/suites", body),
  evalSaveSuite: (
    id: string,
    body: {
      agent_id: string;
      name: string;
      cases: { input: string; must_include?: string; rubric?: string }[];
    },
  ) =>
    request<EvalSuiteRead>(`/api/evals/suites/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  evalDeleteSuite: (id: string) =>
    request<{ deleted: number; id: string }>(`/api/evals/suites/${id}`, { method: "DELETE" }),
  evalRunSuite: (id: string, label: string) =>
    post<EvalRunDetail>(`/api/evals/suites/${id}/run`, { label }),
  evalRuns: (suiteId: string) => request<EvalRunRead[]>(`/api/evals/runs?suite_id=${suiteId}`),
  evalRun: (id: string) => request<EvalRunDetail>(`/api/evals/runs/${id}`),
  evalCompare: (left: string, right: string) =>
    request<EvalCompareRead>(`/api/evals/compare?left=${left}&right=${right}`),
  /** 护栏：今日用量 + 两个上限（每日额度 / 分派层数） */
  guardrails: () => request<GuardrailsRead>("/api/guardrails"),
  setDailyLimit: (limit: number) =>
    request<GuardrailsRead>("/api/guardrails/daily", {
      method: "PUT",
      body: JSON.stringify({ limit }),
    }),
  setDepthLimit: (limit: number) =>
    request<GuardrailsRead>("/api/guardrails/depth", {
      method: "PUT",
      body: JSON.stringify({ limit }),
    }),
  /** 一棵分派树最多花多少（0 = 不限） */
  setTreeBudget: (limit: number) =>
    request<GuardrailsRead>("/api/guardrails/tree", {
      method: "PUT",
      body: JSON.stringify({ limit }),
    }),
  /** 可靠性护栏（止损/死路/软预算/partial）—— 传要改的档位，服务端回全量 */
  setReliability: (patch: Record<string, number | string>) =>
    request<GuardrailsRead>("/api/guardrails/reliability", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  /** 待你处理的事（等你确认 / 停滞 / 失败可重跑）—— 按紧急度排好 */
  attention: () => request<AttentionRead>("/api/runs/attention"),
  // 票：一件持续的事（阶段由服务端从事实算出来）
  tickets: () => request<TicketList>("/api/tickets?limit=30"),
  // 这次执行派出去的活（worker 跑在别的会话里，只能从这里看）
  delegations: (runId: string) =>
    request<{ items: Delegation[]; count: number }>(`/api/runs/${runId}/delegations`),
  endTicket: (id: string) =>
    request<TicketItem>(`/api/tickets/${id}/end`, { method: "POST", body: JSON.stringify({ by: "human" }) }),
  /** 这个助手「收哪些话」（路由规则）+ 给一句话看会交给谁 */
  routes: (agentId: string) =>
    request<{ items: RouteRule[]; total: number }>(`/api/routes?agent_id=${encodeURIComponent(agentId)}`),
  addRoute: (body: { agent_id: string; pattern: string; kind?: "keyword" | "regex"; priority?: number }) =>
    post<RouteRule>("/api/routes", body),
  delRoute: (id: string) => del<{ deleted: string }>(`/api/routes/${encodeURIComponent(id)}`),
  routePreview: (body: { text: string; agent_id?: string; default_agent_id?: string }) =>
    post<RouteDecision>("/api/routes/preview", body),
  /** 自动挑助手再开跑：服务端一次做完「定助手 → 定会话 → 起 run」 */
  autoStart: (body: {
    input: string;
    session_id?: string;
    origin?: string;
    force_agent_id?: string;
  }) => post<AutoStartResult>("/api/runs/auto-start", body),
  /** 一句话拆给几位助手并行干，再由其中一位汇总（路由选出来的人 → 一次 master_worker） */
  orchestrateFromRoute: (body: {
    input: string;
    agent_ids: string[];
    master_agent_id?: string;
    origin?: string;
  }) =>
    post<{
      orchestration_id: string;
      master_agent_id: string;
      master_name: string;
      worker_ids: string[];
      worker_names: string[];
    }>("/api/orchestrations/from-route", body),
  /** 补齐失败的那几路（分派这一步重跑；已成功的路不会重跑） */
  refillFanout: (id: string) =>
    post<{ run_id: string; status: string }>(`/api/runs/${id}/refill`, {}),
  resumeRun: (
    id: string,
    // allow_dir 是后端口径（snake_case，见 schemas.HitlResumeRequest）——
    // 写成 camelCase 会被 pydantic 当未知字段丢掉，按钮点了没反应。
    body: { confirm: boolean; reason?: string; payload?: unknown; remember?: boolean; allow_dir?: boolean },
  ) => post<{ resumed: boolean }>(`/api/runs/resume/${id}`, body),
  compareRuns: (a: string, b: string) =>
    request<{
      a: { run: Run; event_count: number };
      b: { run: Run; event_count: number };
    }>(`/api/runs/compare/two?a=${a}&b=${b}`),

  // Run 清理（危险操作分级）
  deleteRun: (id: string) => del(`/api/runs/${id}`),
  bulkDeleteRuns: (ids: string[]) =>
    post<RunDeleteResult>("/api/runs/bulk-delete", { ids }),
  pruneRuns: (body: {
    before_ts?: number;
    status?: string[];
    agent_id?: string;
    dry_run?: boolean;
  }) => post<RunDeleteResult>("/api/runs/prune", body),
  clearRuns: (confirm: string, agentId?: string) =>
    request<RunDeleteResult>(
      `/api/runs?confirm=${encodeURIComponent(confirm)}${agentId ? `&agent_id=${agentId}` : ""}`,
      { method: "DELETE" },
    ),

  /* ---------------------- 环境配置（数据库驱动切换） ---------------------- */

  database: () => request<DbStatus>("/api/database"),
  databaseDrivers: () =>
    request<{ drivers: DbDriverInfo[]; current: string }>("/api/database/drivers"),
  databaseTest: (body: Record<string, unknown>) =>
    post<DbTestResult>("/api/database/test", body),
  databaseSwitch: (body: Record<string, unknown>) =>
    post<{
      ok: boolean;
      target: string;
      driver: string;
      tables: string[];
      table_count: number;
      created_database: boolean;
      restarting: boolean;
      note: string;
    }>("/api/database/switch", body),
  /** 切换后轮询这个确认服务回来了 */
  databaseHealth: () =>
    request<{ ok: boolean; driver: string; describe: string }>("/api/database/health"),

  /* ---------------------- Playground（多助手编排） ---------------------- */

  orchestrations: (limit = 50) =>
    request<Orchestration[]>(`/api/orchestrations?limit=${limit}`),
  orchestration: (id: string) =>
    request<OrchestrationDetail>(`/api/orchestrations/${id}`),
  createOrchestration: (body: {
    mode: string;
    worker_mode?: string | null;
    master_agent_id?: string | null;
    /** 用户点名的人（每人一格）。让编排者自己挑人时留空、改用 roster */
    steps?: OrchStep[];
    /** 备选名单：填了就是「编排者拆完自己决定派给谁」 */
    roster?: string[];
    task: string;
    name?: string | null;
  }) => post<Orchestration>("/api/orchestrations", body),
  abortOrchestration: (id: string) =>
    post<{ aborted: number; status: string }>(`/api/orchestrations/${id}/abort`),
  /** 编排的实时流（聚合所有子步骤的事件） */
  orchestrationStreamUrl: (id: string) =>
    withToken(`${apiBase()}/api/orchestrations/stream/${id}`),

  /* ── 编排设计稿（Playground 画布）──────────────────────────────────────────
     设计稿和执行记录是两种东西：workflow 可反复改、反复跑；orchestration 是
     一次执行的事实。所以存取走 workflows，跑完拿 orchestration_id 去订阅。 */
  workflows: (limit = 50) => request<Workflow[]>(`/api/workflows?limit=${limit}`),
  workflow: (id: string) => request<Workflow>(`/api/workflows/${id}`),
  createWorkflow: (body: {
    name?: string;
    description?: string;
    graph: WorkflowGraph;
    mode_override?: string | null;
  }) => post<Workflow>("/api/workflows", body),
  updateWorkflow: (
    id: string,
    body: {
      name?: string;
      description?: string;
      graph?: WorkflowGraph;
      /** 传 "" 表示恢复"自动判断" */
      mode_override?: string | null;
    },
  ) => request<Workflow>(`/api/workflows/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteWorkflow: (id: string) =>
    request<{ deleted: number; id: string }>(`/api/workflows/${id}`, { method: "DELETE" }),
  /** 跑一次：返回 orchestration_id，用它订阅现成的编排流 */
  runWorkflow: (id: string, body: { task: string; timeout_s?: number }) =>
    post<WorkflowRunResult>(`/api/workflows/${id}/run`, body),
  /** **只跑这一步**（单步运行）：后端只裁成单节点执行，**不落任何 workflow**（脏数据红线） */
  runNode: (wfId: string, nid: string, body: { task: string }) =>
    post<{ orchestration_id: string; mode: string; nid: string; step_count: number }>(
      `/api/workflows/${wfId}/run-node?nid=${encodeURIComponent(nid)}`,
      body,
    ),
  workflowRuns: (id: string, limit = 20) =>
    request<WorkflowRunBrief[]>(`/api/workflows/${id}/runs?limit=${limit}`),

  // SSE 事件流地址（单次执行）
  streamUrl: (runId: string) => withToken(`${apiBase()}/api/runs/stream/${runId}`),
  /** 会话级浏览器直播（帧 + 动作字幕 + 控制权状态）—— run 结束也不断 */
  browserStreamUrl: (sessionId: string) =>
    withToken(`${apiBase()}/api/sessions/${sessionId}/browser-ctl/stream`),

  /* ----------------------------- 会话（多轮） ----------------------------- */
  sessions: async (agentId?: string, etag?: string | null) => {
    const token = getAccessToken();
    const res = await fetch(
      `${apiBase()}/api/sessions${agentId ? `?agent_id=${agentId}` : ""}`,
      {
        headers: {
          ...(etag ? { "If-None-Match": etag } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        cache: "no-store",
      },
    );
    if (res.status === 304) return { notModified: true as const, etag: etag ?? null, list: [] as Session[] };
    const list = (await res.json()) as Session[];
    return { notModified: false as const, etag: res.headers.get("ETag"), list };
  },
  /** 会话指纹：轮询"变没变"用它，别拉整份详情 */
  sessionDigest: (id: string) =>
    request<{
      session_id: string;
      message_count: number;
      last_message_id: string;
      last_active_at: number;
      running: boolean;
      running_id: string;
    }>(`/api/sessions/${id}/digest`),
  session: (id: string, turns?: number) =>
    request<SessionDetail>(`/api/sessions/${id}${turns ? `?turns=${turns}` : ""}`),
  /** 按轮次翻消息：before 往前 / around 跳到某轮附近 */
  sessionTurns: (id: string, p: { before?: number; around?: number; after?: number; limit?: number }) => {
    const q = new URLSearchParams();
    if (p.before !== undefined) q.set("before", String(p.before));
    if (p.around !== undefined) q.set("around", String(p.around));
    if (p.after !== undefined) q.set("after", String(p.after));
    if (p.limit !== undefined) q.set("limit", String(p.limit));
    return request<{
      session_id: string;
      messages: {
        id: number;
        turn_index: number;
        role: string;
        content: string;
        run_id: string | null;
        ts: number;
        sources_count?: number;
      }[];
      before_turn: number;
      has_more: boolean;
    }>(`/api/sessions/${id}/turns?${q.toString()}`);
  },
  /** 这个会话的工作目录里有什么（会话隔离后，产物按会话分目录） */
  /** 会话定时任务：让这个对话按时自己跑（结果回到对话里 / 推 webhook） */
  sessionJobs: (sessionId: string) =>
    request<{ items: SessionJob[] }>(`/api/sessions/${sessionId}/jobs`),
  createSessionJob: (
    sessionId: string,
    body: {
      prompt: string;
      mode: string;
      at: string;
      weekdays: string;
      enabled: boolean;
      deliver: Record<string, string>;
    },
  ) => post<SessionJob>(`/api/sessions/${sessionId}/jobs`, body),
  updateSessionJob: (id: string, body: Record<string, unknown>) =>
    request<SessionJob>(`/api/jobs/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteSessionJob: (id: string) =>
    request<{ deleted: boolean }>(`/api/jobs/${id}`, { method: "DELETE" }),

  /** 跨会话检索：标题命中 + 对话内容命中（与助手的 session_search 同一实现） */
  search: (q: string, opts: { limit?: number; agentId?: string } = {}) => {
    const qs = new URLSearchParams({ q, limit: String(opts.limit ?? 12) });
    if (opts.agentId) qs.set("agent_id", opts.agentId);
    return request<{
      query: string;
      sessions: { session_id: string; title: string; ts: number }[];
      messages: SearchHit[];
    }>(`/api/search?${qs.toString()}`);
  },
  /** 后台进程（会话级）：列表 / 日志 / 停止 —— 起进程只能由助手在会话里做 */
  procs: (sessionId: string) =>
    request<{
      items: BgProcInfo[];
      running: number;
    }>(`/api/procs?session_id=${encodeURIComponent(sessionId)}`),
  procLog: (id: string, sessionId: string, lines = 200) =>
    request<{ id: string; text: string }>(
      `/api/procs/${id}/log?session_id=${encodeURIComponent(sessionId)}&lines=${lines}`,
    ),
  procKill: (id: string, sessionId: string) =>
    post<{ ok: boolean; status: string }>(
      `/api/procs/${id}/kill?session_id=${encodeURIComponent(sessionId)}`,
      {},
    ),
  /** 把本地文件放进这个会话的工作目录（右栏「会话文件」的上传） */
  uploadSessionFile: (id: string, files: File[]) => {
    const fd = new FormData();
    for (const f of files) fd.append("files", f, f.name);
    return request<{ session_id: string; count: number; saved: { path: string; size: number; url: string }[] }>(
      `/api/sessions/${id}/files`,
      { method: "POST", body: fd },
    );
  },
  sessionFiles: (id: string, limit = 200) =>
    request<{
      session_id: string;
      work_dir: string;
      count: number;
      files: {
        path: string;
        size: number;
        mtime: number;
        url: string;
        /** 属于哪一轮（后端按文件 mtime 与执行窗口对齐） */
        run_id?: string | null;
        turn_index?: number | null;
      }[];
    }>(`/api/sessions/${id}/files?limit=${limit}`),
  /** 这一轮读过哪些网页（后端从工具调用解析，不落库） */
  runSources: (id: string) =>
    request<{
      run_id: string;
      count: number;
      sites: string[];
      items: { url: string; url_key: string; title: string; site: string; kind: string; snippet: string }[];
    }>(`/api/runs/${id}/sources`),
  /** 这个会话交付了什么（会话目录下 product/；没有就是 exists=false） */
  sessionDeliverable: (id: string) =>
    request<{
      session_id: string;
      exists: boolean;
      entry: string | null;
      entry_url?: string;
      kind: "web" | "doc" | "file";
      files: { path: string; size: number; kind: string }[];
      file_count: number;
      size: number;
      updated_at: number | null;
    }>(`/api/sessions/${id}/deliverable`),
  deliverableZipUrl: (id: string) => `/api/sessions/${id}/deliverable/zip`,
  /** 发布产物，拿到一个能直接打开的地址（同一会话反复发布覆盖同一个 slug） */
  publishSessionDeliverable: (id: string, dir = "") =>
    post<{ slug: string; dir: string; entry: string; file_count: number; size: number; url: string }>(
      `/api/sessions/${id}/deliverable/publish`,
      { dir },
    ),
  /** 删掉本会话目录里的一个文件（路径是相对会话目录的；越界后端会拒） */
  deleteSessionFile: (id: string, path: string) =>
    del<{ deleted: string; session_id: string }>(
      `/api/sessions/${id}/files?path=${encodeURIComponent(path)}`,
    ),
  /** 一次浏览器执行的过程（每步动作 + 那张画面）—— 回看用 */
  browserSteps: (sessionId: string, runId: string) =>
    request<{ session_id: string; run_id: string; steps: BrowserStep[]; count: number }>(
      `/api/sessions/${sessionId}/browser/${runId}`,
    ),
  /** 会话目录：一轮一条（摘要 / 状态 / 步数 / 文件数），毫秒级返回。
   *  带 ETag 条件请求：内容没变时服务端回 304（0 字节），返回 notModified=true。 */
  sessionOutline: async (id: string, etag?: string | null) => {
    const token = getAccessToken();
    const res = await fetch(`${apiBase()}/api/sessions/${id}/outline`, {
      headers: {
        ...(etag ? { "If-None-Match": etag } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      cache: "no-store",
    });
    if (res.status === 304) {
      return { notModified: true as const, etag: etag ?? null };
    }
    const data = (await res.json()) as {
      session_id: string;
      count: number;
      items: {
        turn_id: string;
        seq: number;
        digest: string;
        status: "done" | "running" | "waiting" | "error";
        created_at: number;
        step_count: number;
        artifact_count: number;
        run_id: string | null;
      }[];
    };
    return { ...data, notModified: false as const, etag: res.headers.get("ETag") };
  },
  /** 首屏聚合：会话 + 目录 + 最近 N 轮消息，一次往返 */
  openSession: (id: string, turns = 20) =>
    request<{
      session: { id: string; agent_id: string; title: string; status: string; message_count: number; last_active_at: number };
      outline: {
        turn_id: string;
        seq: number;
        digest: string;
        status: "done" | "running" | "waiting" | "error";
        created_at: number;
        step_count: number;
        artifact_count: number;
        run_id: string | null;
      }[];
      turns_loaded: number;
      before_turn: number;
      messages: { id: number; turn_index: number; role: string; content: string; run_id: string | null; created_at: number }[];
      run_state: "idle" | "running";
    }>(`/api/sessions/${id}/open?turns=${turns}`),
  /** 这个会话跑过哪几次浏览器 */
  browserRuns: (sessionId: string) =>
    request<{ session_id: string; runs: BrowserRun[] }>(`/api/sessions/${sessionId}/browser`),
  /** 多选批量下载：后端打成一个 zip，前端拿到 blob 直接触发下载 */
  zipSessionFiles: async (id: string, paths: string[]) => {
    const res = await fetch(`/api/sessions/${id}/files/zip`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paths }),
    });
    if (!res.ok) throw new Error((await res.text()).slice(0, 160) || `HTTP ${res.status}`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${id}-files.zip`;
    a.click();
    URL.revokeObjectURL(url);
    return { count: paths.length };
  },
  /** 暂停 / 继续这个执行的浏览器动作（兼容端点：等价于接管 / 交还） */
  pauseBrowser: (runId: string, paused: boolean) =>
    post<{ paused: boolean; was_paused: boolean }>(`/api/runs/${runId}/browser/pause`, { paused }),

  /** 浏览器控制权状态（徽章/按钮/底部文案全在后端定，前端只渲染） */
  browserControlState: (sessionId: string) =>
    get<BrowserControlState>(`/api/sessions/${sessionId}/browser-ctl/state`),
  /** 接管 / 交还 / 暂停 —— 返回改完后的状态 */
  browserControl: (sessionId: string, action: "take" | "release" | "pause") =>
    post<BrowserControlState>(`/api/sessions/${sessionId}/browser-ctl/action`, { action }),
  /** 用户在画面里的点击/打字/滚动（非持有者会 409 + 人话原因） */
  browserInput: (sessionId: string, body: Record<string, unknown>) =>
    post<{ ok: string; note?: string; feedback?: string; changed?: boolean; state: BrowserControlState }>(
      `/api/sessions/${sessionId}/browser-ctl/input`,
      body,
    ),
  /** WebRTC 建连参数（TURN 临时凭据） */
  browserRtcConfig: (sessionId: string) =>
    get<BrowserRtcConfig>(`/api/sessions/${sessionId}/browser-ctl/webrtc/config`),
  /** SDP offer → answer */
  browserRtcOffer: (sessionId: string, body: { sdp: string; type: string; client?: string }) =>
    post<{ sdp: string; type: string; stream?: BrowserStreamState }>(
      `/api/sessions/${sessionId}/browser-ctl/webrtc/offer`,
      body,
    ),
  /** 收摊：恢复 JPEG 推流（关面板/失败回退时调） */
  browserRtcClose: (sessionId: string, body: { client?: string } = {}) =>
    post<{ ok: boolean; stream: BrowserStreamState }>(
      `/api/sessions/${sessionId}/browser-ctl/webrtc/close`,
      body,
    ),

  /** 一次删多个（文件区「管理」用）：路径全部相对会话目录，有一个不合规矩就整体拒 */
  deleteSessionFiles: (id: string, paths: string[]) =>
    post<{ deleted: string[]; count: number; session_id: string }>(
      `/api/sessions/${id}/files/delete`,
      { paths },
    ),
  /** 会话目录体检：几个、占多少、几个没主（可清） */
  sessionDirs: () =>
    request<{
      root: string;
      count: number;
      bytes: number;
      orphans: { session_id: string; path: string; files: number; bytes: number }[];
      dirs: { session_id: string; path: string; orphan: boolean; files: number; bytes: number }[];
    }>("/api/maintenance/session-dirs"),
  /** 清掉没有主的会话目录（有主的点名也不删） */
  cleanSessionDirs: (sessionIds?: string[]) =>
    post<{ removed: string[]; count: number; freed_bytes: number }>(
      "/api/maintenance/session-dirs/clean",
      { session_ids: sessionIds },
    ),
  createSession: (agentId: string, title?: string) =>
    request<Session>("/api/sessions", {
      method: "POST",
      body: JSON.stringify({ agent_id: agentId, title: title ?? null }),
      // 幂等键：网络重试 / 连点「新对话」不会多建出空会话
      headers: {
        "Idempotency-Key": `new-${agentId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      },
    }),
  updateSession: (id: string, patch: { title?: string; status?: string; model_override?: string }) =>
    request<Session>(`/api/sessions/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  /** 删会话：会**连会话文件夹一起删**（removed_dir 是删掉的绝对路径，没删是 null） */
  /** 删会话：消息、执行记录（Run + 事件 + 调用明细）、会话文件夹一起清 */
  deleteSession: (id: string) =>
    del<{ deleted: number; unbound_runs: number; removed_dir: string | null }>(
      `/api/sessions/${id}`,
    ),
  /** 编辑一条消息的正文（只改平台侧历史；Run 观测记录不动） */
  updateSessionMessage: (sessionId: string, messageId: number, content: string) =>
    request<{ id: number; content: string }>(
      `/api/sessions/${sessionId}/messages/${messageId}`,
      { method: "PATCH", body: JSON.stringify({ content }) },
    ),
  /** 从这里重来：删掉这一轮及之后的消息（Run 记录保留，仍可在执行页翻到） */
  rewindSession: (id: string, turnIndex: number) =>
    post<{ deleted: number; remaining: number; turn_index: number }>(
      `/api/sessions/${id}/rewind`,
      { turn_index: turnIndex },
    ),
  /** 从这一轮之前另起会话（原会话不动）—— 想试试另一条路时用 */
  branchSession: (id: string, turnIndex: number) =>
    post<Session>(`/api/sessions/${id}/branch`, { turn_index: turnIndex }),
  clearSessionContext: (id: string, keepSummary = false) =>
    post<{ removed_messages: number }>(`/api/sessions/${id}/clear-context`, {
      keep_summary: keepSummary,
    }),

  /* ------------------------- 视频能不能播 / 转码 ------------------------- */
  probeWorkFile: (path: string) =>
    request<WorkProbe>(`/api/work/probe?path=${encodeURIComponent(path)}`),
  /**
   * 把 xlsx / docx / pptx / xmind 解成可渲染的结构。
   * 解析失败时后端仍回 200（带 error 字段）—— 文件损坏、加密、老格式都属于预期情况，
   * 不该在前端变成一个"请求失败"的红色错误。
   */
  previewWorkFile: (path: string) =>
    // 参数名必须跟着后端走：work.py 的 preview_file(fpath=...) —— 写成 path 会 422
    request<WorkPreview>(`/api/work/preview?fpath=${encodeURIComponent(path)}`),
  transcodeWorkFile: (path: string) =>
    post<TranscodeResult>("/api/work/transcode", { path }),

  /* -------------------------- 技能生命周期（整理） -------------------------- */
  skillLifecycle: () => request<SkillLifecycle>("/api/skills/lifecycle"),
  runSkillCurator: () =>
    post<{ stale: string[]; archived: string[]; skipped: number }>("/api/skills/curator/run", {}),
  pinSkill: (id: string, pinned: boolean) =>
    post<{ id: string; pinned: boolean; state: string }>(`/api/skills/${id}/pin`, { pinned }),
  archiveSkill: (id: string) =>
    post<{ id: string; state: string; archive_path: string }>(`/api/skills/${id}/archive`, {}),
  restoreSkill: (id: string) => post<{ id: string; state: string }>(`/api/skills/${id}/restore`, {}),

  /* ----------------------------- 记忆（长期） ----------------------------- */
  memories: (params?: {
    agentId?: string;
    status?: string;
    kind?: string;
    /** user（关于用户）| memory（助手笔记） */
    layer?: string;
    q?: string;
    scope?: string;
  }) => {
    const qs = new URLSearchParams();
    if (params?.agentId) qs.set("agent_id", params.agentId);
    if (params?.status) qs.set("status", params.status);
    if (params?.kind) qs.set("kind", params.kind);
    if (params?.layer) qs.set("layer", params.layer);
    if (params?.q) qs.set("q", params.q);
    if (params?.scope) qs.set("scope", params.scope);
    const suffix = qs.toString() ? `?${qs}` : "";
    return request<Memory[]>(`/api/memories${suffix}`);
  },
  createMemory: (body: {
    content: string;
    agent_id?: string | null;
    scope?: string;
    kind?: string;
    importance?: number;
    active?: boolean;
  }) => post<Memory>("/api/memories", body),
  updateMemory: (
    id: string,
    patch: Partial<{
      content: string;
      kind: string;
      importance: number;
      status: string;
      scope: string;
      /** 1 = 常驻（每轮注入） */
      pinned: number;
      /** user（关于用户）| memory（助手笔记） */
      layer: "user" | "memory";
    }>,
  ) =>
    request<Memory>(`/api/memories/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteMemory: (id: string) => del<{ deleted: number }>(`/api/memories/${id}`),
  /**
   * 复制一条记忆并绑定到别处。
   *
   * 平台的绑定模型是「一条记忆只属于一个 Agent」：要多个 Agent 共用同一条内容，
   * 就复制一份再换绑 —— 而不是让它同时属于多个（那样一方改动会牵动另一方）。
   */
  duplicateMemory: (
    id: string,
    body: { agent_id?: string | null; scope?: "agent" | "global"; content?: string },
  ) => post<Memory>(`/api/memories/${id}/duplicate`, body),
  /** 一次模型调用的完整请求/响应原文（展开时才拉，列表不背这份重量） */
  /** 「LLM 配置」里那次对话测试的完整请求与原始响应（裸模型调用也留原文） */
  modelTestPayload: (testId: string) =>
    request<LlmCallPayload>(`/api/runs/model-tests/${testId}/payload`),
  llmCallPayload: (runId: string, callId: number) =>
    request<LlmCallPayload>(`/api/runs/${runId}/llm-calls/${callId}/payload`),
  /** 执行时间线：一次交互 = 一条（轮次 / 思考 / 工具 / 等你点） */
  executionTimeline: (runId: string) =>
    request<{
      items: {
        id: string;
        kind: string;
        name: string;
        started_at: number;
        ended_at: number | null;
        duration_ms: number | null;
        parent_id: string | null;
        attributes: Record<string, unknown>;
      }[];
      started_at: number;
      ended_at: number;
      total_ms: number;
      slowest: TimelineItem | null;
      agent_name?: string | null;
    }>(`/api/runs/${runId}/timeline`),
  /** 某一条的正文（思考全文 / 工具完整结果），只在展开时拉 */
  runTimelineText: (runId: string, itemId: string) =>
    request<{ id: string; kind: string; chars: number; truncated: boolean; text: string }>(
      `/api/runs/${runId}/timeline/${itemId}/text`,
    ),
  /** 外部记忆服务配置（读/写/探连通） */
  externalMemory: () => request<ExternalMemoryConfig>("/api/memories/external-config"),
  saveExternalMemory: (
    body: Partial<Omit<ExternalMemoryConfig, "has_api_key" | "ready">> & { api_key?: string },
  ) => put<ExternalMemoryConfig>("/api/memories/external-config", body),
  testExternalMemory: () =>
    post<{ ok: boolean; detail: string; ms?: number }>("/api/memories/external-config/test"),
  memoryStats: () => request<MemoryStats>("/api/memories/stats"),
  bulkMemoryStatus: (ids: string[], status: string) =>
    post<{ updated: number }>("/api/memories/bulk-status", { ids, status }),
  /** 批量删除记忆（按明确列出的 id —— 删了什么必须可核对） */
  bulkDeleteMemories: (ids: string[]) =>
    post<{ deleted: number }>("/api/memories/bulk-delete", { ids }),
  extractMemories: (
    runId: string,
    items?: {
      content: string;
      agent_id?: string | null;
      kind?: string;
      importance?: number;
    }[],
    asCandidate = false,
  ) =>
    post<MemoryExtractResult>("/api/memories/extract", {
      run_id: runId,
      items: items ?? null,
      as_candidate: asCandidate,
    }),

  agentMemories: (agentId: string) => request<Memory[]>(`/api/agents/${agentId}/memories`),
  agentMemoryBindings: (agentId: string) =>
    request<{ memory_ids: string[] }>(`/api/agents/${agentId}/memory-bindings`),
  setAgentMemories: (agentId: string, memoryIds: string[]) =>
    put<{ bound: number; ignored: number }>(`/api/agents/${agentId}/memories`, {
      memory_ids: memoryIds,
    }),
  agentMemoryPolicy: (agentId: string) =>
    request<MemoryPolicy>(`/api/agents/${agentId}/memory-policy`),
  updateAgentMemoryPolicy: (agentId: string, patch: Partial<MemoryPolicy>) =>
    request<MemoryPolicy>(`/api/agents/${agentId}/memory-policy`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
};

/** 格式化辅助 */
export const fmt = {
  /** 精确整数（带千分位）。存储/计数这类数字**不能压缩** —— 用户要看准 */
  int(v: number | null | undefined): string {
    return Number(v || 0).toLocaleString("zh-CN");
  },
  /** 大数压缩：3695 → 3.7k（表格里不占地方，但量级一眼看得出） */
  num(v: number | null | undefined): string {
    const n = Number(v || 0);
    if (!n) return "0";
    if (n < 1000) return String(n);
    if (n < 1000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
    return `${(n / 1_000_000).toFixed(1)}M`;
  },
  /**
   * 金额。``null`` = **这个模型还没填单价**，显示「—」而不是 0 ——
   * "免费"和"不知道"是两件事（详见后端 pricing.py）。
   * 小额多给几位小数：Agent 单次调用常常只有几分钱，四舍五入成 0.00 就等于看不见。
   */
  money(v: number | null | undefined, currency = "¥"): string {
    if (v === null || v === undefined) return "—";
    const n = Math.abs(v);
    if (n === 0) return `${currency}0`;
    if (n < 0.01) return `${currency}${v.toFixed(4)}`;
    if (n < 1) return `${currency}${v.toFixed(3)}`;
    return `${currency}${v.toFixed(2)}`;
  },
  ms(v: number | null | undefined): string {
    if (v === null || v === undefined) return "—";
    if (v < 1000) return `${v}ms`;
    // 进位：5096.48s 用户还得自己除 60 —— ≥60s 出分钟、≥1h 出小时（口径全站统一）
    const s = v / 1000;
    if (s < 60) return `${s.toFixed(1)}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    return m ? `${h}h${m}m` : `${h}h`;
  },
  bytes(v: number | null | undefined): string {
    if (!v) return "0B";
    if (v < 1024) return `${v}B`;
    if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)}KB`;
    return `${(v / 1024 / 1024).toFixed(1)}MB`;
  },
  /** 文件时间：`10-19 14:45`（中文产品里别出现 10/19/2026, 2:45:12 PM 那种） */
  stamp(ts: number | null | undefined): string {
    if (!ts) return "";
    const d = new Date(ts);
    const p2 = (n: number) => String(n).padStart(2, "0");
    const now = new Date();
    const sameYear = d.getFullYear() === now.getFullYear();
    const date = sameYear
      ? `${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
      : `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
    return `${date} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  },
  time(ts: number | null | undefined): string {
    if (!ts) return "—";
    return new Date(ts).toLocaleString("zh-CN", { hour12: false });
  },
  relative(ts: number | null | undefined): string {
    if (!ts) return "—";
    const diff = Date.now() - ts;
    if (diff < 60_000) return `${Math.floor(diff / 1000)} 秒前`;
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
    return `${Math.floor(diff / 86_400_000)} 天前`;
  },
};

export const STATUS_STYLE: Record<string, string> = {
  ok: "text-[var(--color-ok)]",
  error: "text-[var(--color-err)]",
  aborted: "text-[var(--color-warn)]",
  running: "text-[var(--color-accent)]",
  pending: "text-[var(--color-muted)]",
  waiting_hitl: "text-[var(--color-warn)]",
};

/**
 * 运行失败原因翻译成人话。
 *
 * 验收时贴回来的是「HTTP 405：HTTP 405」「ValueError: provider=deepseek 需要 api_key」——
 * 业务用户看不懂，也不知道下一步做什么。原始文本放 title，界面上只给结论 + 去处。
 */
export function humanizeRunError(raw: string | null | undefined): string {
  const t = (raw ?? "").trim();
  if (!t) return "";
  const needKey = t.match(/provider=([a-z0-9-]+)\s*需要\s*api_key/i);
  if (needKey) return `这个助手用的 ${needKey[1]} 还没配密钥（到「LLM 配置」加一条，再在助手配置里选上）`;
  if (/api[_ ]?key.*(invalid|无效)/i.test(t) || /401/.test(t)) return "密钥无效或过期（检查「LLM 配置」里这条的 key）";
  if (/403/.test(t)) return "对方拒绝了这次请求（通常是 key 没有该模型权限）";
  if (/404/.test(t)) return "请求地址不存在（检查端点与模型名）";
  if (/429|rate limit/i.test(t)) return "请求太频繁，被服务商限流了（稍后重试）";
  if (/timeout|timed out|超时/i.test(t)) return "等待超时（可把助手配置里的超时调大）";
  const m = t.match(/HTTP\s*(\d{3})/i);
  if (m) return `对方返回 HTTP ${m[1]}（服务商侧的问题，详情看原文）`;
  if (/^ValueError/i.test(t)) return "配置不完整，检查这个助手的模型与密钥";
  return t.length > 120 ? t.slice(0, 120) + "…" : t;
}
