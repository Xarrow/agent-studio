"use client";

/**
 * 环境配置 —— 选择平台把数据存在哪里。
 *
 * 交互上的几个取舍
 * ----------------
 * 1. **当前状态摆在最上面**：先让用户看清"现在用的是哪个库、多少张表、通不通"，
 *    再谈切换。很多人打开这页只是想确认状态，不是真要改。
 * 2. **必须先测试成功才允许切换**：切换会重启服务，测都没测就切是拿生产当赌注。
 * 3. **明确说清"数据不会自动搬"**：这是最容易被误解的地方 —— 切过去是新库、
 *    空表，老数据还躺在原来那个库里（切回来就还在）。
 * 4. **切换后轮询等它回来**：服务要重启，页面会短暂失联，得给个明确交代。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { KV, PageHead, Section } from "@/components/ui/kit";
import { BrowserDriversCard } from "@/components/BrowserDriversCard";
import { api } from "@/lib/api";
import type { DbDriver, DbDriverInfo, DbStatus, DbTestResult , UploadConfigRead } from "@/lib/types";
import { useFeedback } from "@/components/ui/feedback";
import { BackupRestore } from "@/components/BackupRestore";
import { StoragePanel } from "@/components/StoragePanel";
import { RuntimeCard } from "@/components/RuntimeCard";
import { AguiCard } from "@/components/AguiCard";
import { ToolSearchCard } from "@/components/ToolSearchCard";
import { SearchHealthCard } from "@/components/SearchHealthCard";
import { FilePolicySettings } from "@/components/FilePolicySettings";

/** 表单字段（SQLite 只用 path，其余是网络库的连接参数） */
type Form = {
  sqlite_path: string;
  host: string;
  port: string;
  user: string;
  password: string;
  database: string;
  charset: string;
  ssl: boolean;
};

const EMPTY: Form = {
  sqlite_path: "",
  host: "",
  port: "",
  user: "",
  password: "",
  database: "",
  charset: "utf8mb4",
  ssl: false,
};

export default function EnvironmentPage() {
  const fb = useFeedback();

  /** 服务是否正常：侧栏那个绿/红点的含义，写在这里（用户看不懂点） */
  const [health, setHealth] = useState<{ ok: boolean } | null>(null);
  /** 当前构建（版本 / commit / 是否 dirty）—— 环境页最该先答"我这台跑的是哪一版" */
  const [ver, setVer] = useState<{
    version: string;
    commit: string;
    commit_dirty: boolean;
    build: number;
    started_at: number;
    web_files: number;
    web_dist: string;
  } | null>(null);
  useEffect(() => {
    let alive = true;
    void api
      .health()
      .then((h) => alive && setHealth({ ok: String(h?.status ?? "") === "ok" }))
      .catch(() => alive && setHealth({ ok: false }));
    // 跑的是哪一版：装了两个实例、或刚部署完分不清时，这一行是唯一答案
    void api
      .version()
      .then((v) => alive && setVer(v))
      .catch(() => null);
    return () => {
      alive = false;
    };
  }, []);

  const [status, setStatus] = useState<DbStatus | null>(null);
  const [drivers, setDrivers] = useState<DbDriverInfo[]>([]);
  const [loading, setLoading] = useState(true);

  const [driver, setDriver] = useState<DbDriver>("sqlite");
  const [form, setForm] = useState<Form>(EMPTY);
  const [test, setTest] = useState<DbTestResult | null>(null);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [busy, setBusy] = useState<"test" | "switch" | null>(null);
  const [switching, setSwitching] = useState(false);
  /* 上传目录（Playground 任务卡的附件存这里）—— 跟数据库配置互不相干，单独一块。
     后端已带"可写探测"：改完立刻告诉你这个目录到底能不能用，不用等上传失败才发现。 */
  const [upDir, setUpDir] = useState("");
  const [upCfg, setUpCfg] = useState<UploadConfigRead | null>(null);
  const [upDirty, setUpDirty] = useState(false);
  const [upBusy, setUpBusy] = useState(false);
  const pollRef = useRef<number | null>(null);

  /* ------------------------------ 载入 ------------------------------ */
  const load = useCallback(async () => {
    try {
      const [st, dr] = await Promise.all([api.database(), api.databaseDrivers()]);
      setStatus(st);
      setDrivers(dr.drivers);
      setDriver(st.config.driver);
      setForm({
        sqlite_path: st.config.sqlite_path,
        host: st.config.host,
        port: st.config.port ? String(st.config.port) : "",
        user: st.config.user,
        password: "", // 已保存的密码不回显，留空即"不修改"
        database: st.config.database,
        charset: st.config.charset || "utf8mb4",
        ssl: st.config.ssl,
      });
    } catch (e) {
      fb.error("加载失败", e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [fb]);

  /* 上传目录：单独拉一次，失败不影响页面主流程（它只是个可选项） */
  useEffect(() => {
    void api
      .uploadConfig()
      .then((c) => {
        setUpCfg(c);
        setUpDir(c.is_default ? "" : c.dir);
      })
      .catch(() => setUpCfg(null));
  }, []);

  const saveUploadDir = async (dir: string) => {
    setUpBusy(true);
    try {
      const c = await api.setUploadConfig(dir);
      setUpCfg(c);
      setUpDir(c.is_default ? "" : c.dir);
      setUpDirty(false);
      fb.success("已保存上传目录", c.dir);
    } catch (e) {
      fb.error("这个目录不能用", e instanceof Error ? e.message : String(e));
    } finally {
      setUpBusy(false);
    }
  };

  useEffect(() => {
    void load();
    return () => {
      if (pollRef.current) window.clearInterval(pollRef.current);
    };
  }, [load]);

  /* ------------------------------ 提交体 ------------------------------ */
  const payload = useCallback(
    (extra: Record<string, unknown> = {}) => ({
      driver,
      sqlite_path: form.sqlite_path,
      host: form.host,
      port: form.port ? Number(form.port) : 0,
      user: form.user,
      password: form.password, // 空字符串 = 沿用已保存的
      database: form.database,
      charset: form.charset,
      ssl: form.ssl,
      ...extra,
    }),
    [driver, form],
  );

  const runTest = useCallback(
    async (createDb: boolean, silent = false) => {
      setBusy("test");
      if (!silent) setTest(null);
      try {
        const r = await api.databaseTest(payload({ create_database: createDb }));
        setTest(r);
        if (!silent) {
          if (r.ok) {
            fb.success(
              "连接成功",
              `${r.table_count} 张表就绪${r.created_database ? "（库是刚自动创建的）" : ""}`,
            );
          } else {
            fb.error("连接失败", r.error ?? r.problems.join("；"));
          }
        }
        return r;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setTest({ ok: false, stage: "error", problems: [], error: msg });
        if (!silent) fb.error("测试出错", msg);
        return null;
      } finally {
        setBusy(null);
      }
    },
    [payload, fb],
  );

  const doSwitch = useCallback(async () => {
    // ① 先测试（建库建表也会在这一步完成），失败就不允许切
    const r = await runTest(true);
    if (!r?.ok) {
      fb.warn("没有切换", "连接测试通过后才能切换");
      return;
    }

    const target =
      driver === "sqlite"
        ? "本地 SQLite 文件"
        : `${driver === "mysql" ? "MySQL" : "PostgreSQL"} @ ${form.host}:${form.port || "默认"}/${form.database}`;

    const okToGo = await fb.confirm({
      title: `确认切换到 ${target}？`,
      description: "原库数据不会自动搬过去",
      details: [
        "服务会重启几秒，正在跑的 Agent 任务会被中断",
        "老数据留在原库，随时能切回",
        "连接测试已通过，目标库和表都已就绪",
      ],
      confirmText: "切换",
      danger: true,
      armDelayMs: 800,
    });
    if (!okToGo) return;

    setBusy("switch");
    try {
      const res = await api.databaseSwitch(payload({ create_database: true }));
      setSwitching(true);
      fb.success(
        "已切换",
        res.note + (res.created_database ? "（目标库是刚自动创建的）" : ""),
      );

      // ② 轮询等它回来
      let tries = 0;
      if (pollRef.current) window.clearInterval(pollRef.current);
      pollRef.current = window.setInterval(async () => {
        tries += 1;
        try {
          await api.databaseHealth();
          // 回来了：确认驱动真的换了
          const st = await api.database();
          setStatus(st);
          setSwitching(false);
          if (pollRef.current) window.clearInterval(pollRef.current);
          pollRef.current = null;
          fb.success("已恢复", `现在使用的是 ${st.runtime.describe}`);
        } catch {
          if (tries > 40) {
            if (pollRef.current) window.clearInterval(pollRef.current);
            pollRef.current = null;
            setSwitching(false);
            fb.error("服务没有回来", "请到服务器上查看 agent-studio-api 的日志");
          }
        }
      }, 1500);
    } catch (e) {
      fb.error("切换失败", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }, [runTest, driver, form, payload, fb]);

  /* ------------------------------ 渲染 ------------------------------ */
  if (loading) {
    return <div className="p-4 md:p-6 lg:p-7 text-[length:var(--fs-base)] text-[var(--color-muted)]">加载中…</div>;
  }

  const info = drivers.find((d) => d.key === driver);
  const isFile = driver === "sqlite";
  const isNet = !isFile;
  const sameDriver = status?.config.driver === driver;
  // 换驱动时密码必填（同一驱动留空表示不改）
  const passwordReady = isFile || !!form.password || (sameDriver && !!status?.config.has_password);
  const canSubmit =
    !busy && !switching && !!test?.ok && passwordReady && (isFile || (!!form.host && !!form.user && !!form.database));

  return (
    <div className="flex max-w-[1100px] flex-col gap-4 p-4 md:p-6 lg:p-7">
      <PageHead
        title="系统设置"
        desc={
          <>
            数据存哪：默认 SQLite，多人共用可换 MySQL / PostgreSQL
            {ver ? (
              <span className="mono" style={{ color: ver.commit_dirty ? "var(--color-warn)" : "var(--color-text-3)" }}>
                {" · v"}{ver.version}{" · "}{ver.commit.slice(0, 7)}
                {ver.commit_dirty ? "（有未提交改动）" : ""}
              </span>
            ) : null}
            {health === null ? null : health.ok ? (
              <span style={{ color: "var(--color-text-3)" }}> · 服务正常</span>
            ) : (
              <span style={{ color: "var(--color-err)" }}> · 服务连不上，配置改了也不会生效</span>
            )}
          </>
        }
      />

      {/* ── 助手文件权限：读不限制 / 越界写要点头 / 危险模式 / 审计 ──
          放在最前面一块：这是"助手能对你机器做什么"的开关，比选哪个库更该先看见。 */}
      <Section
        title="助手文件权限"
        desc="读不限制（禁区除外）；写会话目录之外要你点头；危险模式可跳过确认"
      >
        <FilePolicySettings />
      </Section>

      {/* ── 运行环境：这台机器有什么、缺了能装 ─────────────── */}
      <Section
        title="运行环境"
        defaultOpen={false}
      >
        <RuntimeCard />
      </Section>

      {/* ── 版本与构建：这条实例到底是哪一版、什么时候起的 ─────── */}
      <Section
        title="版本"
        desc={ver ? `v${ver.version} · ${ver.commit.slice(0, 7)}${ver.commit_dirty ? "（有未提交改动）" : ""}` : "读取中…"}
        defaultOpen={false}
      >
        <div className="grid gap-x-4 gap-y-1.5 text-[length:var(--fs-base)] sm:grid-cols-2">
          <KV k="版本号">{ver ? `v${ver.version}` : "—"}</KV>
          <KV k="代码提交">
            <span className="mono">{ver ? ver.commit.slice(0, 12) : "—"}</span>
          </KV>
          <KV k="构建时间">{ver ? new Date(ver.build * 1000).toLocaleString() : "—"}</KV>
          <KV k="服务启动">{ver ? new Date(ver.started_at * 1000).toLocaleString() : "—"}</KV>
          <KV k="前端产物">{ver ? `${ver.web_files} 个文件` : "—"}</KV>
          <KV k="产物目录">
            <span className="mono break-all">{ver?.web_dist || "—"}</span>
          </KV>
        </div>
        {ver?.commit_dirty ? (
          <p className="mt-2 text-[length:var(--fs-sm)]" style={{ color: "var(--color-warn)" }}>
            这台的代码有未提交改动：跑的不是干净版本，排查问题时先记下这一点。
          </p>
        ) : null}
      </Section>

      {/* ── 浏览器驱动：助手用哪个内核上网 ─────────────────── */}
      <Section
        title="浏览器驱动"
        defaultOpen={false}
      >
        <BrowserDriversCard />
      </Section>

      {/* ── 数据库：现状 + 换库 合成一块（同一件事的两面，不该分两个 Section）── */}
      <Section
        title="数据库"
        count={
          status
            ? `${status.config.driver_label.replace(/（.*?）|\(.*?\)/g, "").trim()} · ${status.table_count} 张表`
            : undefined
        }
        desc={
          status
            ? status.pending_restart
              ? "配置改过但还没生效 —— 重启后才会用新库"
              : status.reachable
                ? "连接正常；换库后要重启才生效"
                : "连不上，去看看下面的连接参数"
            : "读配置中…"
        }
      >
        {status && (
          <>
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span
                className="inline-block h-[7px] w-[7px] shrink-0 translate-y-[-1px] rounded-full"
                style={{ background: status.reachable ? "var(--color-ok)" : "var(--color-err)" }}
                title={status.reachable ? "连接正常" : "连不上"}
              />
              <span className="text-[length:var(--fs-lg)] font-semibold">{status.config.driver_label}</span>
              <span className="text-[length:var(--fs-sm)]" style={{ color: "var(--color-muted)" }}>
                {status.table_count} 张表
                {status.reachable ? "" : " · 连不上"}
              </span>
              <span
                className="ml-auto rounded-full px-1.5 py-[1px] text-[length:var(--fs-xs)] leading-[15px]"
                style={{
                  background: "color-mix(in srgb, var(--color-accent) 12%, transparent)",
                  color: "var(--color-accent)",
                }}
              >
                生效中
              </span>
            </div>

            <div className="mono mt-1.5 truncate text-[length:var(--fs-sm)]" style={{ color: "var(--color-muted)" }} title={status.runtime.describe}>
              {status.runtime.describe}
            </div>
            <div className="mono mt-0.5 truncate text-[length:var(--fs-xs)]" style={{ color: "var(--color-muted)" }} title={status.config_path}>
              配置 {status.config_path}
            </div>

            {status.error && (
              <p className="text-[length:var(--fs-sm)] mt-2" style={{ color: "var(--color-err)" }}>
                {status.error}
              </p>
            )}
            {status.pending_restart && (
              <p className="text-[length:var(--fs-sm)] mt-2" style={{ color: "var(--color-warn)" }}>
                配置已改动但还没生效 —— 重启服务后才会用新库。
              </p>
            )}
          </>
        )}

        {/* 换库是低频动作：默认收起，别让一个空表单占掉整屏 */}
        <button
          type="button"
          onClick={() => setSwitchOpen((v) => !v)}
          aria-expanded={switchOpen}
          className="mt-3 flex w-full items-center gap-1.5 rounded-lg text-left text-[length:var(--fs-sm)]"
          style={{ color: "var(--color-muted)", minHeight: 32 }}
        >
          <span>{switchOpen ? "▾" : "▸"}</span>
          <span className="font-medium">换一个库</span>
          <span className="truncate">· 新库自动建表，旧库不动</span>
        </button>

        {switchOpen ? (
          <>
        <div className="mb-4 mt-2 flex flex-col gap-1.5 sm:grid sm:grid-cols-3 sm:gap-2">
          {drivers.map((d) => {
            const on = driver === d.key;
            const inUse = status?.config.driver === d.key;
            return (
              <button
                key={d.key}
                disabled={switching}
                onClick={() => {
                  setDriver(d.key);
                  setTest(null);
                  setForm((f) => ({ ...f, port: f.port || String(d.default_port || "") }));
                }}
                className="text-left rounded-lg p-2.5 transition-colors"
                style={{
                  background: on
                    ? "color-mix(in srgb, var(--color-accent) 10%, transparent)"
                    : "var(--color-surface-2)",
                  border: `1px solid ${on ? "var(--color-accent)" : "var(--color-border)"}`,
                }}
              >
                <div
                  className="text-[length:var(--fs-base)] font-medium mb-0.5 flex items-center gap-1.5"
                  style={{ color: on ? "var(--color-accent)" : "var(--color-text)" }}
                >
                  {d.label}
                  {inUse && (
                    <span className="text-[10px] text-[var(--color-muted)] font-normal">在用</span>
                  )}
                  {/* 手机：换行后的三张卡本来就只占一行高，选中的那张再给一段说明
                      —— 三张各带三四行说明时这一节要 500px，现在 ~200px。 */}
                  {on && <span className="ml-auto text-[length:var(--fs-xs)] sm:hidden">当前选择</span>}
                </div>
                <div
                  className={`text-[length:var(--fs-sm)] leading-snug text-[var(--color-muted)] max-md:leading-relaxed ${
                    on || inUse ? "" : "max-md:hidden"
                  }`}
                >
                  {d.hint}
                </div>
              </button>
            );
          })}
        </div>

        {/* 连接表单 */}
        <div className="space-y-3">
          {isFile ? (
            <div>
              <div className="label mb-1.5">数据库文件路径</div>
              <input
                className="input text-[length:var(--fs-base)] mono"
                placeholder="留空则用默认：<项目>/data/studio.db"
                value={form.sqlite_path}
                disabled={switching}
                onChange={(e) => {
                  setForm((f) => ({ ...f, sqlite_path: e.target.value }));
                  setTest(null);
                }}
              />
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <div className="label mb-1.5">主机地址</div>
                  <input
                    className="input text-[length:var(--fs-base)] mono"
                    placeholder={driver === "mysql" ? "127.0.0.1" : "127.0.0.1"}
                    value={form.host}
                    disabled={switching}
                    onChange={(e) => {
                      setForm((f) => ({ ...f, host: e.target.value }));
                      setTest(null);
                    }}
                  />
                </div>
                <div>
                  <div className="label mb-1.5">端口</div>
                  <input
                    className="input text-[length:var(--fs-base)] mono"
                    placeholder={String(info?.default_port ?? "")}
                    value={form.port}
                    disabled={switching}
                    onChange={(e) => {
                      setForm((f) => ({ ...f, port: e.target.value }));
                      setTest(null);
                    }}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <div className="label mb-1.5">用户名</div>
                  <input
                    className="input text-[length:var(--fs-base)] mono"
                    value={form.user}
                    disabled={switching}
                    onChange={(e) => {
                      setForm((f) => ({ ...f, user: e.target.value }));
                      setTest(null);
                    }}
                  />
                </div>
                <div>
                  <div className="label mb-1.5">密码</div>
                  <input
                    className="input text-[length:var(--fs-base)]"
                    type="password"
                    placeholder={sameDriver && status?.config.has_password ? "留空 = 不修改" : ""}
                    value={form.password}
                    disabled={switching}
                    onChange={(e) => {
                      setForm((f) => ({ ...f, password: e.target.value }));
                      setTest(null);
                    }}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <div className="label mb-1.5">数据库名</div>
                  <input
                    className="input text-[length:var(--fs-base)] mono"
                    placeholder="agent_studio"
                    value={form.database}
                    disabled={switching}
                    onChange={(e) => {
                      setForm((f) => ({ ...f, database: e.target.value }));
                      setTest(null);
                    }}
                  />
                  <p className="text-[length:var(--fs-sm)] text-[var(--color-muted)] mt-1">不存在会自动创建</p>
                </div>
                {driver === "mysql" && (
                  <div>
                    <div className="label mb-1.5">字符集</div>
                    <input
                      className="input text-[length:var(--fs-base)] mono"
                      value={form.charset}
                      disabled={switching}
                      onChange={(e) => {
                        setForm((f) => ({ ...f, charset: e.target.value }));
                        setTest(null);
                      }}
                    />
                  </div>
                )}
                <div className="flex items-end">
                  <label className="flex items-center gap-2 text-[length:var(--fs-sm)] text-[var(--color-muted)] cursor-pointer pb-2">
                    <input
                      type="checkbox"
                      checked={form.ssl}
                      disabled={switching}
                      onChange={(e) => {
                        setForm((f) => ({ ...f, ssl: e.target.checked }));
                        setTest(null);
                      }}
                    />
                    启用 TLS 加密连接
                  </label>
                </div>
              </div>

              {!passwordReady && (
                <p className="text-[length:var(--fs-sm)]" style={{ color: "var(--color-warn)" }}>
                  切到另一个驱动需要重新填密码（密码不会跨驱动沿用）。
                </p>
              )}
            </>
          )}
        </div>

        {/* 测试结果 */}
        {test && (
          <div
            className="rounded-lg p-3 mt-4"
            style={{
              background: "var(--color-surface-2)",
              border: `1px solid ${test.ok ? "var(--color-ok)" : "var(--color-err)"}`,
            }}
          >
            <div className="text-[length:var(--fs-sm)] font-medium mb-1.5" style={{ color: test.ok ? "var(--color-ok)" : "var(--color-err)" }}>
              {test.ok ? "✓ 测试通过" : "✕ 测试未通过"}
            </div>
            {test.ok ? (
              <ul className="text-[length:var(--fs-sm)] text-[var(--color-muted)] space-y-0.5">
                <li>目标：{test.target}</li>
                <li>
                  表：{test.table_count} 张{test.created_database ? "（数据库是本次自动创建的）" : ""}
                </li>
                {test.server_version && <li className="mono break-all">{test.server_version}</li>}
              </ul>
            ) : (
              <div className="text-[length:var(--fs-sm)] text-[var(--color-muted)] space-y-1">
                {test.problems.length > 0 && (
                  <ul className="list-disc pl-4">
                    {test.problems.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                )}
                {test.error && <div className="mono break-all">{test.error}</div>}
              </div>
            )}
          </div>
        )}

        {/* 操作 */}
        <div className="flex items-center gap-3 mt-4 flex-wrap">
          <button
            className="btn"
            disabled={!!busy || switching}
            onClick={() => void runTest(true)}
          >
            {busy === "test" ? "测试中…" : "测试连接"}
          </button>
          <button className="btn btn-primary" disabled={!canSubmit} onClick={() => void doSwitch()}>
            {busy === "switch" || switching ? "切换中…" : "保存并切换"}
          </button>
          {!test?.ok && (
            <span className="text-[length:var(--fs-sm)] text-[var(--color-muted)]">
              先测试通过才能切换（避免把服务切坏）
            </span>
          )}
        </div>
          </>
        ) : null}
      </Section>

      {/* ── 上传目录 ─────────────────────────────────────────── */}
      <Section
        title="上传目录"
        defaultOpen={false}
        desc={
          <>
            对话与任务里上传的图片/文件存到这个目录；留空 = 用默认目录
            {upCfg && <span className="mono"> （{upCfg.default_dir}）</span>}。
          </>
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <input
            className="input mono min-w-[260px] flex-1"
            value={upDir}
            onChange={(e) => {
              setUpDir(e.target.value);
              setUpDirty(true);
            }}
            placeholder="留空 = 默认目录"
            title="填绝对路径，例如 /srv/agent-uploads"
          />
          <button
            className="btn"
            disabled={upBusy || !upDirty}
            onClick={() => void saveUploadDir(upDir.trim())}
          >
            {upBusy ? "保存中…" : "保存"}
          </button>
          <button
            className="btn"
            disabled={upBusy || !upCfg || upCfg.is_default}
            onClick={() => void saveUploadDir("")}
            title="回到默认目录（data/uploads）"
          >
            用默认
          </button>
        </div>
        {upCfg && (
          <p
            className="mt-2 text-[length:var(--fs-sm)]"
            style={{ color: upCfg.writable ? "var(--color-ok)" : "var(--color-err)" }}
          >
            {upCfg.writable ? "✓ 目录可用（已存在且可写）" : `✗ 不可写：${upCfg.error || "未知原因"}`}
            {upCfg.is_default ? " · 当前用默认目录" : ""}
          </p>
        )}
      </Section>

      {/* 对外接入：把平台当 AG-UI 端点用（任何 AG-UI 客户端都能驱动这些助手） */}
      <Section
        title="对外接入 · AG-UI"
        defaultOpen={false}
      >
        <AguiCard />
      </Section>

      {/* 工具检索：tool_search 的稠密路（向量）端点 —— 没配时纯 BM25 照常工作 */}
      <Section
        title="工具检索 · tool_search"
        defaultOpen={false}
      >
        <ToolSearchCard />
      </Section>

      {/* 内置搜索：Agent 的 web_search 靠它 —— 坏了必须能看见 */}
      <Section
        title="内置搜索 · web_search"
        defaultOpen={false}
      >
        <SearchHealthCard />
      </Section>

      {/* 配置导入导出：数据能带走。放在"数据存哪"下面 —— 同一件事的两面：
          存在哪 / 怎么拿走。按功能分区，能只导助手、只导流程。 */}
      <StoragePanel />

      <Section
        title="配置导入导出"
        desc="按功能导出或全量导出；导入只新增"
        defaultOpen={false}
      >
        <BackupRestore />
      </Section>

      {/* ── 说明 ─────────────────────────────────────────────── */}
      <Section
        title="几点说明"
        desc="数据不搬、要重启、切错自动退回"
        defaultOpen={false}
      >
        <ul className="text-[length:var(--fs-sm)] text-[var(--color-muted)] space-y-1.5 leading-relaxed">
          <li>
            <b>数据不会自动搬过去。</b>切到新库后表会自动建好，但里面是空的 ——
            原来的数据还在旧库里。切回来就能看到。
          </li>
          <li>
            <b>切换会重启服务</b>（几秒钟）。正在跑的 Agent 任务会被中断。
          </li>
          <li>
            <b>密码加密保存</b>，与 LLM 密钥同一套主密钥；界面上不回显。
          </li>
          <li>
            <b>切错了也不怕</b>：连不上或建表失败时，配置根本不会被写入，现有环境不受影响。
            万一新库起来后有问题，服务会自动退回 SQLite。
          </li>
        </ul>
      </Section>
    </div>
  );
}
