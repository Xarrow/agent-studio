"""AgentScope 运行时适配器。

把 AgentScope 的 ``Agent`` 包装成平台的 ``AgentRuntime`` 契约：

- ``capabilities()``  ← 声明能力（前端据此渲染表单）
- ``validate()``      ← 静态校验
- ``compile()``       ← 定义 → Agent 实例
- ``run()``           ← ``reply_stream`` 事件流 → 统一事件流

注意：``run()`` 产出的事件**不填** ``run_id``/``seq``，由 runner 统一分配，
保证跨运行时的一致性。
"""

from __future__ import annotations

import hashlib
import inspect
import json
import logging
import os
import shutil as _sh
import time
from collections.abc import AsyncIterator
from pathlib import Path

from sqlalchemy import select
from typing import Any

from ... import platform_env
from ...config import settings
from ...schemas import AgentDefinition
from ..base import (
    AgentRuntime,
    CompiledAgent,
    HitlResponse,
    Issue,
    RuntimeCapabilities,
    TurnContext,
    UnifiedEvent,
)
from .compile import (
    BUILTIN_PLATFORMS,
    BUILTIN_SAFETY,
    BUILTIN_TOOLS,
    PROVIDER_CREDENTIALS,
    build_agent,
    build_mcp_client,
)
from .normalize import is_final_message, normalize_event

logger = logging.getLogger(__name__)


async def _maybe_await(value: Any) -> Any:
    if inspect.isawaitable(value):
        return await value
    return value


SKILL_VIEW_DIR_NAME = ".skills-view"
#: 保留多少个不同「技能集合」的视图（内容变更会产生新指纹，旧的由 GC 回收）
SKILL_VIEW_KEEP = 30


def _skill_signature(bound_names: list[str], skills_dir: Path) -> str:
    """按「绑了哪些技能 + 每个 SKILL.md 的大小/修改时间」算指纹。

    内容变了就落到新目录，旧视图自然过期 —— 不会因为共享一份而让某个会话
    读到旧版技能。
    """
    h = hashlib.sha1()
    for name in sorted(set(bound_names)):
        h.update(name.encode("utf-8"))
        try:
            st = (skills_dir / name / "SKILL.md").stat()
            h.update(f":{st.st_size}:{st.st_mtime_ns}".encode())
        except OSError:
            h.update(b":-")
    return h.hexdigest()[:16]


def _view_complete(view: Path, bound_names: list[str], skills_dir: Path) -> bool:
    if not view.is_dir():
        return False
    wanted = [n for n in bound_names if (skills_dir / n / "SKILL.md").is_file()]
    return all((view / n / "SKILL.md").is_file() for n in wanted)


def _gc_views(root: Path) -> None:
    try:
        dirs = [p for p in root.iterdir() if p.is_dir() and not p.name.startswith(".")]
        if len(dirs) <= SKILL_VIEW_KEEP:
            return
        dirs.sort(key=lambda p: p.stat().st_mtime, reverse=True)
        for old in dirs[SKILL_VIEW_KEEP:]:
            _sh.rmtree(old, ignore_errors=True)
    except OSError:  # pragma: no cover —— GC 失败不该影响执行
        pass


def build_skill_view(
    bound_names: list[str],
    skills_dir: Path,
    work_dir: Path | None = None,
) -> Path:
    """按助手绑定生成技能视图（**全局共享一份**，不再往会话目录里拷）。

    为什么共享：以前每个会话都在自己的 ``work_dir/.skills-view`` 里 copytree 一份，
    磁盘随会话数线性膨胀（实测 10 个会话 379 个文件 / 5.7MB），而且这些文件就在
    会话工作目录内 —— 对话的文件列表、产物判定会把它们当用户文件列出来。

    现在：视图建在 ``<skills 库的父目录>/.skills-view/<指纹>/``，同一组技能只落一份
    真实拷贝，所有会话共用；指纹包含 SKILL.md 的大小与 mtime，技能一改就换新目录。

    **仍然是真实拷贝，不能用软链**：AgentScope 的 ``LocalSkillLoader`` 用
    ``os.walk``(``followlinks=False``) 扫目录，软链目录一律跳过 —— 实测软链视图里
    一个技能都发现不了，Toolkit 不注册 ``Skill`` 工具，而提示词里的「可用技能」表
    还在（它直接读磁盘）→ 模型被指去用一个不存在的工具。

    失败按空目录处理（宁缺毋滥）：读不到绑定就等于没有技能，不能退回全量。
    """
    skills_dir = Path(skills_dir)
    root = skills_dir.parent / SKILL_VIEW_DIR_NAME

    # 旧版遗留：会话目录里的逐会话拷贝。建新视图时顺手清掉（幂等，可反复跑）。
    if work_dir is not None:
        legacy = Path(work_dir) / SKILL_VIEW_DIR_NAME
        if legacy.is_dir():
            _sh.rmtree(legacy, ignore_errors=True)

    from ... import skills_layout

    idx = skills_layout.name_index(skills_dir)

    view = root / _skill_signature(bound_names, skills_dir)
    if _view_complete(view, bound_names, skills_dir):
        return view

    try:
        root.mkdir(parents=True, exist_ok=True)
        tmp = root / f".tmp-{os.getpid()}-{time.time_ns()}"
        tmp.mkdir(parents=True, exist_ok=False)
        for name in bound_names:
            src = idx.get(name) or (skills_dir / name)
            if (src / "SKILL.md").is_file():
                _sh.copytree(src, tmp / name, dirs_exist_ok=True, symlinks=False)
        if view.exists():
            _sh.rmtree(view, ignore_errors=True)
        os.replace(tmp, view)  # 原子发布：别的并发请求要么看到旧的、要么看到完整的
    except Exception:  # noqa: BLE001 —— 视图建不起来给空目录
        logger.warning("技能过滤视图创建失败，本次按零技能处理", exc_info=True)
        try:
            empty = root / f"empty-{os.getpid()}"
            empty.mkdir(parents=True, exist_ok=True)
            return empty
        except Exception:  # pragma: no cover
            return view
    _gc_views(root)
    return view


class AgentScopeCompiled(CompiledAgent):
    """AgentScope 编译产物。"""

    def __init__(
        self,
        agent_id: str,
        agent: Any,
        model: Any,
        work_dir: str | None = None,
        mcp_clients: list[Any] | None = None,
    ) -> None:
        self.agent_id = agent_id
        self.runtime = "agentscope"
        self.agent = agent
        self.model = model
        self.work_dir = work_dir
        #: 这次运行开的 MCP 连接 —— 必须在 dispose 时关掉，否则每跑一次
        #: 就漏一个子进程（stdio server）或一条长连接，跑几十次机器就满了。
        self.mcp_clients: list[Any] = list(mcp_clients or [])
        #: 最后一次运行的最终消息（由 run 填充，runner 读取后写 run.output）
        self.last_output: dict[str, Any] | None = None
        self._disposed = False

    async def dispose(self) -> None:
        if self._disposed:
            return
        self._disposed = True
        for client in self.mcp_clients:
            try:
                close = getattr(client, "close", None)
                if callable(close):
                    await _maybe_await(close())
            except Exception as exc:  # pragma: no cover
                logger.debug("关闭 MCP 连接失败: %s", exc)
        self.mcp_clients = []
        for obj in (self.model, self.agent):
            for attr in ("aclose", "close", "shutdown"):
                fn = getattr(obj, attr, None)
                if callable(fn):
                    try:
                        await _maybe_await(fn())
                    except Exception as exc:  # pragma: no cover
                        logger.debug("dispose %s.%s 失败: %s", type(obj).__name__, attr, exc)
                    break


class AgentScopeRuntime(AgentRuntime):
    name = "agentscope"

    # ------------------------------------------------------------------ #
    # 能力声明
    # ------------------------------------------------------------------ #
    def capabilities(self) -> RuntimeCapabilities:
        return RuntimeCapabilities(
            name=self.name,
            display_name="AgentScope v2",
            supports_hitl=True,
            supports_thinking=True,
            supports_structured_output=True,
            supports_skills=True,
            supports_middlewares=True,
            # 平台把 max_iters=-1 翻译成哨兵大值，因此这里可以声明支持
            supports_unlimited_iters=True,
            supports_no_timeout=True,
            # 多轮：compile 时用 Agent.observe() 预置历史消息
            supports_multi_turn=True,
            # 记忆：拼接进 System Prompt
            supports_memory=True,
            # AgentScope 的内置工具默认不做路径沙箱（有权限机制但需显式配置）
            sandboxes_tool_paths=False,
            notes="Python 运行时，进程内直接构造 Agent；事件模型最完整（含 HITL 与内容块级 delta）。",
            option_schema={
                "type": "object",
                "properties": {
                    "react_config": {
                        "type": "object",
                        "title": "ReAct 循环",
                        "properties": {
                            "max_iters": {
                                "type": "integer",
                                "title": "最大迭代轮数",
                                "default": 50,
                                "minimum": 1,
                                "maximum": 500,
                            },
                            "structured_output_grace_iters": {
                                "type": "integer",
                                "title": "结构化输出宽限轮次",
                                "default": 5,
                                "minimum": 1,
                            },
                            "stop_on_reject": {
                                "type": "boolean",
                                "title": "用户拒绝时停止",
                                "default": False,
                            },
                        },
                    },
                    "context_config": {
                        "type": "object",
                        "title": "上下文压缩",
                        "properties": {
                            "trigger_ratio": {
                                "type": "number",
                                "title": "触发压缩比例",
                                "default": 0.8,
                                "minimum": 0.1,
                                "maximum": 0.9,
                            },
                            "reserve_ratio": {
                                "type": "number",
                                "title": "保留比例",
                                "default": 0.1,
                                "minimum": 0.01,
                                "maximum": 0.9,
                            },
                            "compression_tool_enabled": {
                                "type": "boolean",
                                "title": "启用压缩工具",
                                "default": True,
                            },
                        },
                    },
                    "injection_config": {
                        "type": "object",
                        "title": "运行时注入",
                        "properties": {
                            "inject_runtime_state": {
                                "type": "boolean",
                                "title": "注入运行时状态",
                                "default": True,
                            },
                            "timezone": {
                                "type": "string",
                                "title": "时区",
                                "default": "Asia/Shanghai",
                            },
                        },
                    },
                    "model_config": {
                        "type": "object",
                        "title": "模型容错",
                        "properties": {
                            "max_retries": {
                                "type": "integer",
                                "title": "重试次数",
                                "default": 0,
                                "minimum": 0,
                                "maximum": 10,
                            }
                        },
                    },
                },
            },
        )

    # ------------------------------------------------------------------ #
    # 校验
    # ------------------------------------------------------------------ #
    async def validate(self, definition: AgentDefinition) -> list[Issue]:
        issues: list[Issue] = []

        # 模型
        spec = definition.model
        if spec.provider not in PROVIDER_CREDENTIALS:
            issues.append(
                Issue(
                    level="error",
                    field="model.provider",
                    message=f"不支持的 provider: {spec.provider}",
                )
            )
        if not spec.name:
            issues.append(Issue(level="error", field="model.name", message="模型名不能为空"))
        if spec.provider not in {"ollama"} and not spec.credential_ref and not spec.api_key:
            issues.append(
                Issue(
                    level="warning",
                    field="model.credential_ref",
                    message="未配置凭据，运行时需要提供 api_key",
                )
            )

        # 参数
        params = spec.params or {}
        temp = params.get("temperature")
        if temp is not None and not (0 <= float(temp) <= 2):
            issues.append(
                Issue(level="error", field="model.params.temperature", message="temperature 应在 0~2")
            )

        # 限值（null=未设置，取 schema 默认，不做比较）
        limits = definition.limits
        if limits.max_iters is not None and limits.max_iters < -1:
            issues.append(
                Issue(
                    level="error",
                    field="limits.max_iters",
                    message="max_iters 必须 ≥ -1（-1 表示不限制轮数）",
                )
            )
        if (
            limits.max_iters == -1
            and limits.timeout_s is not None
            and limits.timeout_s <= 0
        ):
            issues.append(
                Issue(
                    level="warning",
                    field="limits.timeout_s",
                    message="轮数不限制且未设超时，执行可能失控（建议设置超时兜底）",
                )
            )
        if limits.timeout_s is not None and 0 < limits.timeout_s < 10:
            issues.append(
                Issue(
                    level="warning",
                    field="limits.timeout_s",
                    message="超时过短（< 10s），复杂任务可能来不及完成",
                )
            )

        # 工具名冲突
        names = [t.ref for t in definition.tools if t.enabled]
        if len(names) != len(set(names)):
            issues.append(Issue(level="warning", field="tools", message="存在重复的工具引用"))

        return issues

    # ------------------------------------------------------------------ #
    # 编译
    # ------------------------------------------------------------------ #
    async def compile(self, definition: AgentDefinition, **ctx: Any) -> AgentScopeCompiled:
        api_key = ctx.get("api_key")
        specs = ctx.get("tools") or []
        work_dir = Path(ctx.get("work_dir") or settings.work_dir)
        # 技能是**平台级**资产（data/work/skills，界面里导入/沉淀的都在那），
        # 不是每个会话目录里的私货 —— 以前这里拼的是 work_dir/"skills"（会话目录），
        # 目录不存在 ⇒ LocalSkillLoader 空转 ⇒ 技能从来没进过助手的手里。
        skills_dir = Path(settings.work_dir) / "skills"
        context: TurnContext | None = ctx.get("context")

        # ── MCP：把挂在这个助手上的服务器的工具**探测回来**并进 toolkit ──
        # 连接在这里开、在 dispose 里关（stdio 会起子进程，漏关就跑一次漏一个）。
        # 失败只告警不中断：一台 MCP 连不上，不该让整个助手不可用。
        mcp_clients: list[Any] = []
        mcp_tools: list[Any] = []
        server_ids = [str(x) for x in (getattr(definition, "mcp_servers", None) or [])]
        if server_ids:
            try:
                from ...db import SessionLocal
                from ...models import McpServer

                async with SessionLocal() as session:
                    for sid in server_ids:
                        row = await session.get(McpServer, sid)
                        if row is None:
                            # 兼容"填的是名字不是 id"：API/脚本直接写定义时很容易这样，
                            # 静默跳过会让助手少几十个工具，还看不出原因（实测踩到）
                            from sqlalchemy import select as _select

                            row = (
                                await session.execute(
                                    _select(McpServer).where(McpServer.name == str(sid))
                                )
                            ).scalars().first()
                        if row is None:
                            logger.warning("MCP 引用找不到（既不是 id 也不是名字）：%s", sid)
                            continue
                        if not row.enabled:
                            logger.info("MCP「%s」已停用，跳过", row.name)
                            continue
                        # 凭据在密文列里（env/headers 明文列已废弃），统一走 open_io 解密
                        from ...api.mcp import open_io

                        env, headers = open_io(row)
                        client = build_mcp_client(
                            {
                                "name": row.name,
                                "transport": row.transport,
                                "command": row.command,
                                "args": list(row.args or []),
                                "url": row.url,
                                "env": env,
                                "headers": headers,
                            }
                        )
                        if row.transport != "http":
                            await client.connect()
                        got = await client.list_tools()
                        mcp_tools.extend(got)
                        mcp_clients.append(client)
                        logger.info("MCP「%s」装载 %d 个工具", row.name, len(got))
            except Exception as exc:  # noqa: BLE001
                logger.warning("MCP 工具装载失败（这次照常跑，只是少那部分工具）: %s", exc)
                for c in mcp_clients:
                    try:
                        await c.close()
                    except Exception:  # pragma: no cover
                        pass
                mcp_clients, mcp_tools = [], []

        from ...runner.ctx import current_run_ctx

        _run_ctx = current_run_ctx()

        # 技能语义（用户定案）：**全局共享池 + 每助手显式选择**。
        # 技能目录只是候选池；助手能用的 = 界面上勾选的（agent_skill 绑定）。
        # 勾选（PUT /api/agents definition.skills）→ _sync_relations 写 agent_skill
        # → 这里读绑定 symlink 进过滤视图。**零绑定 = 没有技能**（与工具一致，
        # 不做全量回退 —— 失败即全量会让"用户移除了"悄悄失效）。
        _aid = str(_run_ctx.get("agent_id") or "")
        _bound_names: list[str] = []
        if _aid:
            try:
                from ...db import SessionLocal
                from ...models import AgentSkill, Skill as SkillRow

                async with SessionLocal() as _s:
                    _bound_names = list(
                        (
                            await _s.execute(
                                select(SkillRow.name)
                                .join(AgentSkill, AgentSkill.skill_id == SkillRow.id)
                                .where(AgentSkill.agent_id == _aid)
                                .where(SkillRow.state == "active")
                            )
                        ).scalars()
                    )
            except Exception:  # noqa: BLE001 —— 读不到按空处理：宁可少给不可滥给
                logger.warning("读技能绑定失败，本次按零技能处理", exc_info=True)
        if _bound_names:
            # 库里勾着的技能，盘上不一定在（换机器/清缓存就会这样）。
            # 不补的话，助手只能看到"碰巧还在"的那几个 —— 用户那边就是"我勾了但找不到"。
            from ...skills_lifecycle import ensure_skill_files

            await ensure_skill_files(_bound_names)
        _view = build_skill_view(_bound_names, skills_dir, work_dir)
        skills_dir = _view
        logger.info("技能选择：%s 挂了 %d 个 → %s", _aid, len(_bound_names), _view)

        # 平台级「无限制」开关（默认关）：开了就不再拦凭据目录与受保护目录。
        # 每次编译都读一次，改完设置下一轮就生效（不用重启服务）。
        try:
            from ...db import SessionLocal as _UnresSession
            from ...settings_store import get_setting as _unres_get
            from ... import guardrails as _gr_unres

            async with _UnresSession() as _us:
                _unres = bool(await _unres_get(_us, "unrestricted_access", False))
            _gr_unres.set_unrestricted(_unres)
            if _unres:
                logger.warning("权限：平台已开启「无限制」，凭据目录与受保护目录不再拦截（命令黑名单仍生效）")
        except Exception:  # noqa: BLE001 —— 读不到就按默认（关）
            logger.debug("读取 unrestricted_access 失败，按默认关闭处理", exc_info=True)

        # 会话级「这个工具别再问了」—— 编译前读一次，交给守卫与权限引擎
        session_allow: list[str] = []
        _sid = str((ctx.get("context").session_id if ctx.get("context") else "") or "")
        if _sid:
            try:
                from ...db import SessionLocal
                from ...models import SessionAllow

                async with SessionLocal() as _s:
                    session_allow = list(
                        (
                            await _s.execute(
                                select(SessionAllow.tool_name).where(
                                    SessionAllow.session_id == _sid
                                )
                            )
                        ).scalars()
                    )
            except Exception:  # noqa: BLE001 —— 读不到就当没配，不影响执行
                logger.debug("读会话允许清单失败", exc_info=True)

        # 本次运行内点过「允许」的工具：严格模式的 ASK 规则是编译期注入的，
        # 会话级白名单要等下次编译才生效 —— 续跑正好会重新编译，所以把本次运行
        # 已允许的工具并进来，第二次调用同一个工具就不会再弹确认。
        try:
            from .guard import run_allowed_tools

            _rid = str(_run_ctx.get("run_id") or "")
            if _rid:
                session_allow = list(dict.fromkeys([*session_allow, *run_allowed_tools(_rid)]))
        except Exception:  # noqa: BLE001 —— 拿不到就算了，最坏是再问一次
            logger.debug("合并本次运行的允许清单失败", exc_info=True)

        agent, model = build_agent(
            definition,
            api_key,
            specs,
            skills_dir,
            memory_text=context.memory_text if context else None,
            pinned_text=context.pinned_text if context else None,
            mcp_tools=mcp_tools,
            cwd=str(work_dir) if work_dir else None,
            session_allow=session_allow,
            run_id=str(_run_ctx.get("run_id") or "") or None,
            turn_note=context.turn_note if context else None,
            denied_actions=context.denied_actions if context else None,
        )

        # 多轮会话：把历史消息预置进 Agent。
        # 用 ``observe()`` 而不是 ``reply()`` —— 后者会触发模型回答（多花一次调用），
        # observe 只把消息写进上下文，等价于"这些是已经聊过的内容"。
        # 注意：**observe 是 async 方法**，漏 await 会静默不生效（只报 RuntimeWarning）
        if context is not None and context.history:
            await self._seed_history(agent, context)

        return AgentScopeCompiled(
            agent_id=ctx.get("agent_id", ""),
            agent=agent,
            model=model,
            work_dir=str(work_dir),
            mcp_clients=mcp_clients,
        )

    @staticmethod
    async def _seed_history(agent: Any, context: TurnContext) -> None:
        """把会话历史与压缩摘要写进 Agent 的上下文。"""
        from agentscope.message import Msg, TextBlock

        msgs: list[Any] = []
        if context.summary:
            # 注意角色必须是 user（或 assistant）：AgentScope 对输入消息有校验
            # （role=='system' 直接 ValueError: Invalid message in the input），
            # 而这份摘要会随快照（state.context）在 HITL 恢复时被回放校验 ——
            # 恢复时炸「点了允许却报 Invalid message」就是它。name 保留语义即可。
            msgs.append(
                Msg(
                    name="system",
                    role="user",
                    content=[
                        TextBlock(
                            type="text",
                            text=f"以下是本次会话较早内容的摘要（供参考）：\n{context.summary}",
                        )
                    ],
                )
            )
        for m in context.history:
            msgs.append(
                Msg(
                    name=m.role,
                    role=m.role,
                    content=[TextBlock(type="text", text=m.content)],
                )
            )
        if msgs:
            await agent.observe(msgs)

    # ------------------------------------------------------------------ #
    # 执行
    # ------------------------------------------------------------------ #
    async def run(self, agent: CompiledAgent, run_input: Any) -> AsyncIterator[UnifiedEvent]:
        from agentscope.message import Msg, TextBlock

        assert isinstance(agent, AgentScopeCompiled)

        text = (
            run_input
            if isinstance(run_input, str)
            else json.dumps(run_input, ensure_ascii=False)
        )
        # 注意：AgentScope 的 Msg.content 必须是内容块**列表**，不能直接给 str
        msg = Msg(name="user", role="user", content=[TextBlock(type="text", text=text)])

        async for ev in agent.agent.reply_stream(msg, yield_final_msg=True):
            if is_final_message(ev):
                agent.last_output = self._extract_final(ev)
                continue

            unified = normalize_event(ev, run_id="", seq=0)
            if unified is not None:
                yield unified

    def snapshot_plan(self, agent: CompiledAgent) -> dict[str, Any] | None:
        """导出任务清单（state.tasks_context）—— 平台据此做跨轮 todo。"""
        assert isinstance(agent, AgentScopeCompiled)
        try:
            ctx = agent.agent.state.tasks_context
            data = ctx.model_dump(mode="json")
            return data if data.get("tasks") else None
        except Exception:  # pragma: no cover
            logger.warning("导出任务清单失败", exc_info=True)
            return None

    async def restore_plan(self, agent: CompiledAgent, plan: dict[str, Any]) -> None:
        """把上一轮的清单装回来 —— 不然新编译的 agent 每轮都是"从零开始"，
        用户上一轮看它列的五步，下一轮它自己忘了。"""
        from agentscope.state import TaskContext

        assert isinstance(agent, AgentScopeCompiled)
        try:
            agent.agent.state.tasks_context = TaskContext.model_validate(plan)
        except Exception:  # pragma: no cover
            logger.warning("装回任务清单失败（忽略，按空清单跑）", exc_info=True)

    async def steer(self, agent: CompiledAgent, text: str) -> None:
        """插话：把用户的话 observe 进 agent 的上下文。

        AgentScope 每次推理都从 memory 重新拼 prompt，所以 observe 之后
        **下一步**就看得见；正在跑的那次工具调用/模型请求不受影响。
        前缀必须写清楚这是运行中的补充，否则模型会以为自己又被派了个新任务。
        """
        from agentscope.message import Msg, TextBlock

        assert isinstance(agent, AgentScopeCompiled)
        msg = Msg(
            name="user",
            role="user",
            content=[
                TextBlock(
                    type="text",
                    text=(
                        "【运行中插话】用户在你执行的过程中补充了这句话，"
                        "请据此调整接下来的做法（已经开始的这一步不用重来）：\n"
                        f"{text.strip()}"
                    ),
                )
            ],
        )
        await agent.agent.observe(msg)

    async def resume(self, agent: CompiledAgent, hitl: HitlResponse) -> AsyncIterator[UnifiedEvent]:
        """HITL 恢复：把确认结果回灌给 Agent 继续跑。"""
        from agentscope.event import ConfirmResult, UserConfirmResultEvent

        assert isinstance(agent, AgentScopeCompiled)

        payload = dict(hitl.payload or {})
        reply_id = payload.get("reply_id", "")
        # AgentScope 的字段是 ``confirmed``（不是 confirm），且按 tool_call 逐条确认
        results = [
            ConfirmResult(
                confirmed=hitl.confirm,
                tool_call=tc,
                rules=payload.get("rules") or [],
            )
            for tc in (payload.get("tool_calls") or [])
        ]
        if not results:
            raise ValueError(
                "HITL 恢复需要 payload.tool_calls（取自 hitl_request 事件）"
            )

        event = UserConfirmResultEvent(reply_id=reply_id, confirm_results=results)

        async for ev in agent.agent.reply_stream(event, yield_final_msg=True):
            if is_final_message(ev):
                agent.last_output = self._extract_final(ev)
                continue
            unified = normalize_event(ev, run_id="", seq=0)
            if unified is not None:
                yield unified

    # ------------------------------------------------------------------ #
    # 中途暂停的状态快照
    # ------------------------------------------------------------------ #
    def snapshot_state(self, agent: CompiledAgent) -> dict[str, Any] | None:
        """导出 AgentState（含 context 与待确认的工具调用）。

        AgentScope 判断"我在不在等确认"看的是 ``state.context`` 最后一条消息里
        工具调用的状态（``ASKING``）。所以**上下文本身就是状态**，必须整份存下来。
        """
        assert isinstance(agent, AgentScopeCompiled)
        try:
            return agent.agent.state.model_dump(mode="json")
        except Exception:  # pragma: no cover
            logger.warning("导出 AgentScope 状态失败", exc_info=True)
            return None

    async def restore_state(self, agent: CompiledAgent, snapshot: dict[str, Any]) -> None:
        """把快照装回一个**新编译**的 Agent。

        不装的话，恢复时会得到一个没有上下文的空 agent，喂确认结果会被拒：
        ``Agent is not waiting for user confirmation, but received UserConfirmResultEvent``
        —— 表现就是"点了允许但报错"。
        """
        from agentscope.state import AgentState

        assert isinstance(agent, AgentScopeCompiled)
        try:
            agent.agent.state = AgentState.model_validate(snapshot)
        except Exception:  # pragma: no cover
            logger.warning("恢复 AgentScope 状态失败（本次确认可能无法继续）", exc_info=True)
            raise

    # ------------------------------------------------------------------ #
    # 辅助
    # ------------------------------------------------------------------ #
    @staticmethod
    def _extract_final(msg: Any) -> dict[str, Any]:
        """从最终 Msg 里提取平台关心的字段。"""
        data: dict[str, Any] = {}
        try:
            raw = msg.model_dump(mode="json")
        except Exception:  # pragma: no cover
            return {"content": str(msg)}

        content = raw.get("content")
        if isinstance(content, list):
            texts = [
                b.get("text", "")
                for b in content
                if isinstance(b, dict) and b.get("type") == "text"
            ]
            content = "\n".join(t for t in texts if t)
        data["content"] = content
        for key in ("usage", "finished_reason", "structured_output", "error"):
            if raw.get(key) is not None:
                data[key] = raw[key]
        return data

    async def discover_tools(self) -> list[dict[str, Any]]:
        """列出 AgentScope 可用的内置工具（供 UI 勾选）。

        每项都带**平台适用性**与**安全属性**，让 UI 能：

        - 在不适用的平台上置灰并说明原因（例如 Linux 服务器上的 PowerShell）
        - 标注哪些属于"写/执行类"（服务端不试跑，只在 Agent 运行时内执行）
        """
        out: list[dict[str, Any]] = []
        for key, class_name in BUILTIN_TOOLS.items():
            applicable, note = platform_env.check_platform(BUILTIN_PLATFORMS.get(key))
            safety = BUILTIN_SAFETY.get(key, {})
            read_only = bool(safety.get("read_only", False))
            out.append(
                {
                    "kind": "builtin",
                    "name": key,
                    "class_name": class_name,
                    "display_name": class_name,
                    "applicable": applicable,
                    "platform_note": note,
                    # 参数签名（供 UI 提示试跑需要填什么）
                    "args": _probe_tool_args(key),
                    "flags": {
                        "read_only": read_only,
                        "concurrency_safe": read_only,
                        "dangerous": bool(safety.get("dangerous", False)),
                        "platform_ok": applicable,
                        "platform_note": note,
                        "platforms": BUILTIN_PLATFORMS.get(key),
                    },
                }
            )
        return out


def _probe_tool_args(name: str) -> list[dict[str, Any]]:
    """探测内置工具的调用签名，告诉 UI 试跑要填哪些参数。"""
    import inspect

    from .compile import build_builtin_tool

    try:
        tool = build_builtin_tool(name)
        call = getattr(tool, "call", None)
        if call is None:
            return []
        out: list[dict[str, Any]] = []
        for pname, param in inspect.signature(call).parameters.items():
            if pname.startswith("_"):
                continue
            ann = param.annotation
            out.append(
                {
                    "name": pname,
                    "required": param.default is inspect.Parameter.empty,
                    "type": (
                        getattr(ann, "__name__", str(ann))
                        if ann is not inspect.Parameter.empty
                        else "any"
                    ),
                }
            )
        return out
    except Exception:  # pragma: no cover
        return []
