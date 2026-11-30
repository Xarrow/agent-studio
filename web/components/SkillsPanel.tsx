"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, fmt } from "@/lib/api";
import { useFirstLoad } from "@/lib/useFirstLoad";
import { isImeEvent } from "@/lib/ime";
import type { Skill, SkillGroup, SkillGroupList, SkillRepoScan } from "@/lib/types";
import { useFeedback } from "@/components/ui/feedback";
import { copyText } from "@/lib/clipboard";
import { Hint, HINTS } from "@/components/ui/hint";
import { DLG_BACKDROP, DLG_CARD, KV, Row, RowList, Segmented } from "@/components/ui/kit";
import Markdown from "@/components/Markdown";
import { SkillDetailPanel, glyphFor, stripFrontmatter } from "@/components/SkillDetailPanel";
import { SkillSourcesDialog } from "@/components/SkillSources";
import {
  IconArchive,
  IconBox,
  IconChevronRight,
  IconClock,
  IconCopy,
  IconFile,
  IconFileText,
  IconFolder,
  IconPlus,
  IconWand,
  IconFileArchive,
  IconLink,
  IconPencil,
  IconPin,
  IconRefresh,
  IconSearch,
  IconSkill,
  IconSpark,
  IconTrash,
} from "@/components/ui/icons";

type Source = "git" | "url" | "local" | "inline" | "upload";

/**
 * Skills 管理面板 —— 现在**嵌在「工具」页里**，不再单独占一个菜单。
 *
 * 为什么不单开一页：Skills 和工具对用户是同一件事（"这个助手能干什么"），
 * 分成两个菜单等于让人先猜"我要找的东西归哪类"。工具页里用页签并排，
 * 一眼看到全部能力，底部/上方的切换也少一次。
 *
 * ``embedded``：嵌进工具页时把页级标题收起来（页签已经写了 Skills，别重复）。
 */
/** 来源用人话说：`agent` 这种类型名对用户没意义，他只关心「谁弄进来的」。 */
function sourceLabel(source: unknown): string {
  const src = (source ?? {}) as Record<string, unknown>;
  const type = String(src.type ?? "").toLowerCase();
  if (type === "agent") {
    const who = String(src.agent_name ?? "").trim();
    return who ? `助手沉淀 · ${who}` : "助手沉淀";
  }
  if (type === "repo" || type === "git") {
    const repo = String(src.repo ?? "").trim();
    return repo ? `仓库 · ${repo}` : "仓库安装";
  }
  if (type === "url") return "网址导入";
  if (type === "import" || type === "zip") return "压缩包导入";
  if (type === "manual" || type === "local" || type === "inline") return "手写";
  return type || "—";
}

/** 状态用人话说：stale = 很久没人读了（照样能用），archived = 已从助手那边撤下 */
const STATE_LABEL: Record<string, { text: string; color: string }> = {
  active: { text: "在用", color: "var(--color-ok)" },
  stale: { text: "闲置", color: "var(--color-warn)" },
  archived: { text: "已归档", color: "var(--color-muted)" },
};

export function SkillsPanel({ embedded = false }: { embedded?: boolean }) {
  const fb = useFeedback();
  /** 骨架只在首屏出现；之后的刷新原地更新，避免整页闪一下 */
  const { loaded, markLoaded } = useFirstLoad();
  const [skills, setSkills] = useState<Skill[]>([]);
  /** 视图：按仓库分组（默认）/ 全部平铺 */
  const [view, setView] = useState<"grouped" | "flat">(() => {
    try {
      // key 带版本：早先存过 "flat" 的浏览器不该继续黏在平铺视图上
      return (window.localStorage.getItem("studio.skills.view2") as "grouped" | "flat") || "grouped";
    } catch {
      return "grouped";
    }
  });
  const [groups, setGroups] = useState<SkillGroup[]>([]);
  /** 每个仓库的检查结果（有更新时显示"3 个技能变动"） */
  const [checks, setChecks] = useState<Record<string, { has_update?: boolean; changed?: string[]; status?: string; message?: string; count?: number }>>({});
  const [openGroups, setOpenGroups] = useState<Set<string>>(() => new Set());
  const [groupBusy, setGroupBusy] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [showImport, setShowImport] = useState(false);
  /** 仓库来源 / 检查更新（两者共用一个对话框） */
  const [showSources, setShowSources] = useState<null | "sources" | "updates">(null);
  /** 详情正文：Markdown 预览 / 源码 */
  const [detailMode, setDetailMode] = useState<"md" | "src">("md");
  const [detail, setDetail] = useState<Skill | null>(null);
  /** 这个技能被哪些助手挂着（详情里显示；undefined = 还在读） */
  const [detailAgents, setDetailAgents] = useState<{ id: string; name: string; enabled: boolean }[] | undefined>(undefined);

  /** 打开详情：先用列表里的瘦身数据出壳（点了就有反应），全文与使用情况随后补上。
      分组视图和平铺视图共用这一个入口 —— 原来分组那边只写了成功分支，
      详情接口一失败就什么都不会发生。 */
  const openSkill = useCallback((s: Skill | string) => {
    const id = typeof s === "string" ? s : s.id;
    if (typeof s !== "string") setDetail(s);
    setDetailAgents(undefined);
    void api
      .skill(id)
      .then((full) => setDetail(full))
      .catch(() => {});
    void api
      .skillAgents(id)
      .then(setDetailAgents)
      .catch(() => setDetailAgents([]));
  }, []);
  /** 就地编辑的 skill（null = 只读视图） */
  const [editing, setEditing] = useState<Skill | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [rows, grouped] = await Promise.all([api.skills(), api.skillGroups()]);
      setSkills(rows);
      setGroups(grouped.groups);
      // 默认折叠：包一多，展开列表要滚好几屏才看到下一个仓库。
      // 组头已经把 仓库名 / 地址 / 技能数 / 检查与同步 放在一行，收起也不丢信息。
      // 用户点开的组会记在 openGroups 里（不随刷新丢）。
    } finally {
      setLoading(false);
      markLoaded();
    }
  }, [markLoaded]);

  /** 自动检查：进页面就按仓库各探一次（并发 3），状态直接显示在卡头 —— 不让用户先点一下才知道 */
  useEffect(() => {
    if (view !== "grouped") return;
    // 只对本地来源自动检查（毫秒级）。远程仓库一次检查要下载归档，
    // 进页面就并发拉三个仓库 = 首屏被网络拖住 —— 状态照常直说"未检查"，由用户点一下。
    const targets = groups.filter((g) => g.source_id && g.kind === "local");
    if (!targets.length) return;
    let cancelled = false;
    void (async () => {
      const queue = [...targets];
      const worker = async () => {
        while (queue.length && !cancelled) {
          const g = queue.shift()!;
          try {
            const r = await api.checkSkillSource(g.source_id);
            if (!cancelled) setChecks((prev) => ({ ...prev, [g.source_id]: r }));
          } catch {
            /* 单个仓库失败不影响其它 */
          }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
    })();
    return () => {
      cancelled = true;
    };
    // 分组列表换了（安装/卸载）才重查；checks 本身不触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, groups.length]);

  const switchView = (v: "grouped" | "flat") => {
    setView(v);
    try {
      window.localStorage.setItem("studio.skills.view2", v);
    } catch {
      /* 隐私模式忽略 */
    }
  };

  /** 仓库级：检查一次（只探一次远程 HEAD） */
  const checkGroup = async (g: SkillGroup) => {
    setGroupBusy(g.source_id || g.name);
    try {
      const r = await api.checkSkillSource(g.source_id);
      setChecks((prev) => ({ ...prev, [g.source_id]: r }));
      if (r.status !== "ok") fb.error("检查失败", r.message || r.status);
      else fb.success(r.has_update ? `${r.count} 个技能有变动` : "已是最新", g.name);
    } catch (e) {
      fb.error("检查失败", e instanceof Error ? e.message : String(e));
    } finally {
      setGroupBusy(null);
    }
  };

  /** 仓库级：一键同步（拉一次，覆盖更新该组全部已装技能） */
  const syncGroup = async (g: SkillGroup) => {
    setGroupBusy(g.source_id || g.name);
    try {
      const r = await api.syncSkillSource(g.source_id);
      await load();
      setChecks((prev) => ({ ...prev, [g.source_id]: { has_update: false, changed: [] } }));
      fb.success(`已同步 ${r.count} 个技能`, g.name);
    } catch (e) {
      fb.error("同步失败", e instanceof Error ? e.message : String(e));
    } finally {
      setGroupBusy(null);
    }
  };

  /** 仓库级：整组启用/停用 */
  const toggleGroupState = async (g: SkillGroup) => {
    const goingOff = g.counts.active > 0;
    setGroupBusy(g.source_id || g.name);
    try {
      await api.setSkillSourceState(g.source_id, goingOff ? "archived" : "active");
      await load();
      fb.success(goingOff ? "整组已停用" : "整组已启用", g.name);
    } catch (e) {
      fb.error("切换失败", e instanceof Error ? e.message : String(e));
    } finally {
      setGroupBusy(null);
    }
  };

  /** 仓库级：整库卸载 */
  const uninstallGroup = async (g: SkillGroup) => {
    // 二次确认在按钮上（点一下变红、再点才执行），不再弹对话框
    setGroupBusy(g.source_id || g.name);
    try {
      const r = await api.uninstallSkillSource(g.source_id);
      await load();
      fb.success(`已卸载 ${r.count} 个技能`);
    } catch (e) {
      fb.error("卸载失败", e instanceof Error ? e.message : String(e));
    } finally {
      setGroupBusy(null);
    }
  };

  /** 管理：重开该仓库的预览勾选面板（回显已装路径） */
  const manageGroup = (g: SkillGroup) => {
    setManage({ group: g });
  };
  const [manage, setManage] = useState<{ group: SkillGroup } | null>(null);

  useEffect(() => {
    void load();
  }, [load]);

  /** 按安装时记下的来源重新装一遍（公司/社区仓库更新了就能一键拉新版） */
  const [updating, setUpdating] = useState(false);
  const update = async (s: Skill) => {
    setUpdating(true);
    try {
      const r = await api.reinstallSkill(s.id);
      const fresh = await api.skill(s.id);
      setDetail(fresh);
      await load();
      fb.success(`「${s.name}」已更新`, `${r.ref}${r.sha ? " · " + r.sha.slice(0, 7) : ""}`);
    } catch (e) {
      fb.error("更新失败", e instanceof Error ? e.message : String(e));
    } finally {
      setUpdating(false);
    }
  };

  /** 固定 / 取消固定：钉住的技能任何自动整理都不碰 */
  const togglePin = async (s: Skill) => {
    try {
      const r = await api.pinSkill(s.id, !s.pinned);
      await load();
      const fresh = await api.skill(s.id);
      setDetail(fresh);
      fb.success(r.pinned ? `已固定「${s.name}」` : `已取消固定「${s.name}」`);
    } catch (e) {
      fb.error("操作失败", e instanceof Error ? e.message : String(e));
    }
  };

  /** 归档：从助手那边撤下，内容留在库里 —— 所以不用确认两次，随时能恢复 */
  const archive = async (s: Skill) => {
    try {
      await api.archiveSkill(s.id);
      await load();
      setDetail(await api.skill(s.id));
      fb.success(`已归档「${s.name}」`, "助手那边撤下，内容还在库里");
    } catch (e) {
      fb.error("归档失败", e instanceof Error ? e.message : String(e));
    }
  };

  const restore = async (s: Skill) => {
    try {
      await api.restoreSkill(s.id);
      await load();
      setDetail(await api.skill(s.id));
      fb.success(`已恢复「${s.name}」`);
    } catch (e) {
      fb.error("恢复失败", e instanceof Error ? e.message : String(e));
    }
  };

  /** 整理一次：闲置降级 + 长期不用归档（只动助手自己攒的，绝不出删除） */
  const [curating, setCurating] = useState(false);
  const curate = async () => {
    setCurating(true);
    try {
      const r = await api.runSkillCurator();
      await load();
      const parts: string[] = [];
      if (r.stale?.length) parts.push(`${r.stale.length} 个标记闲置`);
      if (r.archived?.length) parts.push(`${r.archived.length} 个已归档`);
      fb.success(parts.length ? `整理完成：${parts.join("，")}` : "没有需要整理的技能");
    } catch (e) {
      fb.error("整理失败", e instanceof Error ? e.message : String(e));
    } finally {
      setCurating(false);
    }
  };

  const remove = async (s: Skill) => {
    const ok = await fb.confirm({
      title: `删除 Skill「${s.name}」？`,
      description: "已挂载它的 Agent 会失去这段能力说明。",
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    try {
      await api.deleteSkill(s.id);
      setDetail(null);
      fb.success(`已删除 Skill「${s.name}」`);
      await load();
    } catch (e) {
      fb.error("删除 Skill 失败", e instanceof Error ? e.message : String(e));
    }
  };

  /** 列表里的筛选（在用/闲置/已归档）—— 归档的不该和常用技能混在一屏抢注意力 */
  const [filter, setFilter] = useState<"all" | "active" | "stale" | "archived">("all");
  //: 来源分段：全部 / 系统（只读）/ 三方（只读）/ Agent 沉淀（可写）
  const [nsFilter, setNsFilter] = useState<"all" | "system" | "vendor" | "workspace">("all");
  const [q, setQ] = useState("");

  const nsOf = (s: Skill): "system" | "vendor" | "workspace" => {
    const ns = (s.ns || "").toLowerCase();
    if (ns === "system" || ns === "vendor" || ns === "workspace") return ns;
    const t = String((s.source as Record<string, unknown>)?.type ?? "").toLowerCase();
    if (t === "builtin") return "system";
    if (t === "repo" || t === "git") return "vendor";
    return "workspace";
  };
  const nsCount = { system: 0, vendor: 0, workspace: 0 } as Record<string, number>;
  for (const s of skills) nsCount[nsOf(s)] = (nsCount[nsOf(s)] || 0) + 1;

  const shown = skills.filter((s) => {
    if (nsFilter !== "all" && nsOf(s) !== nsFilter) return false;
    const st = s.state ?? "active";
    if (filter === "active" && st !== "active") return false;
    if (filter === "stale" && st !== "stale") return false;
    if (filter === "archived" && st !== "archived") return false;
    if (q.trim()) {
      const hay = `${s.name} ${s.description ?? ""}`.toLowerCase();
      if (!hay.includes(q.trim().toLowerCase())) return false;
    }
    return true;
  });

  const countOf = (k: "active" | "stale" | "archived") =>
    skills.filter((x) => (x.state ?? "active") === k).length;

  return (
    <div className={embedded ? "" : "p-4 md:p-6 lg:p-7 max-w-5xl"}>
      {/* 新建/导入入口：嵌入工具页时也要可见（否则用户没有任何创建自定义 skill 的地方） */}
      <div className={`flex flex-wrap items-center justify-between gap-2 ${embedded ? "mb-3" : "mb-4"}`}>
        {!embedded && (
          <div>
            <h1 className="text-[22px] font-semibold tracking-tight flex items-center gap-1.5">
              <Hint text={HINTS.skill}>Skills</Hint>
            </h1>
            <p className="text-[length:var(--fs-base)] text-[var(--color-muted)] mt-1">
              预先写好的「做事套路」。装上之后，助手遇到这类任务就知道该按什么步骤做。
            </p>
            <p className="text-[length:var(--fs-sm)] text-[var(--color-muted)] mt-1">
              标准 <span className="mono">SKILL.md</span> 格式，与 Claude Code / Hermes / AgentScope 通用
            </p>
          </div>
        )}
        <div className={`flex items-center gap-2 ${embedded ? "ml-auto" : ""}`}>
          <button
            className="btn"
            disabled={curating}
            title="把长期没人读的标成闲置、更久的归档（只动助手自己攒的，不会删任何东西）"
            onClick={() => void curate()}
          >
            <IconWand size={14} />
            {curating ? "整理中…" : "整理"}
          </button>
          <button className="btn" title="检查已装技能的来源有没有新版本" onClick={() => setShowSources("updates")}>
            <IconRefresh size={14} />
            检查更新
          </button>
          <a
            className="btn"
            href={api.skillExportUrl()}
            download
            title="导出为 .skill 包（每个技能一个目录：SKILL.md + 附件 + 元数据；可直接再导入）"
          >
            <IconFileArchive size={14} />
            导出
          </a>
          <button className="btn btn-primary" onClick={() => setShowImport(true)}>
            <IconPlus size={14} />
            新建 / 导入
          </button>
        </div>
      </div>

      {showSources && (
        <SkillSourcesDialog
          initialTab={showSources}
          onClose={() => setShowSources(null)}
          onInstalled={() => void load()}
        />
      )}

      {showImport && (
        <ImportDialog
          onClose={() => setShowImport(false)}
          onDone={async () => {
            setShowImport(false);
            await load();
          }}
        />
      )}

      {/* 搜索 + 状态筛选：技能一多，先给"缩小范围"再给"看内容" */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative min-w-[160px] flex-1">
          <IconSearch
            size={14}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--color-muted)]"
          />
          <input
            className="input"
            /* .input 的 padding 是 CSS 类给的，Tailwind 的 pl-8 压不住（同页已有先例）
               → 内联，保证图标和文字不重叠 */
            style={{ paddingLeft: 30 }}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜名字或说明"
            aria-label="搜索 Skill"
          />
        </div>
        <Segmented
          value={view}
          onChange={(k) => switchView(k as "grouped" | "flat")}
          options={[
            { key: "grouped", label: "按仓库分组" },
            { key: "flat", label: "全部平铺" },
          ]}
        />
        <Segmented
          value={nsFilter}
          onChange={(k) => setNsFilter(k as "all" | "system" | "vendor" | "workspace")}
          options={[
            { key: "all", label: "全部来源", count: skills.length },
            { key: "system", label: "系统", count: nsCount.system },
            { key: "vendor", label: "三方", count: nsCount.vendor },
            { key: "workspace", label: "Agent 沉淀", count: nsCount.workspace },
          ]}
        />
        <Segmented
          value={filter}
          onChange={(k) => setFilter(k as "all" | "active" | "stale" | "archived")}
          options={[
            { key: "all", label: "全部", count: skills.length },
            { key: "active", label: "在用", count: countOf("active") },
            { key: "stale", label: "闲置", count: countOf("stale") },
            { key: "archived", label: "已归档", count: countOf("archived") },
          ]}
        />
      </div>

      {manage && (
        <ImportDialog
          initialRef={manage.group.address || manage.group.name}
          preselect={manage.group.skills.map((x) => x.path).filter(Boolean)}
          onClose={() => setManage(null)}
          onDone={async () => {
            setManage(null);
            await load();
          }}
        />
      )}

      {!loaded ? (
        <div className="card p-6 text-[length:var(--fs-base)] text-[var(--color-muted)]">加载中…</div>
      ) : view === "grouped" ? (
        <GroupedSkills
          groups={groups.filter((g) => {
            if (!q.trim()) return true;
            const hay = `${g.name} ${g.address} ${g.skills.map((x) => x.name).join(" ")}`.toLowerCase();
            return hay.includes(q.trim().toLowerCase());
          })}
          checks={checks}
          /* 搜索中把命中的组自动展开：不然搜出来一个组名，点进去还得再展开一次 */
          open={
            q.trim()
              ? new Set(
                  groups
                    .filter((g) => {
                      const hay = `${g.name} ${g.address} ${g.skills.map((x) => x.name).join(" ")}`.toLowerCase();
                      return hay.includes(q.trim().toLowerCase());
                    })
                    .map((g) => g.source_id || g.name),
                )
              : openGroups
          }
          busy={groupBusy}
          onToggleOpen={(k) =>
            setOpenGroups((prev) => {
              const next = new Set(prev);
              if (next.has(k)) next.delete(k);
              else next.add(k);
              return next;
            })
          }
          onCheck={checkGroup}
          onSync={syncGroup}
          onManage={manageGroup}
          onToggleState={toggleGroupState}
          onUninstall={uninstallGroup}
          onOpen={(id) => {
            // 分组里只有精简字段；拿同 id 的完整条目先出壳。
            // 这一步很关键：某些技能详情有 5MB（全部附件内联），
            // 等它回来再弹，用户看到的就是"点了没反应"。
            const full = skills.find((x) => x.id === id);
            openSkill(full ?? id);
          }}
          onRemoveSkill={async (id, name) => {
            try {
              await api.deleteSkill(id);
              await load();
              fb.success(`已移除「${name}」`);
            } catch (e) {
              fb.error("移除失败", e instanceof Error ? e.message : String(e));
            }
          }}
          onToggleSkill={async (id, next) => {
            try {
              await api.setSkillState(id, next);
              await load();
            } catch (e) {
              fb.error("切换失败", e instanceof Error ? e.message : String(e));
            }
          }}
        />
      ) : shown.length === 0 ? (
        <div className="card p-8 text-center">
          <IconSkill size={22} className="mx-auto mb-2 text-[var(--color-muted)]" />
          <div className="text-[length:var(--fs-base)]" style={{ color: "var(--color-muted)" }}>
            {skills.length === 0
              ? "还没有 Skill。可以从 Git 仓库、URL、服务器本地目录导入，或直接写一份。"
              : "这个筛选下没有技能"}
          </div>
          {skills.length === 0 && (
            <button className="btn btn-primary mt-3" onClick={() => setShowImport(true)}>
              + 新建 / 导入 Skill
            </button>
          )}
        </div>
      ) : (
        <RowList>
          {shown.map((s) => {
            const g = glyphFor(s.source);
            const st = s.state ?? "active";
            const meta = STATE_LABEL[st] ?? STATE_LABEL.active;
            return (
              <Row
                key={s.id}
                wrapActions={false}
                onToggle={() => openSkill(s)}
                actions={<IconChevronRight size={16} className="text-[var(--color-muted)]" />}
              >
                <span
                  className="grid h-8 w-8 shrink-0 place-items-center rounded-[var(--radius-sm)]"
                  style={{ background: g.bg, color: g.fg }}
                >
                  <g.Ico size={16} />
                </span>
                <span className="min-w-0 flex-1">
                  {/* 第一行：名字 + 固定 + 状态 + 来源 —— 全横排，窄屏也不换行
                      （来源 tag 本来在第三行，和三个数字挤在一起；挪上来以后
                       左边是"它是什么"，右边留给人看描述） */}
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-[length:var(--fs-md)] font-medium">{s.name}</span>
                    {(() => {
                      const ns = nsOf(s);
                      const label = ns === "system" ? "系统" : ns === "vendor" ? "三方" : "沉淀";
                      const ro = ns !== "workspace";
                      return (
                        <span
                          className="shrink-0 rounded px-1 py-[1px] text-[length:var(--fs-xs)]"
                          title={ro ? `${label}来源：只读（随同步/版本更新）` : "Agent 沉淀：可编辑"}
                          style={{
                            background: "var(--color-surface-2)",
                            color: ns === "workspace" ? "var(--color-accent)" : "var(--color-text-3)",
                          }}
                        >
                          {label}
                          {ro ? " · 只读" : ""}
                        </span>
                      );
                    })()}
                    {s.source_stale && (
                      <span
                        className="shrink-0 rounded px-1 py-[1px] text-[length:var(--fs-xs)]"
                        title="来源文档出了新版本，或所属标签下加了新文档 —— 可到知识中心按该标签重新生成"
                        style={{
                          background: "color-mix(in srgb, var(--color-warn, #d97706) 14%, transparent)",
                          color: "var(--color-warn, #d97706)",
                        }}
                      >
                        来源已变化
                      </span>
                    )}
                    {s.pinned && (
                      <span title="已固定：自动整理不会动它" className="shrink-0" style={{ color: "var(--color-accent)" }}>
                        <IconPin size={12} />
                      </span>
                    )}
                    <span
                      className="inline-flex shrink-0 items-center gap-1 text-[length:var(--fs-xs)]"
                      style={{ color: meta.color }}
                    >
                      <span className="h-1.5 w-1.5 rounded-full" style={{ background: meta.color }} aria-hidden="true" />
                      {meta.text}
                    </span>
                    <span className="tag ml-auto hidden shrink-0 sm:inline-flex">{sourceLabel(s.source)}</span>
                  </span>
                  {s.description && (
                    <span className="mt-0.5 block truncate text-[length:var(--fs-sm)]" style={{ color: "var(--color-muted)" }}>
                      {s.description}
                    </span>
                  )}
                  {/* 第三行：只留三个数，一律用图标 + 短词 ——
                      「3 个附件 · 用了 12 次 · 最后 2 天前」这种长句在手机上必换行，
                      换行后整行就被撑成"一条一条竖着往下堆"。 */}
                  <span
                    className="mt-1 flex items-center gap-3 text-[length:var(--fs-sm)]"
                    style={{ color: "var(--color-muted)" }}
                  >
                    <span className="inline-flex items-center gap-1 whitespace-nowrap" title="附件数">
                      <IconFile size={12} />
                      {s.files_count ?? Object.keys(s.files ?? {}).length}
                    </span>
                    <span className="inline-flex items-center gap-1 whitespace-nowrap" title="被读进上下文的次数">
                      <IconRefresh size={12} />
                      {s.use_count ?? 0}
                    </span>
                    <span className="inline-flex min-w-0 items-center gap-1" title="最后一次被读进上下文">
                      <IconClock size={12} className="shrink-0" />
                      <span className="truncate">
                        {s.last_used_at ? fmt.relative(s.last_used_at) : "没读过"}
                      </span>
                    </span>
                  </span>
                </span>
              </Row>
            );
          })}
        </RowList>
      )}

      {/* 详情：右侧全高抽屉（手机全屏）。管理一个对象该有整块地方，
          不是右下角一张小抄 —— SKILL.md 是长文，塞浮卡就只剩一条缝。 */}
      {detail && (
        <SkillDetailPanel
          agents={detailAgents}
          skill={detail}
          sourceText={sourceLabel(detail.source)}
          stateText={(STATE_LABEL[detail.state ?? "active"] ?? STATE_LABEL.active).text}
          stateColor={(STATE_LABEL[detail.state ?? "active"] ?? STATE_LABEL.active).color}
          updating={updating}
          onClose={() => {
            setDetail(null);
            setEditing(null);
          }}
          onUpdate={
            String(detail.source?.repo ?? "") !== "" ? () => void update(detail) : undefined
          }
          onPin={() => void togglePin(detail)}
          onArchive={() => void archive(detail)}
          onRestore={() => void restore(detail)}
          onEdit={() => setEditing(detail)}
          onRemove={() => void remove(detail)}
        >
          {editing?.id === detail.id ? (
            <SkillEditor
              skill={detail}
              onCancel={() => setEditing(null)}
              onSaved={async (s) => {
                setEditing(null);
                await load();
                setDetail(s);
              }}
            />
          ) : (
            <article>
              {/* 正文头：像读一份文档，不是看一段日志 */}
              <div className="mb-2 flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-[length:var(--fs-sm)]" style={{ color: "var(--color-muted)" }}>
                  <IconFileText size={13} />
                  <span className="mono">SKILL.md</span>
                  <span>·</span>
                  <span>{(detail.content ?? "").length} 字符</span>
                  <span>·</span>
                  <span>{stripFrontmatter(detail.content ?? "").split("\n").length} 行</span>
                </span>
                <div className="flex items-center gap-1">
                  <Segmented
                    value={detailMode}
                    onChange={(k) => setDetailMode(k as "md" | "src")}
                    options={[
                      { key: "md", label: "预览" },
                      { key: "src", label: "源码" },
                    ]}
                  />
                  <button
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[length:var(--fs-sm)] hover:bg-[var(--color-surface-2)]"
                    style={{ color: "var(--color-accent)" }}
                    onClick={() => {
                      void copyText(detail.content ?? "").then((ok) =>
                        ok ? fb.success("已复制正文") : fb.error("复制失败"),
                      );
                    }}
                  >
                    <IconCopy size={12} />
                    复制
                  </button>
                </div>
              </div>

              {/* 真正的 Markdown 渲染 —— 之前是 <pre> 裸文本，最丑的一点 */}
              {!String(detail.content ?? "").trim() ? (
                <div
                  className="rounded-[var(--radius-md)] p-6 text-center text-[length:var(--fs-base)] bg-[var(--color-surface)]"
                  style={{ borderColor: "var(--color-border)", color: "var(--color-text-3)" }}
                >
                  暂无详情文档（这个技能的 SKILL.md 读不到或为空）
                </div>
              ) : detailMode === "src" ? (
                <pre
                  className="mono max-h-[60vh] overflow-auto rounded-[var(--radius-md)] p-4 text-[length:var(--fs-sm)] leading-relaxed bg-[var(--color-surface)]"
                  style={{ borderColor: "var(--color-border)", background: "var(--color-bg)", whiteSpace: "pre-wrap" }}
                >
                  {detail.content}
                </pre>
              ) : (
                <div
                  className="max-h-[60vh] overflow-auto rounded-[var(--radius-md)] p-4 bg-[var(--color-surface)]"
                  style={{ borderColor: "var(--color-border)", background: "var(--color-bg)" }}
                >
                  <Markdown text={stripFrontmatter(detail.content ?? "")} />
                </div>
              )}

              {/* 附件单独一段（正文看得见之后，附件不该插在中间打断阅读） */}
              {Object.keys(detail.files ?? {}).length > 0 && (
                <div className="mt-3">
                  <div className="mb-1.5 inline-flex items-center gap-1.5 text-[length:var(--fs-sm)]" style={{ color: "var(--color-muted)" }}>
                    <IconFile size={13} />
                    附件 {Object.keys(detail.files).length} 个
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {Object.keys(detail.files).map((f) => (
                      <span key={f} className="tag mono">
                        {f}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </article>
          )}
        </SkillDetailPanel>
      )}
    </div>
  );
}

// --------------------------------------------------------------------------- //
function ImportDialog({
  onClose,
  onDone,
  initialRef = "",
  preselect = [],
}: {
  onClose: () => void;
  onDone: () => void;
  /** 从「仓库分组 → 增减技能」进来时预填仓库地址 */
  initialRef?: string;
  /** 已装过的技能路径：扫描回来后回显勾选 */
  preselect?: string[];
}) {
  const [source, setSource] = useState<Source>("git");
  const [url, setUrl] = useState("");
  const [ref, setRef] = useState("");
  const [subpath, setSubpath] = useState("");
  const fb = useFeedback();
  const [path, setPath] = useState("");
  const [content, setContent] = useState(
    "---\nname: my-skill\ndescription: 一句话说明这个 Skill 做什么\n---\n\n# 使用说明\n\n在这里写给 Agent 的指令…\n",
  );
  const [name, setName] = useState("");
  /** 上传：一个文件（zip / .skills / tar.gz / md），可选解压目录 */
  const [file, setFile] = useState<File | null>(null);
  const [fileDir, setFileDir] = useState("");
  const [dropHover, setDropHover] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // ── 仓库安装：一条引用 → 预览 → 勾选装（对应 npx skills add owner/repo）──
  /** 引用：owner/repo、owner/repo/skills/名字、owner/repo@v1.2、GitHub 链接都认 */
  const [repoRef, setRepoRef] = useState(initialRef);
  const [repoPin, setRepoPin] = useState("");
  const [scan, setScan] = useState<SkillRepoScan | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  /** 不是 GitHub 的老路（任意 git 主机）：默认收起，需要时才露出来 */
  const [legacyGit, setLegacyGit] = useState(false);
  /** 影子命令（本机没有 Node 时用） */
  const [cliBusy, setCliBusy] = useState(false);
  const [cliMsg, setCliMsg] = useState<string | null>(null);

  // 从「增减技能」进来：地址已预填，直接扫一次，回显已勾选的技能
  useEffect(() => {
    if (initialRef) void doScan();
    // doScan 只依赖 repoRef/repoPin（首轮已就绪），不需要跟着变
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const installCli = async () => {
    setCliBusy(true);
    setCliMsg(null);
    try {
      const r = await api.installSkillsCli();
      const lines = [`已写入 ${r.written.join("、") || "（无）"}`, r.on_path ? r.hint : "还需要一步：" + r.hint];
      if (r.skipped.length) lines.push("没覆盖（本机已有同名命令）：" + r.skipped.join("、"));
      setCliMsg(lines.join("\n"));
      fb.success("影子命令装好了", r.on_path ? "现在就能用 npx skills add …" : "按提示加进 PATH 后可用");
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      setCliMsg(`没装上：${m}`);
      fb.error("安装影子命令失败", m);
    } finally {
      setCliBusy(false);
    }
  };

  const doScan = async () => {
    setBusy(true);
    setErr(null);
    setScan(null);
    try {
      // 走新的来源解析（本地目录 / GitLab / 企业实例都认）；老的 scanSkillRepo 只认 GitHub
      const r = await api.remoteScan({ ref: repoRef, ref_pin: repoPin || undefined });
      const ref = r.ref as { slug?: string; raw?: string };
      setScan({
        repo: String(ref.slug || ref.raw || repoRef),
        ref: String((r.meta as { commit?: string }).commit || ""),
        sha: String((r.meta as { commit?: string }).commit || "") || null,
        description: null,
        stars: null,
        license: null,
        web_url: String(ref.raw || repoRef),
        download: String((r.meta as { url?: string }).url || ""),
        skills: r.skills.map((k) => ({
          path: k.path,
          name: k.name,
          description: k.description,
          files: 0,
          convention: true,
        })),
      } as unknown as SkillRepoScan);
      // 回显已装：从仓库分组点「管理」进来时，勾上这条路已有的那些；
      // 否则只有一个技能就直接勾上（大多数技能仓库就是这个形状）
      const already = r.skills.filter((x) => preselect.includes(x.path)).map((x) => x.path);
      setPicked(already.length ? already : r.skills.length === 1 ? [r.skills[0].path] : []);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const doInstall = async () => {
    if (scan && scan.skills.length > 1 && picked.length === 0) {
      setErr("先勾选要装的技能（或点「全选」）");
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const r = await api.remoteInstall({ ref: repoRef, ref_pin: repoPin || undefined, paths: picked });
      const n = (r.installed ?? []).length;
      fb.success(n > 1 ? `装好 ${n} 个 Skill` : `装好 Skill：${r.installed?.[0]?.name ?? ""}`, repoRef);
      onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  /**
   * 输入框里放的可能是引用（owner/repo）也可能是**整条命令**
   * （npx skills add owner/repo --skill x）—— 两种都直接发给后端，
   * 用户从 README 抄哪一行都行。
   */
  function skillInput(text: string, pin: string) {
    const t = text.trim();
    const isCmd = /^(npx|pnpx|bunx|pnpm|yarn|skills)\b/.test(t);
    return isCmd ? { command: t } : { ref: t, ref_pin: pin || undefined };
  }

  const submit = async () => {
    setErr(null);
    // 手写导入：内容还是**预填模板原样**就拦下来 —— 直接提交会多一条叫
    // my-skill 的占位技能（真机审计确认过路径全程可点）。改过一个字才放行。
    const TEMPLATE = "---\nname: my-skill\ndescription: 一句话说明这个 Skill 做什么\n---\n\n# 使用说明\n\n在这里写给 Agent 的指令…\n";
    if (source === "inline" && content.trim() === TEMPLATE.trim()) {
      setErr("内容还是模板原样 —— 先把 name / description / 指令改成你的，再导入。");
      return;
    }
    setBusy(true);
    try {
      // 上传分支：走 multipart，不走 JSON 导入
      if (source === "upload") {
        if (!file) {
          setErr("先选一个文件（.zip / .skills / .tar.gz / .md）");
          setBusy(false);
          return;
        }
        const r = await api.uploadSkill(file, fileDir.trim() || undefined);
        fb.success(
          r.count > 0
            ? `已安装 ${r.count} 个技能${r.extracted_to ? `，解压在 ${r.extracted_to}` : ""}`
            : "包是空的（没找到 SKILL.md）",
        );
        onDone();
        return;
      }
      const r = await api.importSkill({
        source,
        url: url || undefined,
        ref: ref || undefined,
        subpath: subpath || undefined,
        path: path || undefined,
        content: source === "inline" ? content : undefined,
        name: name || undefined,
      });
      fb.success(`导入成功：${r.count} 个 Skill`);
      onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={DLG_BACKDROP}>
      <div className={`${DLG_CARD} max-w-2xl p-5`}>
        <h2 className="text-[16px] font-medium mb-1">装 Skill</h2>
        <p className="text-[length:var(--fs-sm)] text-[var(--color-muted)] mb-4">
          抄一条 GitHub 引用就行（跟 <span className="mono">npx skills add</span> 一样），
          也可以给单个 SKILL.md 链接、服务器上的目录，或直接手写一份。
        </p>

        {/* 四种来源：图标先给眼睛一个锚点，再读文字确认 —— 纯文字四个按钮要靠读完才知道选哪个 */}
        <div className="mb-4 grid grid-cols-2 gap-1.5 sm:grid-cols-5">
          {(
            [
              ["git", "GitHub 仓库", IconBox],
              ["url", "单个 URL", IconLink],
              ["local", "服务器本地", IconFolder],
              ["upload", "上传文件", IconFile],
              ["inline", "手写", IconPencil],
            ] as [Source, string, React.ComponentType<{ size?: number }>][]
          ).map(([k, label, Ico]) => {
            const on = source === k;
            return (
              <button
                key={k}
                className="flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-[length:var(--fs-base)] transition-colors bg-[var(--color-surface)]"
                style={{
                  borderColor: on ? "var(--color-accent)" : "var(--color-border)",
                  background: on ? "color-mix(in srgb, var(--color-accent) 8%, transparent)" : "var(--color-surface)",
                  color: on ? "var(--color-accent)" : "var(--color-text)",
                }}
                onClick={() => setSource(k)}
              >
                <Ico size={15} />
                {label}
              </button>
            );
          })}
        </div>

        <div className="space-y-3.5">
          {source === "git" && (
            <>
              {!legacyGit ? (
                <>
                  <div>
                    <label className="label">仓库引用</label>
                    <div className="flex gap-2">
                      <input
                        className="input mono flex-1"
                        value={repoRef}
                        onChange={(e) => setRepoRef(e.target.value)}
                        placeholder="npx skills add owner/repo ，或贴 npx --registry=… 包名@版本 add 技能名"
                        onKeyDown={(e) => {
                          // 组字中的 Enter 是输入法选字，不是「预览」
                          if (e.key === "Enter" && !isImeEvent(e)) {
                            if (repoRef.trim() && !busy) void doScan();
                          }
                        }}
                      />
                      <button
                        className="btn shrink-0"
                        disabled={busy || !repoRef.trim()}
                        onClick={() => void doScan()}
                      >
                        {busy ? "取回中…" : "预览"}
                      </button>
                    </div>
                    <p className="text-[length:var(--fs-sm)] text-[var(--color-muted)] mt-1">
                      owner/repo，也可以带仓库内目录（owner/repo/skills/web-design）或版本（@v2.16.0）；
                      从 README 抄整条命令（npx skills add …）也行
                    </p>
                  </div>

                  {/* 没有 Node 的机器：把 npx 换成影子命令，README 那一行就能照抄 */}
                  <div className="flex items-center gap-2 flex-wrap text-[length:var(--fs-sm)] text-[var(--color-muted)]">
                    <span>这台机器没有 Node？</span>
                    <button
                      type="button"
                      data-tap
                      className="hover:underline"
                      style={{ color: "var(--color-accent)" }}
                      disabled={cliBusy}
                      onClick={() => void installCli()}
                    >
                      {cliBusy ? "安装中…" : "装上 npx 影子命令"}
                    </button>
                    <span>
                      装完就能直接跑 <span className="mono">npx skills add …</span>（只认 skills 命令，不碰别的包）
                    </span>
                  </div>
                  {cliMsg && (
                    <div
                      className="rounded-lg px-2.5 py-2 text-[length:var(--fs-sm)] mono break-all"
                      style={{ background: "var(--color-surface-2)" }}
                    >
                      {cliMsg}
                    </div>
                  )}

                  {scan && (
                    <div className="rounded-xl p-3 bg-[var(--color-surface)]">
                      <div className="flex items-center gap-2 flex-wrap">
                        <a
                          href={scan.web_url}
                          target="_blank"
                          rel="noreferrer"
                          className="mono text-[length:var(--fs-base)] hover:underline"
                          style={{ color: "var(--color-accent)" }}
                        >
                          {scan.repo}
                        </a>
                        <span className="tag">{scan.ref}</span>
                        {scan.sha && <span className="mono text-[length:var(--fs-xs)] text-[var(--color-muted)]">{scan.sha.slice(0, 7)}</span>}
                        {typeof scan.stars === "number" && (
                          <span className="text-[length:var(--fs-sm)] text-[var(--color-muted)]">★ {scan.stars}</span>
                        )}
                        {scan.license && <span className="text-[length:var(--fs-sm)] text-[var(--color-muted)]">{scan.license}</span>}
                      </div>
                      {scan.description && (
                        <p className="text-[length:var(--fs-sm)] text-[var(--color-muted)] mt-1">{scan.description}</p>
                      )}
                      <div className="mt-2 space-y-1">
                        {scan.skills.map((it) => {
                          const on = picked.includes(it.path);
                          return (
                            <button
                              key={it.path || it.name}
                              type="button"
                              className="w-full text-left rounded-lg px-2 py-1.5 flex items-start gap-2 hover:bg-[var(--color-surface-2)]"
                              style={{ background: on ? "color-mix(in srgb, var(--color-accent) 8%, transparent)" : undefined }}
                              onClick={() =>
                                setPicked((p) => (on ? p.filter((x) => x !== it.path) : [...p, it.path]))
                              }
                            >
                              <span
                                className="mt-[3px] w-3.5 h-3.5 rounded-[var(--radius-xs)] shrink-0 flex items-center justify-center"
                                style={{
                                  borderColor: on ? "var(--color-accent)" : "var(--color-border)",
                                  background: on ? "var(--color-accent)" : "transparent",
                                }}
                              >
                                {on && (
                                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="var(--color-accent-contrast)" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                    <path d="M20 6L9 17l-5-5" />
                                  </svg>
                                )}
                              </span>
                              <span className="min-w-0">
                                <span className="text-[length:var(--fs-base)] font-medium">{it.name}</span>
                                {it.path && (
                                  <span className="mono text-[length:var(--fs-xs)] text-[var(--color-muted)] ml-1.5">{it.path}</span>
                                )}
                                {it.description && (
                                  <span className="block text-[length:var(--fs-sm)] text-[var(--color-muted)] line-clamp-2">
                                    {it.description}
                                  </span>
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                      <div className="flex items-center gap-2 mt-2.5">
                        <span className="text-[length:var(--fs-sm)] text-[var(--color-muted)]">
                          {picked.length === 0
                            ? "勾一个再装"
                            : `已选 ${picked.length} 个 · 附件一起搬`}
                        </span>
                        <button
                          className="btn btn-primary btn-sm ml-auto"
                          disabled={busy || picked.length === 0}
                          onClick={() => void doInstall()}
                        >
                          {busy ? "装着呢…" : "装进来"}
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="flex items-center gap-2 flex-wrap">
                    <div>
                      <label className="label">版本（可空）</label>
                      <input
                        className="input mono"
                        value={repoPin}
                        onChange={(e) => setRepoPin(e.target.value)}
                        placeholder="v2.16.0 / main / commit"
                      />
                    </div>
                    <button
                      type="button"
                      className="text-[length:var(--fs-sm)] text-[var(--color-muted)] hover:underline self-end pb-2"
                      onClick={() => setLegacyGit(true)}
                    >
                      不是 GitHub？用克隆地址
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="flex items-center gap-2">
                    <span className="text-[length:var(--fs-sm)] text-[var(--color-muted)]">任意 Git 主机</span>
                    <button
                      type="button"
                      className="text-[length:var(--fs-sm)] hover:underline"
                      style={{ color: "var(--color-accent)" }}
                      onClick={() => setLegacyGit(false)}
                    >
                      回到 GitHub 引用
                    </button>
                  </div>
                  <div>
                    <label className="label">仓库地址</label>
                    <input
                      className="input mono"
                      value={url}
                      onChange={(e) => setUrl(e.target.value)}
                      placeholder="https://gitlab.com/user/awesome-skills"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="label">分支 / Tag（可空）</label>
                      <input className="input mono" value={ref} onChange={(e) => setRef(e.target.value)} />
                    </div>
                    <div>
                      <label className="label">子目录（可空）</label>
                      <input
                        className="input mono"
                        value={subpath}
                        onChange={(e) => setSubpath(e.target.value)}
                        placeholder="skills/"
                      />
                    </div>
                  </div>
                </>
              )}
            </>
          )}

          {source === "url" && (
            <div>
              <label className="label">SKILL.md 的直链</label>
              <input
                className="input mono"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://raw.githubusercontent.com/…/SKILL.md"
              />
            </div>
          )}

          {source === "local" && (
            <>
              <div>
                <label className="label">服务器上的目录路径</label>
                <input
                  className="input mono"
                  value={path}
                  onChange={(e) => setPath(e.target.value)}
                  placeholder="/srv/skills"
                />
              </div>
              <div>
                <label className="label">子目录（可空）</label>
                <input
                  className="input mono"
                  value={subpath}
                  onChange={(e) => setSubpath(e.target.value)}
                />
              </div>
            </>
          )}

          {source === "inline" && (
            <>
              <div>
                <label className="label">名称（可空，优先用 frontmatter 里的）</label>
                <input
                  className="input mono"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div>
                <label className="label">SKILL.md 内容</label>
                <textarea
                  className="input mono"
                  rows={12}
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                />
              </div>
            </>
          )}

          {source === "upload" && (
            <>
              <div>
                <label className="label">技能包</label>
                <div
                  className="rounded-[var(--radius-md)] border-dashed px-3 py-4 text-center text-[length:var(--fs-sm)] transition-colors bg-[var(--color-surface)]"
                  style={{
                    borderColor: dropHover ? "var(--color-accent)" : "var(--color-border)",
                    background: dropHover ? "var(--bg-selected)" : "transparent",
                    color: "var(--color-text-3)",
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDropHover(true);
                  }}
                  onDragLeave={() => setDropHover(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDropHover(false);
                    const f = e.dataTransfer.files?.[0];
                    if (f) setFile(f);
                  }}
                  onClick={() => document.getElementById("skill-upload-input")?.click()}
                >
                  {file ? (
                    <span className="mono" style={{ color: "var(--color-text-2)" }}>
                      {file.name} · {(file.size / 1024).toFixed(0)}KB
                    </span>
                  ) : (
                    <>拖文件到这里，或<span style={{ color: "var(--color-accent)" }}>点选</span>（.zip / .skills / .tar.gz / .md）</>
                  )}
                  <input
                    id="skill-upload-input"
                    type="file"
                    accept=".skill,.zip,.skills,.tar,.gz,.tgz,.md,.json"
                    className="hidden"
                    onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                  />
                </div>
              </div>
              <div>
                <label className="label">解压到（可空，默认 uploads/skills/时间戳-包名）</label>
                <input
                  className="input mono"
                  placeholder="例如 my-skills/2026-11"
                  value={fileDir}
                  onChange={(e) => setFileDir(e.target.value)}
                />
                <p className="mt-1 text-[length:var(--fs-xs)] text-[var(--color-muted)]">
                  相对于服务器工作目录；包里的所有 SKILL.md 都会被找到并加进技能库，
                  原始文件保留在这个目录里方便你继续改。
                </p>
              </div>
            </>
          )}

          {err && <div className="text-[length:var(--fs-sm)] text-[var(--color-err)]">{err}</div>}
        </div>

        <div className="flex justify-end gap-2 mt-5">
          <button className="btn" onClick={onClose}>
            {source === "git" && !legacyGit ? "关闭" : "取消"}
          </button>
          {/* GitHub 引用这条路是「预览 → 勾选 → 装进来」，动作在预览卡里，
              底部不再放一个语义重复的「导入」（它会走另一条老接口） */}
          {(source !== "git" || legacyGit) && (
            <button className="btn btn-primary" disabled={busy} onClick={submit}>
              {busy ? "导入中…" : "导入"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// --------------------------------------------------------------------------- //
function SkillEditor({
  skill,
  onCancel,
  onSaved,
}: {
  skill: Skill;
  onCancel: () => void;
  onSaved: (s: Skill) => void | Promise<void>;
}) {
  /**
   * 页面自定义 Skill 编辑器 —— 语法规范就是 SKILL.md 本身：
   * description（常驻在助手提示里，一行写清"什么时候用我"）+ Markdown 正文（懒加载，按需才读）。
   * 参照 Claude Code 的机制：description 是路由索引、正文是数据。
   */
  const fb = useFeedback();
  const [content, setContent] = useState(skill.content ?? "");
  const [busy, setBusy] = useState(false);

  // 从 frontmatter 实时解析 name/description（与后端 parse_skill_md 同规则）
  const m = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/);
  let fmName = skill.name;
  let fmDesc = skill.description;
  if (m) {
    const nm = m[1].match(/^name:\s*(.+)$/m);
    const dm = m[1].match(/^description:\s*(.+)$/m);
    if (nm) fmName = nm[1].trim();
    if (dm) fmDesc = dm[1].trim();
  }
  const hasFrontmatter = Boolean(m);
  // 常驻成本提示：description 约 1 token/2 字符（中英混合估）
  const residentTokens = Math.ceil((fmDesc?.length ?? 0) / 2);

  const save = async () => {
    if (!hasFrontmatter) {
      fb.error("缺 frontmatter", "开头用 --- 包住 name 和 description");
      return;
    }
    setBusy(true);
    try {
      const s = await api.updateSkill(skill.id, { content });
      fb.success(`已保存「${s.name}」`);
      await onSaved(s);
    } catch (e) {
      fb.error("保存失败", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 text-[length:var(--fs-sm)] text-[var(--color-muted)]">
        <span className="mono">{fmName}</span>
        <span>·</span>
        <span>
          常驻成本 ≈ {residentTokens} tokens（只有 description 进提示，正文用到才读）
        </span>
      </div>
      <textarea
        className="input mono text-[length:var(--fs-sm)] w-full"
        rows={16}
        value={content}
        onChange={(e) => setContent(e.target.value)}
        spellCheck={false}
      />
      <div className="text-[length:var(--fs-sm)] text-[var(--color-muted)]">
        格式：开头的 <span className="mono">---</span> 里写 name 和 description；正文写给
        Agent 的步骤、命令、坑。description 写"什么时候用我"，别写目录。
      </div>
      <div className="flex gap-2">
        <button className="btn btn-primary" disabled={busy} onClick={save}>
          {busy ? "保存中…" : "保存"}
        </button>
        <button className="btn" onClick={onCancel}>
          取消
        </button>
      </div>
    </div>
  );
}

/**
 * 按仓库分组的手风琴视图。
 *
 * 一级 = 来源仓库（卡片头：名字、分支、commit、已装数、检查/同步/管理/整组开关/···），
 * 二级 = 该仓库下已装的技能（缩进、单独开关与状态、点开看详情）。
 * 没有来源的技能（手写/本地/助手沉淀）统一归到「本地与手写技能」一张卡里。
 */
function GroupedSkills({
  groups,
  checks,
  open,
  busy,
  onToggleOpen,
  onCheck,
  onSync,
  onManage,
  onToggleState,
  onUninstall,
  onOpen,
  onToggleSkill,
  onRemoveSkill,
}: {
  groups: SkillGroup[];
  checks: Record<string, { has_update?: boolean; changed?: string[]; status?: string; message?: string; count?: number }>;
  open: Set<string>;
  busy: string | null;
  onToggleOpen: (key: string) => void;
  onCheck: (g: SkillGroup) => void;
  onSync: (g: SkillGroup) => void;
  onManage: (g: SkillGroup) => void;
  onToggleState: (g: SkillGroup) => void;
  onUninstall: (g: SkillGroup) => void;
  onOpen: (id: string) => void;
  onToggleSkill: (id: string, next: "active" | "archived") => void;
  onRemoveSkill: (id: string, name: string) => void;
}) {
  const fb = useFeedback();
  /** 菜单锚点：记的是按钮位置，不是"哪一行的菜单" —— portal 到 body 后必须自己算坐标 */
  const [menu, setMenu] = useState<{ key: string; x: number; y: number; up: boolean } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // Esc 关菜单（焦点在哪儿都关）
  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [menu]);
  /* 破坏性动作就地二段确认：第一次点只是把按钮变成「确认移除」，4 秒内再点才真做。
     不用弹窗 —— 弹窗打断注意力，而这个动作本身可撤销成本很低（重装即可）。 */
  const [confirmSkill, setConfirmSkill] = useState<string | null>(null);
  const [confirmRepo, setConfirmRepo] = useState<string | null>(null);
  useEffect(() => {
    if (!confirmSkill) return;
    const t = setTimeout(() => setConfirmSkill(null), 4000);
    return () => clearTimeout(t);
  }, [confirmSkill]);
  useEffect(() => {
    if (!confirmRepo) return;
    const t = setTimeout(() => setConfirmRepo(null), 4000);
    return () => clearTimeout(t);
  }, [confirmRepo]);
  if (groups.length === 0) {
    return (
      <div className="card p-8 text-center">
        <IconSkill size={22} className="mx-auto mb-2 text-[var(--color-muted)]" />
        <div className="text-[length:var(--fs-base)]" style={{ color: "var(--color-muted)" }}>
          还没有技能。用「新建 / 导入」从仓库装一个，它会以「仓库 → 技能」的形式出现在这里。
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-2.5">
      {groups.map((g) => {
        const key = g.source_id || g.name;
        const isOpen = open.has(key);
        const check = checks[g.source_id];
        const remote = Boolean(g.source_id) && g.kind !== "local";
        const allOff = g.counts.active === 0;
        return (
          <div key={key} className="card overflow-hidden">
            {/* 卡片头：仓库级信息 + 仓库级动作 */}
            <div
              className="flex flex-wrap items-start gap-2 px-3 py-2.5"
              style={{ background: "var(--color-surface-2)" }}
            >
              <button
                type="button"
                className="flex min-w-0 flex-1 items-start gap-2 text-left"
                onClick={() => onToggleOpen(key)}
                aria-expanded={isOpen}
              >
                <svg
                  width="11"
                  height="11"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  className="mt-[5px] shrink-0"
                  style={{ transform: isOpen ? "rotate(90deg)" : "none", transition: "transform var(--dur-1)", color: "var(--color-muted)" }}
                >
                  <path d="M9 6l6 6-6 6" />
                </svg>
                <span className="min-w-0">
                  {/* 第一行 = 仓库（这一组的"爹"）：名字最大、带分支与 commit */}
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[length:var(--fs-md)] font-semibold">{g.name}</span>
                    {g.branch && (
                      <span className="mono shrink-0 rounded px-1.5 py-[1px] text-[length:var(--fs-xs)]" style={{ background: "var(--bg-hover)", color: "var(--color-text-2)" }}>
                        {g.branch}
                      </span>
                    )}
                    {g.installed_commit && (
                      <span className="mono shrink-0 text-[length:var(--fs-xs)]" style={{ color: "var(--color-text-3)" }} title={g.installed_commit}>
                        {g.installed_commit.slice(0, 7)}
                      </span>
                    )}
                  </span>
                  {/* 第二行 = 出处与规模：地址 + "N 个技能"（父级一眼可数） */}
                  <span className="mt-0.5 flex flex-wrap items-center gap-1.5">
                    {g.address && g.address.replace(/^https?:\/\//, "").replace(/\.git$/, "") !== g.name && (
                      <span className="mono truncate text-[length:var(--fs-xs)]" style={{ color: "var(--color-text-3)", maxWidth: 320 }} title={g.address}>
                        {g.address}
                      </span>
                    )}
                    <span
                      className="shrink-0 rounded-full px-1.5 py-[1px] text-[length:var(--fs-xs)] tabular-nums"
                      style={{ background: "var(--bg-hover)", color: "var(--color-text-2)" }}
                    >
                      {g.counts.installed} 个技能{g.counts.active !== g.counts.installed ? ` · 在用 ${g.counts.active}` : ""}
                    </span>
                  </span>
                </span>
                {/* 更新状态常驻：没检查过也明说，不让用户先点一下才知道 */}
                {remote && (
                  <span
                    className="shrink-0 rounded-full px-1.5 py-[1px] text-[length:var(--fs-xs)]"
                    style={{
                      background: check?.has_update
                        ? "color-mix(in srgb, var(--color-warn) 16%, transparent)"
                        : "var(--bg-hover)",
                      color: check?.has_update ? "var(--color-warn)" : "var(--color-text-3)",
                    }}
                  >
                    {busy === key && check == null
                      ? "检查中…"
                      : check == null
                        ? "未检查"
                        : check.status && check.status !== "ok"
                          ? check.status === "timeout"
                            ? "检查超时（可重试）"
                            : check.status === "unreachable"
                              ? "暂时连不上"
                              : `检查失败：${check.status}`
                          : check.has_update
                            ? `有新版本 · ${check.changed?.length ?? check.count ?? 0} 个技能变动`
                            : "已是最新"}
                  </span>
                )}
              </button>

              <div className="flex shrink-0 items-center gap-1.5">
                {/* 按组导出：这一组技能打成一个 .skill（和顶部「导出」同一个接口） */}
                <a
                  className="btn h-7 text-[length:var(--fs-sm)]"
                  href={api.skillExportUrl(g.skills.map((x) => x.id))}
                  download
                  title={`把这一组 ${g.skills.length} 个技能导出为 .skill`}
                >
                  导出
                </a>
                {g.source_id && (
                  <>
                    <button className="btn h-7 text-[length:var(--fs-sm)]" disabled={busy === key} onClick={() => onCheck(g)} title="只探一次该仓库的远程 HEAD">
                      检查更新
                    </button>
                    <button
                      className={check?.has_update ? "btn btn-primary h-7 text-[length:var(--fs-sm)]" : "btn h-7 text-[length:var(--fs-sm)]"}
                      disabled={busy === key}
                      onClick={() => onSync(g)}
                      title={check?.has_update ? "拉取该仓库最新内容并更新这一组技能" : "重新拉一次该仓库（内容没变就是空跑）"}
                    >
                      同步
                    </button>
                    <button className="btn h-7 text-[length:var(--fs-sm)]" disabled={busy === key} onClick={() => onManage(g)}>
                      增减技能
                    </button>
                    <button className="btn h-7 text-[length:var(--fs-sm)]" disabled={busy === key} onClick={() => onToggleState(g)}>
                      {allOff ? "启用整组" : "停用整组"}
                    </button>
                    <button
                      className="btn h-7 px-1.5 text-[length:var(--fs-sm)]"
                      style={{
                        color: confirmRepo === key ? "var(--color-bg)" : "var(--color-danger)",
                        background: confirmRepo === key ? "var(--color-danger)" : undefined,
                      }}
                      title={
                        confirmRepo === key
                          ? `再点一次：删掉这个仓库下全部 ${g.counts.installed} 个技能`
                          : `整库移除（${g.counts.installed} 个技能）`
                      }
                      disabled={busy === key}
                      onClick={() => {
                        if (confirmRepo === key) {
                          setConfirmRepo(null);
                          onUninstall(g);
                        } else {
                          setConfirmRepo(key);
                        }
                      }}
                    >
                      {confirmRepo === key ? `确认移除 ${g.counts.installed} 个` : <IconTrash size={13} />}
                    </button>
                    <div className="relative">
                      <button
                        className="btn h-7 px-1.5 text-[length:var(--fs-sm)]"
                        title="更多操作"
                        aria-haspopup="menu"
                        aria-expanded={menu?.key === key}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (menu?.key === key) {
                            setMenu(null);
                            return;
                          }
                          const r = e.currentTarget.getBoundingClientRect();
                          const W = 180;
                          const H = 132;
                          const up = r.bottom + H > window.innerHeight - 8;
                          const x = Math.min(Math.max(8, r.right - W), window.innerWidth - W - 8);
                          setMenu({ key, x, y: up ? r.top - 6 : r.bottom + 6, up });
                        }}
                      >
                        ···
                      </button>
                      {menu?.key === key &&
                        createPortal(
                          <>
                            <div className="fixed inset-0 z-40" onClick={() => setMenu(null)} />
                            <div
                              ref={menuRef}
                              role="menu"
                              className="fixed z-50 w-[180px] rounded-[var(--radius-md)] py-1"
                              style={{
                                left: menu.x,
                                top: menu.up ? undefined : menu.y,
                                bottom: menu.up ? window.innerHeight - menu.y : undefined,
                                background: "var(--color-surface)",
                                border: "1px solid var(--color-border)",
                                boxShadow: "var(--shadow-2)",
                              }}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                role="menuitem"
                                className="block w-full px-3 py-1.5 text-left text-[length:var(--fs-sm)] hover:bg-[var(--bg-selected)]"
                                onClick={() => {
                                  setMenu(null);
                                  void copyText(`npx skills add ${g.address || g.name}`).then((ok) =>
                                    ok ? fb.success("已复制安装命令", g.address || g.name) : fb.error("复制失败"),
                                  );
                                }}
                              >
                                复制安装命令
                              </button>
                              {/^https?:\/\//.test(g.address) && (
                                <a
                                  role="menuitem"
                                  href={g.address.replace(/\.git$/, "")}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="block px-3 py-1.5 text-[length:var(--fs-sm)] hover:bg-[var(--bg-selected)]"
                                  onClick={() => setMenu(null)}
                                >
                                  打开原仓库
                                </a>
                              )}
                              <div className="my-1 h-px" style={{ background: "var(--color-border)" }} />
                              <button
                                role="menuitem"
                                className="block w-full px-3 py-1.5 text-left text-[length:var(--fs-sm)]"
                                style={{ color: "var(--color-danger)" }}
                                onClick={() => {
                                  setMenu(null);
                                  onUninstall(g);
                                }}
                              >
                                整库移除（{g.counts.installed} 个）
                              </button>
                            </div>
                          </>,
                          document.body,
                        )}
                    </div>
                  </>
                )}
                {!g.source_id && !g.legacy_repo && (
                  <span className="text-[length:var(--fs-xs)]" style={{ color: "var(--color-text-3)" }}>
                    手写 / 本地 / 助手沉淀
                  </span>
                )}
              </div>
            </div>

            {/* 卡片内：该仓库下的技能 */}
            {isOpen && (
              <div className="">
                {/* 子项列表整体挂一条竖线（从仓库那一行延伸下来），
                    每个子项再用一段横线接上去 —— 父子关系是画出来的，不是猜的 */}
                <div className="relative ml-[26px] border-l py-1 pl-4">
                  {g.skills.map((k, idx) => (
                  <div
                    key={k.id}
                    role="button"
                    tabIndex={0}
                    className="relative flex cursor-pointer items-center gap-2 rounded-[var(--radius-xs)] py-1.5 pr-2 transition-colors hover:bg-[var(--bg-selected)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
                    style={{ outlineColor: "var(--color-accent)" }}
                    onClick={() => onOpen(k.id)}
                    onKeyDown={(e) => {
                      if (isImeEvent(e)) return;         // 中文组字中的回车 = 选字，不是打开
                      if (e.key === "Enter") {
                        e.preventDefault();
                        onOpen(k.id);
                      }
                    }}
                    title="点开看详情（SKILL.md 全文）"
                  >
                    <span
                      aria-hidden="true"
                      className="absolute -left-4 h-px w-3"
                      style={{ background: "var(--color-border)", top: "50%" }}
                    />
                    <button className="min-w-0 flex-1 text-left" onClick={() => onOpen(k.id)} title={k.path || k.name}>
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[length:var(--fs-base)]">{k.name}</span>
                        {(k as unknown as { source_stale?: boolean }).source_stale ? (
                          <span
                            className="shrink-0 rounded px-1 py-[1px] text-[10px]"
                            title="来源文档出了新版本，或所属标签下加了新文档 —— 可到知识中心按该标签重新生成"
                            style={{
                              background: "color-mix(in srgb, var(--color-warn, #d97706) 14%, transparent)",
                              color: "var(--color-warn, #d97706)",
                            }}
                          >
                            来源已变化
                          </span>
                        ) : null}
                        <span
                          className="shrink-0 rounded px-1 py-[1px] text-[10px]"
                          style={{ background: "var(--bg-hover)", color: "var(--color-text-3)" }}
                          title={`所属仓库：${g.name}`}
                        >
                          {g.name.split("/").pop()}
                        </span>
                      </div>
                      <div className="truncate text-[length:var(--fs-xs)]" style={{ color: "var(--color-text-3)" }}>
                        {k.description || "（没有说明）"}
                      </div>
                      <div className="flex items-center gap-1">
                        <span
                          className="mono min-w-0 truncate text-[length:var(--fs-xs)]"
                          style={{ color: "var(--color-text-3)", opacity: 0.9 }}
                          title={k.location || ""}
                        >
                          {k.location || "（没有落盘路径）"}
                        </span>
                        {k.location && (
                          <button
                            type="button"
                            className="shrink-0 rounded p-0.5 hover:bg-[var(--bg-hover)]"
                            title="复制路径"
                            aria-label="复制路径"
                            style={{ color: "var(--color-text-3)" }}
                            onClick={(e) => {
                              e.stopPropagation();
                              void copyText(k.location!).then((ok) =>
                                ok ? fb.success("路径已复制", k.location) : fb.error("复制失败", k.location),
                              );
                            }}
                            onMouseDown={(e) => e.stopPropagation()}
                          >
                            <IconCopy size={11} />
                          </button>
                        )}
                      </div>
                    </button>
                    <span
                      className="shrink-0 rounded px-1.5 py-[1px] text-[length:var(--fs-xs)]"
                      style={{
                        background: "var(--bg-hover)",
                        color: k.state === "active" ? "var(--color-ok)" : "var(--color-text-3)",
                      }}
                    >
                      {k.state === "active" ? "在用" : k.state === "stale" ? "闲置" : "未用"}
                    </span>
                    <button
                      className="btn h-6 px-1.5 text-[length:var(--fs-xs)]"
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleSkill(k.id, k.state === "active" ? "archived" : "active");
                      }}
                      title={k.state === "active" ? "停用（助手立刻不再看到它）" : "启用"}
                    >
                      {k.state === "active" ? "停用" : "启用"}
                    </button>
                    <button
                      className="btn h-6 px-1.5 text-[length:var(--fs-xs)]"
                      style={{
                        color: confirmSkill === k.id ? "var(--color-bg)" : "var(--color-danger)",
                        background: confirmSkill === k.id ? "var(--color-danger)" : undefined,
                      }}
                      title={confirmSkill === k.id ? "再点一次就删掉这一个技能" : "移除这一个技能（只影响它自己）"}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (confirmSkill === k.id) {
                          setConfirmSkill(null);
                          onRemoveSkill(k.id, k.name);
                        } else {
                          setConfirmSkill(k.id);
                        }
                      }}
                    >
                      {confirmSkill === k.id ? "确认移除" : "移除"}
                    </button>
                  </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
