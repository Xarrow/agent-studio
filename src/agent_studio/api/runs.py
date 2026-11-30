"""Run 资源路由：发起执行、SSE 实时流、事件回放、Trace 与耗时指标。"""

from __future__ import annotations

import asyncio
import json
import os
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from sqlalchemy import delete, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..db import SessionLocal, get_session
from ..models import Agent, Event, LlmCall, ModelTest, Run, RunEvent, Span, ToolCall, new_id, now_ms
from ..pricing import cost_of, currency_of, load_prices, price_key, tokens_of
from .. import steer as steer_registry
from ..runner import run_service
from ..runner.service import resolve_api_key
from ..schemas import (
    ActivityItem,
    ActivityList,
    AgentDefinition,
    FanoutItemRead,
    FanoutRead,
    HitlResumeRequest,
    LlmCallPayloadRead,
    LlmCallRead,
    ModelTestRead,
    RunBulkDeleteRequest,
    RunCreate,
    RunDeleteResponse,
    RunEventRead,
    RunPruneRequest,
    RunRead,
    RunTrace,
    SpanRead,
    ToolCallRead,
)

from ..runtimes.base import HitlResponse

router = APIRouter(prefix="/api/runs", tags=["runs"])


@router.get("/{run_id}/delegations")
async def run_delegations(run_id: str, session: AsyncSession = Depends(get_session)) -> dict[str, Any]:
    """这次执行**派出去**的活（Router → Worker）。

    为什么要单独一个端点：worker 跑在**自己的会话**里，不在 Router 的 run 上，
    前端只看 Router 的事件流永远看不到"派给谁了、做完没有、做成什么样"。
    """
    rows = (
        await session.execute(select(Run).where(Run.parent_run_id == run_id).order_by(Run.started_at.asc()))
    ).scalars().all()
    agents = {a.id: a for a in (await session.execute(select(Agent))).scalars().all()}
    # worker 的 run 不直接记票；票的 assignment.run_id 记着"这一票是哪次跑出来的"。
    # 前端要把同票的几件归到一棵树里，所以这里反查一次（票不多，一次扫完）。
    from agent_studio.models import Ticket

    ticket_of: dict[str, tuple[str, str]] = {}
    for tk in (await session.execute(select(Ticket))).scalars().all():
        facts = tk.facts or {}
        ids = list(facts.get("run_ids") or [])
        rid = (facts.get("assignment") or {}).get("run_id")
        if rid and rid not in ids:
            ids.append(rid)
        for x in ids:
            ticket_of[str(x)] = (tk.id, tk.title or "")
    items: list[dict[str, Any]] = []
    for r in rows:
        out = r.output or {}
        text = (out.get("content") if isinstance(out, dict) else "") or ""
        inp = r.input or {}
        tid, ttitle = ticket_of.get(r.id, (None, ""))
        items.append(
            {
                "run_id": r.id,
                "agent_id": r.agent_id,
                "agent_name": (agents[r.agent_id].name if r.agent_id in agents else "（助手已删）"),
                # 业务域：Router 是按域派活的，界面上要能一眼看出"这条是谁那个域的"
                "agent_domain": ((agents[r.agent_id].description or "").strip()[:40] if r.agent_id in agents else ""),
                # 同一张票的几件，在界面上归成一个树节点
                "ticket_id": tid,
                "ticket_title": ttitle,
                "task": (inp.get("text") if isinstance(inp, dict) else "") or "",
                "status": r.status,
                "started_at": r.started_at,
                "ended_at": r.ended_at,
                "output_excerpt": str(text)[:600],
                "error": r.error,
                "session_id": r.session_id,
            }
        )
    return {"items": items, "count": len(items)}



def to_read(run: Run) -> RunRead:
    return RunRead(
        id=run.id,
        agent_id=run.agent_id,
        agent_version=run.agent_version,
        runtime=run.runtime,
        status=run.status,
        origin=run.origin,
        input=run.input or {},
        output=run.output,
        usage=run.usage or {},
        error=run.error,
        started_at=run.started_at,
        ended_at=run.ended_at,
        pending_hitl=run.pending_hitl,
        session_id=run.session_id,
        turn_index=run.turn_index,
    )


#: 一次 run 的来源（决定"运行记录"里归到哪一类）
#: schedule = 定时任务替你发起的那一轮（和"你自己点的"要能分开看）
RUN_ORIGINS = ("chat", "preview", "playground", "schedule")


async def _get_or_404(session: AsyncSession, run_id: str) -> Run:
    row = await session.get(Run, run_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"Run 不存在: {run_id}")
    return row


#: 会话级模型覆盖（对话页眉换的模型）：只改 ``model.name``，
#: provider/凭据仍跟助手走 —— 对话里换模型不改助手默认，也不需要迁移数据。
def _apply_session_model(definition: AgentDefinition, session_row: Any) -> None:
    name = str(getattr(session_row, "model_override", "") or "").strip()
    if not name:
        return
    definition.model = definition.model.model_copy(update={"name": name})


# --------------------------------------------------------------------------- #
# 发起执行
# --------------------------------------------------------------------------- #
async def _start_session_turn(
    db: AsyncSession,
    *,
    agent_id: str,
    session_id: str,
    text: str,
    origin: str | None = None,
) -> str | None:
    """在会话里开一轮 run（对话页、定时任务、补跑共用这一个入口）。

    定时任务和"人点发送"走同一条路，区别只在 ``origin``：
    这样两边不会各自长出一套会话/轮次/快照逻辑（迟早对不上）。
    """
    agent = await db.get(Agent, agent_id)
    if agent is None:
        return None
    try:
        definition = AgentDefinition.model_validate(agent.definition)
    except Exception as exc:  # noqa: BLE001 —— 老数据/影子助手可能不合规
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f"这个助手的定义不完整，无法执行：{str(exc).splitlines()[-1][:200]}",
        ) from exc
    # 会话里换过模型 → 这一轮就用它（快照里跟着记，运行记录能对上真实模型）
    from ..models import Session as ChatSessionRow

    _apply_session_model(definition, await db.get(ChatSessionRow, session_id))

    from ..context import next_turn_index

    turn_index = await next_turn_index(db, session_id)
    run = Run(
        agent_id=agent.id,
        agent_version=agent.version,
        runtime=definition.runtime,
        status="pending",
        input={"text": text},
        definition_snapshot=definition.model_dump(mode="json", exclude={"model": {"api_key"}}),
        started_at=now_ms(),
        session_id=session_id,
        turn_index=turn_index,
        origin=origin if origin in RUN_ORIGINS else None,
    )
    db.add(run)
    await db.commit()
    await db.refresh(run)
    await run_service.start(run.id, definition, text)
    return run.id


@router.post("", response_model=RunRead, status_code=status.HTTP_201_CREATED)
async def create_run(payload: RunCreate, session: AsyncSession = Depends(get_session)) -> RunRead:
    agent = await session.get(Agent, payload.agent_id)
    if agent is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"Agent 不存在: {payload.agent_id}")

    definition = AgentDefinition.model_validate(agent.definition)
    if payload.timeout_s:
        definition.limits.timeout_s = payload.timeout_s

    # 多轮会话：校验会话存在且属于同一个 Agent（防止把 A 的上下文喂给 B）
    session_id: str | None = None
    turn_index: int | None = None
    if payload.session_id:
        from ..models import Session as ChatSession

        chat = await session.get(ChatSession, payload.session_id)
        if chat is None:
            raise HTTPException(
                status.HTTP_404_NOT_FOUND, f"会话不存在: {payload.session_id}"
            )
        if chat.agent_id != agent.id:
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "会话与 Agent 不匹配：会话属于另一个 Agent，请新建会话",
            )
        session_id = chat.id
        # 会话级模型覆盖（对话页眉换的模型）—— 下一条消息立即生效，不新开会话
        _apply_session_model(definition, chat)
        from ..context import next_turn_index

        turn_index = await next_turn_index(session, chat.id)

    run = Run(
        agent_id=agent.id,
        agent_version=agent.version,
        runtime=definition.runtime,
        status="pending",
        input={"text": payload.input} if isinstance(payload.input, str) else payload.input,
        # 冻结定义快照：保证这次 Run 可复现（即使 Agent 之后被改）
        definition_snapshot=definition.model_dump(mode="json", exclude={"model": {"api_key"}}),
        started_at=now_ms(),
        session_id=session_id,
        turn_index=turn_index,
        # 来源决定它在「运行记录」里归到哪一类（对话 / 试跑 / 编排）
        origin=payload.origin if payload.origin in RUN_ORIGINS else None,
    )
    session.add(run)
    await session.commit()
    await session.refresh(run)

    # 后台启动（与 HTTP 生命周期解耦）
    await run_service.start(run.id, definition, payload.input)
    return to_read(run)


class AutoStartIn(BaseModel):
    """「自动挑助手」发起一句话：由平台决定交给谁。"""

    input: str
    #: 沿用哪个会话 —— 只有它属于被选中的助手时才沿用（不能让 A 的上下文喂给 B）
    session_id: str | None = None
    origin: str | None = "chat"
    #: 用户在候选条里点了某位助手 —— 这就是他的选择，别再猜一次
    force_agent_id: str | None = None


@router.post("/auto-start", response_model=dict)
async def auto_start(
    payload: AutoStartIn, session: AsyncSession = Depends(get_session)
) -> dict[str, Any]:
    """按内容挑助手再开跑。

    为什么放在服务端而不是前端先 preview 再 createRun：一次往返里把「定助手 → 定会话
    → 起 run」做成原子操作。分两步的话，中间任何一步变了（用户同时点、规则刚改），
    就会出现"提示交给 A，实际跑给了 B"这种解释不清的状态。

    返回值两种：
      ``{"kind": "started", "run": …, "agent_id", "session_id", "route": …}``
      ``{"kind": "needs_choice", "decision": …}`` —— 认不出来就别猜，让用户挑
    """
    from .. import router as intent
    from ..models import RouteRule
    from ..models import Session as ChatSession
    from .routes import candidates_from

    agents = list((await session.execute(select(Agent))).scalars())
    cands = candidates_from(agents)
    rules = [
        intent.Rule(agent_id=r.agent_id, pattern=r.pattern, kind=r.kind, priority=r.priority)
        for r in (
            await session.execute(select(RouteRule).where(RouteRule.enabled.is_(True)))
        ).scalars()
    ]
    d = intent.route(
        payload.input,
        candidates=cands,
        rules=rules,
        explicit_agent_id=payload.force_agent_id or None,
    )
    names = {a.id: a.name for a in agents}
    decision = d.as_dict()
    decision["agent_name"] = names.get(d.agent_id or "")

    if payload.force_agent_id and payload.force_agent_id not in names:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "选中的助手不存在")

    # 只有"规则命中 / 分数够高 / 用户点了名"才派；兜底只在平台里只有一个助手时成立
    confident = d.confidence in ("rule", "high", "explicit") or (
        d.confidence == "fallback" and len(cands) == 1
    )
    # 两位以上都沾边 → 不替用户决定"合并干还是单跑"（合并要花多份钱，也可能不需要）
    if not confident or not d.agent_id or len(d.multi) >= 2:
        return {"kind": "needs_choice", "decision": decision}

    agent = next(a for a in agents if a.id == d.agent_id)

    sid: str | None = None
    if payload.session_id:
        chat = await session.get(ChatSession, payload.session_id)
        if chat is not None and chat.agent_id == agent.id:
            sid = chat.id
    if sid is None:
        fresh = ChatSession(
            id=new_id("ses_"),
            agent_id=agent.id,
            title=(payload.input.strip()[:24] or "新对话"),
            status="active",
            created_at=now_ms(),
            last_active_at=now_ms(),
        )
        session.add(fresh)
        await session.commit()
        await session.refresh(fresh)
        sid = fresh.id

    run = await create_run(
        RunCreate(
            agent_id=agent.id,
            input=payload.input,
            session_id=sid,
            origin=payload.origin or "chat",
        ),
        session,
    )
    return {
        "kind": "started",
        "agent_id": agent.id,
        "agent_name": agent.name,
        "session_id": sid,
        "run": run.model_dump(),
        "route": decision,
    }


# --------------------------------------------------------------------------- #
# 列表 / 详情 / 事件 / Trace
# --------------------------------------------------------------------------- #
@router.get("", response_model=list[RunRead])
async def list_runs(
    agent_id: str | None = None,
    session_id: str | None = None,
    in_flight: bool = False,
    limit: int = Query(default=50, le=200),
    session: AsyncSession = Depends(get_session),
) -> list[RunRead]:
    """run 列表。

    ``session_id`` + ``in_flight``：页面刷新时前端查"这个会话有没有还在跑的 run"，
    有就重新挂 SSE（stream 端点先回放已落库事件再推增量，接上即恢复现场）——
    没有这个查询，刷新后进行中的执行在页面上就"消失"了。
    """
    stmt = select(Run).order_by(Run.started_at.desc()).limit(limit)
    if agent_id:
        stmt = stmt.where(Run.agent_id == agent_id)
    if session_id:
        stmt = stmt.where(Run.session_id == session_id)
    if in_flight:
        stmt = stmt.where(Run.status.in_(("pending", "running", "waiting_hitl")))
    rows = (await session.execute(stmt)).scalars().all()
    return [to_read(r) for r in rows]


@router.get("/events/{run_id}", response_model=list[RunEventRead])
async def get_events(run_id: str, session: AsyncSession = Depends(get_session)) -> list[RunEventRead]:
    """事件回放（SSE 断开后也能拿全量）。"""
    await _get_or_404(session, run_id)
    rows = (
        await session.execute(
            select(RunEvent).where(RunEvent.run_id == run_id).order_by(RunEvent.seq)
        )
    ).scalars().all()
    return [
        RunEventRead(seq=r.seq, type=r.type, ts=r.ts, payload=r.payload or {}) for r in rows
    ]


@router.get("/trace/{run_id}", response_model=RunTrace)
async def get_trace(run_id: str, session: AsyncSession = Depends(get_session)) -> RunTrace:
    """瀑布图数据源：Run + 事件 + LLM 调用明细 + 工具调用明细 + 聚合指标。"""
    run = await _get_or_404(session, run_id)

    events = (
        await session.execute(
            select(RunEvent).where(RunEvent.run_id == run_id).order_by(RunEvent.seq)
        )
    ).scalars().all()

    llm_rows = (
        await session.execute(
            select(LlmCall).where(LlmCall.run_id == run_id).order_by(LlmCall.id)
        )
    ).scalars().all()

    tool_rows = (
        await session.execute(
            select(ToolCall).where(ToolCall.run_id == run_id).order_by(ToolCall.id)
        )
    ).scalars().all()

    # 耗时瀑布：按开始时间排（父一般早于子，缩进才好算）
    span_rows = (
        await session.execute(
            select(Span).where(Span.run_id == run_id).order_by(Span.started_at.asc())
        )
    ).scalars().all()

    agent = await session.get(Agent, run.agent_id)

    return RunTrace(
        run=to_read(run),
        agent_name=agent.name if agent else None,
        events=[
            RunEventRead(seq=e.seq, type=e.type, ts=e.ts, payload=e.payload or {}) for e in events
        ],
        llm_calls=[
            LlmCallRead(
                id=c.id, iteration=c.iteration, provider=c.provider, model=c.model,
                base_url=getattr(c, "base_url", None) or None,
                started_at=c.started_at, ended_at=c.ended_at, duration_ms=c.duration_ms,
                ttft_ms=c.ttft_ms, tokens_in=c.tokens_in, tokens_out=c.tokens_out,
                tokens_cache_read=c.tokens_cache_read, cost_usd=c.cost_usd or 0.0,
                status=c.status, error=c.error,
                has_payload=bool(c.request_blob or c.response_blob),
            )
            for c in llm_rows
        ],
        tool_calls=[
            ToolCallRead(
                id=t.id, iteration=t.iteration, tool_name=t.tool_name, args=t.args or {},
                call_id=t.call_id, started_at=t.started_at, ended_at=t.ended_at,
                duration_ms=t.duration_ms, status=t.status, result_size=t.result_size,
                result_preview=t.result_preview, error=t.error,
            )
            for t in tool_rows
        ],
        spans=[
            SpanRead(
                id=s.id,
                parent_id=s.parent_id,
                kind=s.kind,
                name=s.name or "",
                started_at=s.started_at,
                ended_at=s.ended_at,
                duration_ms=s.duration_ms,
                attributes=s.attributes or {},
            )
            for s in span_rows
        ],
        metrics=run.usage or {},
    )


# --------------------------------------------------------------------------- #
# 一次模型调用的**完整请求与响应**（按需取，界面展开时才拉）
# --------------------------------------------------------------------------- #
@router.get("/model-tests/{test_id}/payload", response_model=LlmCallPayloadRead)
async def get_model_test_payload(
    test_id: str, session: AsyncSession = Depends(get_session)
) -> LlmCallPayloadRead:
    """「LLM 配置」里那次对话测试的**完整请求与原始响应**（裸模型调用也留原文）。

    为什么要有：助手执行的原文在 ``llm_call`` 里，而对话测试是另一条路
    （不经助手、不经模型调用中间件）—— 以前只留了对话文本，排障时看不到
    "究竟把什么参数发给了对方、对方原样回了什么"。
    """
    from ..runner.recorder import decode_payload

    row = (
        await session.execute(select(ModelTest).where(ModelTest.id == test_id))
    ).scalars().first()
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"记录不存在: {test_id}")
    return LlmCallPayloadRead(
        id=0,
        run_id=row.id,
        iteration=1,
        model=row.model,
        provider=row.provider,
        status=row.status,
        duration_ms=row.duration_ms,
        ttft_ms=None,
        tokens_in=row.tokens_in,
        tokens_out=row.tokens_out,
        tokens_cache_read=0,
        error=row.error,
        request=decode_payload(row.request_blob) if row.request_blob else None,
        response=decode_payload(row.response_blob) if row.response_blob else None,
        truncated=bool(row.payload_truncated),
    )


@router.get("/{run_id}/llm-calls/{call_id}/payload", response_model=LlmCallPayloadRead)
async def get_llm_call_payload(
    run_id: str, call_id: int, session: AsyncSession = Depends(get_session)
) -> LlmCallPayloadRead:
    """把某次模型调用的请求/响应原文解出来（zlib 解压）。

    为什么单独一个端点、不并进 trace：一次 ReAct 循环的请求动辄几十 KB，
    列表里带上它会让"看执行记录"变慢；而且多数时候人并不需要看原文。
    """
    from ..runner.recorder import decode_payload

    row = (
        await session.execute(
            select(LlmCall).where(LlmCall.id == call_id, LlmCall.run_id == run_id)
        )
    ).scalars().first()
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "没有这次模型调用记录")

    return LlmCallPayloadRead(
        id=row.id,
        iteration=row.iteration,
        provider=row.provider,
        model=row.model,
        duration_ms=row.duration_ms,
        ttft_ms=row.ttft_ms,
        tokens_in=row.tokens_in,
        tokens_out=row.tokens_out,
        tokens_cache_read=row.tokens_cache_read,
        status=row.status,
        error=row.error,
        request=decode_payload(row.request_blob),
        response=decode_payload(row.response_blob),
        truncated=bool(row.payload_truncated),
    )


# --------------------------------------------------------------------------- #
# SSE 实时流（先回放已有事件，再推增量 —— 支持断线重连）
# --------------------------------------------------------------------------- #
@router.get("/stream/{run_id}")
async def stream_run(run_id: str) -> StreamingResponse:
    async def gen():
        queue = run_service.bus.subscribe(run_id)
        last_seq = -1
        try:
            # 1) 回放已落库的事件（含刷新页面/断线重连场景）
            async with SessionLocal() as session:
                rows = (
                    await session.execute(
                        select(RunEvent)
                        .where(RunEvent.run_id == run_id)
                        .order_by(RunEvent.seq)
                    )
                ).scalars().all()
                for row in rows:
                    last_seq = row.seq
                    payload = {
                        "seq": row.seq,
                        "type": row.type,
                        "ts": row.ts,
                        "payload": row.payload or {},
                    }
                    yield f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"

            # 2) 推增量
            while True:
                try:
                    item = await asyncio.wait_for(queue.get(), timeout=30)
                except TimeoutError:
                    yield ": keep-alive\n\n"      # 心跳，防代理断连
                    continue
                if item is None:                   # Run 结束哨兵
                    break
                # browser_frame / browser_action 是纯实时直播（不落库、seq<0 占位）——
                # 不能走 seq 去重（回放段 last_seq>=0 会把它全丢掉）。
                if item.get("type") in ("browser_frame", "browser_action") or int(item.get("seq", 0)) < 0:
                    yield f"data: {json.dumps(item, ensure_ascii=False)}\n\n"
                    continue
                if item.get("seq", 0) <= last_seq:  # 去重
                    continue
                last_seq = item["seq"]
                yield f"data: {json.dumps(item, ensure_ascii=False)}\n\n"

            yield "event: done\ndata: {}\n\n"
        finally:
            run_service.bus.unsubscribe(run_id, queue)

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# --------------------------------------------------------------------------- #
# 控制
# --------------------------------------------------------------------------- #
@router.post("/abort/{run_id}")
async def abort_run(run_id: str, session: AsyncSession = Depends(get_session)) -> dict:
    await _get_or_404(session, run_id)
    ok = await run_service.abort(run_id)
    return {"aborted": ok}


class SteerRequest(BaseModel):
    """运行中插话的入参（一句话，不给就拒）。"""

    text: str = ""


@router.post("/{run_id}/steer")
async def steer_run(
    run_id: str, payload: SteerRequest, session: AsyncSession = Depends(get_session)
) -> dict:
    """往**正在跑**的这一轮里插一句话（不重跑、不打断当前这一步）。

    和"再发一条消息"的区别：那条会排在这一轮之后，等它看到时想拦的事已经发生了。
    做不到的情况要**明说**（HTTP 409 + 人话），不能回个 200 让用户以为说上了。
    """
    run = await _get_or_404(session, run_id)
    if run.status == "waiting_hitl":
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "这一轮正卡在等你授权 —— 先点「允许」或「拒绝」，再插话",
        )
    if run.status not in ("running", "pending"):
        raise HTTPException(status.HTTP_409_CONFLICT, "这一轮已经结束了，插不进去")
    if not (payload.text or "").strip():
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "插话内容不能为空")

    result = await steer_registry.deliver(run_id, payload.text)
    if result not in (
        steer_registry.SteerResult.DELIVERED,
        steer_registry.SteerResult.DEFERRED,
    ):
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            steer_registry.SteerResult.MESSAGES.get(result, "插话没送出去"),
        )
    return {
        "delivered": True,
        # 「已经进上下文」和「收下了，这一步做完就进」对用户是两件事，别糊成一句
        "deferred": result == steer_registry.SteerResult.DEFERRED,
        "message": steer_registry.SteerResult.MESSAGES[result],
    }


@router.post("/{run_id}/refill")
async def refill_fanout_run(run_id: str) -> dict[str, Any]:
    """**补齐失败的那几路**（分派这一步重跑：已成功的复用，只补非 ok 的项）。

    与 ``/{run_id}/rerun`` 的分工：那个是"把这条执行重跑一遍"（分派出去的**某一路**失败时用它）；
    这个是"这一步的清单再派一次"（多路失败时一次补齐，不重复扣费）。
    """
    from ..orchestrator.service import Orchestrator

    try:
        return await Orchestrator().refill_fanout(run_id)
    except LookupError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc


@router.get("/{run_id}/remote-task")
async def remote_task_state(
    run_id: str, session: AsyncSession = Depends(get_session)
) -> dict[str, Any]:
    """查一条 a2a 执行**远端任务**的实时状态（只读，不动本地记录）。

    为什么要有：断流/超时之后，本地只剩一个远端任务号，没有任何口子能看到
    "对面到底跑完了没"。这里直接问一次远端，把它此刻的状态与文本拿回来 ——
    顺便，如果远端已经出终态而本地还停在 waiting_hitl，就地把本地补齐。
    """
    from .. import a2a_client

    run = await _get_or_404(session, run_id)
    usage = run.usage or {}
    base = str(usage.get("remote_base") or "")
    task_id = str(usage.get("remote_task_id") or "")
    if not base or not task_id:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND, "这条执行没有远端任务号（不是 A2A 执行，或当时没拿到 task id）"
        )

    try:
        task = await a2a_client.get_task(base, task_id, timeout=15.0)
    except a2a_client.A2AError as exc:
        return {"state": "unreachable", "error": str(exc)[:300], "remote_task_id": task_id}

    state = a2a_client.state_of(task)
    text = a2a_client.task_text(task)
    backfilled = False
    if state in ("completed", "canceled", "failed", "rejected") and run.status == "waiting_hitl":
        # 注意别用 status 当局部变量名：这个模块里的 status 是 fastapi 的常量集合
        new_status = a2a_client.status_of(task)
        run.status = new_status
        run.output = {"content": text} if (text and new_status == "ok") else None
        run.error = None if new_status == "ok" else (text or "远端执行失败")
        run.ended_at = now_ms()
        run.pending_hitl = None
        await session.commit()
        backfilled = True
    return {
        "state": state,
        "remote_task_id": task_id,
        "text": text[:2000],
        "backfilled": backfilled,
        "status": run.status,
    }


@router.post("/{run_id}/rerun", response_model=RunRead)
async def rerun_run(run_id: str, session: AsyncSession = Depends(get_session)) -> RunRead:
    """**重跑这一条执行**（就地重来一次，不新建记录）。

    为什么需要它
    ------------
    · 分派出去的一路失败了 → 只想重跑**那一路**。重跑整批既重复扣费，又要把已经
      做好的项再做一遍（用户要的是"只重跑第 2 项"）。
    · 分派容器自己也能重跑：内核按 ``(父执行, 第几路)`` **幂等** —— 已成功的项直接复用，
      只补跑失败或没跑的（见 fanout.dispatch）。

    与「只跑这一步」的分工：那个是"按图的节点"重跑（会新建一条编排）；
    这个是"按已有的这条记录"重跑（记录原地更新，归属不变：还在同一个节点、同一路）。
    """
    run = await _get_or_404(session, run_id)
    if run.status in ("pending", "running", "waiting_hitl"):
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            f"这条执行还没结束（{run.status}），先等它跑完或先中止再重跑",
        )
    definition = AgentDefinition.model_validate(run.definition_snapshot or {})
    inp = run.input or {}
    text = inp.get("text") if isinstance(inp, dict) else None
    if not str(text or "").strip():
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY, "这条记录没有留下输入文本，没法重跑"
        )

    # 就地重来：清掉上一次的结果；**归属不动**（node_id / item_index / parent_run_id 保持），
    # 所以重跑完它还贴在原来那一格上，画布与记录里不会多出孤儿记录。
    run.status = "pending"
    run.output = None
    run.error = None
    run.ended_at = None
    run.started_at = now_ms()
    usage = dict(run.usage or {})
    usage["reruns"] = int(usage.get("reruns") or 0) + 1
    run.usage = usage
    await session.commit()
    await session.refresh(run)

    from ..runner import run_service

    await run_service.start(run.id, definition, str(text))
    return to_read(run)


def _card_actions_of(file_acts: dict[str, dict]) -> list[dict]:
    """这张确认卡一共覆盖哪些文件动作（一张卡可能对应好几个目标）。

    新卡在 ``file_actions[call_id]["actions"]`` 里带全量目标（复合命令
    ``mkdir -p X && printf > X/a`` 就两条）；老记录没有这个字段，退回卡上那一条。
    去重按（操作, 路径）—— 同一条命令里重复写同一个文件不该记两遍。
    """
    out: list[dict] = []
    seen: set[tuple[str, str]] = set()
    for data in file_acts.values():
        items = data.get("actions") if isinstance(data.get("actions"), list) else None
        for item in items or [data]:
            if not isinstance(item, dict):
                continue
            path = str(item.get("path") or "")
            op = str(item.get("op") or "")
            if not path:
                continue
            key = (op, path)
            if key in seen:
                continue
            seen.add(key)
            out.append(item)
    return out


@router.post("/resume/{run_id}")
async def resume_run(
    run_id: str, payload: HitlResumeRequest, session: AsyncSession = Depends(get_session)
) -> dict:
    run = await _get_or_404(session, run_id)
    if run.status != "waiting_hitl":
        raise HTTPException(
            status.HTTP_409_CONFLICT, f"该 Run 不在等待确认状态（当前: {run.status}）"
        )
    # 状态在等确认、待确认内容却是空的 —— 这是"修复前留下的记录"的特征：
    # 那时续跑后再暂停没有落库。这种记录无法恢复（连状态快照都没有），
    # 与其回一句含糊的错误，不如直接说清楚并给出路。
    if not run.pending_hitl:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "这条运行的待确认内容已经丢失（旧的记录格式），没法继续；请重新发起一次。",
        )
    # HITL 的 payload 形状：{"reply_id", "tool_calls": [{name, input, ...}], "guard_reasons"}
    # 工具名在 tool_calls[0].name 里（早先这里读 tool_call_name，永远是空 → 「不再问」点了没反应）
    _hitl = run.pending_hitl or {}
    _calls = _hitl.get("tool_calls") or []
    _tool_name = str(
        (_calls[0].get("name") if _calls and isinstance(_calls[0], dict) else "")
        or _hitl.get("tool_call_name")
        or ""
    ).strip()

    # 这次问的是不是一次「写文件」—— 文件类动作的允许/拒绝要按次算、按次记
    # （用户第 5 条：按钮叫「允许一次」；第 6 条：被确认/被拒绝都要留一条审计）。
    _file_acts = {
        str(k): v
        for k, v in ((_hitl.get("file_actions") or {}) if isinstance(_hitl.get("file_actions"), dict) else {}).items()
        if isinstance(v, dict)
    }
    _file_act = next(iter(_file_acts.values()), None)

    # 点「允许」= 这次运行里别再问同一个工具：会话级白名单只在编译期读一次，
    # 中途写库救不了正在跑的这轮，模型循环调同一个工具就会一直弹（实测踩到）。
    # **越界写除外**：它是一次一议（要整目录放行走「本会话内允许该目录」）。
    if payload.confirm and _tool_name and _file_act is None:
        from ..runtimes.agentscope_rt.guard import allow_for_run

        _rule = str(_hitl.get("rule") or _hitl.get("guard_rule") or "")
        allow_for_run(run_id, _tool_name, rule=_rule)

    if _file_act is not None:
        # 「本会话内允许该目录」：目录由**服务端**从待确认内容里取（客户端传的
        # 目录不认，免得被改成一个更宽的路径）。存成 dir:<realpath>，编译期读进
        # session_allow，守卫按「目标是否在这个目录下」判。
        #
        # 勾了「本会话内不再问这类操作」也算：文件动作本来就是按目录判范围的，
        # 用户勾了以后还按次问，就等于那个勾选框失效（他反馈的就是这个）。
        if payload.confirm and (payload.allow_dir or payload.remember) and run.session_id:
            _dir = str(_file_act.get("dir") or os.path.dirname(str(_file_act.get("path") or "")))
            if _dir:
                from ..models import SessionAllow

                key = "dir:" + os.path.realpath(_dir)
                exists = (
                    await session.execute(
                        select(SessionAllow).where(
                            SessionAllow.session_id == run.session_id,
                            SessionAllow.tool_name == key,
                        )
                    )
                ).scalar_one_or_none()
                if exists is None:
                    session.add(SessionAllow(session_id=run.session_id, tool_name=key))
                    await session.commit()

    # 「本会话内不再问这个工具」：先把允许记下来，再续跑 ——
    # 顺序反了的话，续跑立刻又弹一次（用户会以为按钮没生效）。
    if payload.confirm and payload.remember and run.session_id:
        from ..runtimes.agentscope_rt.guard import _norm as _norm_tool

        # 归一后再落库：引擎传下来的是 bash，历史数据里出现过 Bash / functions.bash，
        # 各存各的下次匹配不上（用户勾了「不再问」还会被反复问）。
        tool_name = _norm_tool(_tool_name)
        if tool_name and tool_name != "tool_call":
            from ..models import SessionAllow

            exists = (
                await session.execute(
                    select(SessionAllow).where(
                        SessionAllow.session_id == run.session_id,
                        SessionAllow.tool_name == tool_name,
                    )
                )
            ).scalar_one_or_none()
            if exists is None:
                session.add(SessionAllow(session_id=run.session_id, tool_name=tool_name))
                await session.commit()
    ok = await run_service.resume(
        run_id,
        # payload 允许客户端不传（None）—— 服务端会用自己存的那份合并，
        # 所以这里给 {} 而不是 None（HitlResponse 要求 dict）。
        HitlResponse(
            confirm=payload.confirm, reason=payload.reason, payload=payload.payload or {}
        ),
    )
    # 续跑没接上（并发的另一次点击已经处理掉了）→ 必须回错，不能回 200 让前端
    # 以为卡片已经结清：那样界面上卡没了、后端还停在 waiting_hitl，下次刷新又冒出来。
    if not ok:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "这次的待确认已经处理过了（或运行已结束），刷新一下就能看到最新状态",
        )

    # 审计：用户点了允许还是拒绝，都要能查到（路径/操作/谁）。
    # **写在续跑确认成功之后**：续跑没接上就不算"用户拒绝"，不能留一条假记录
    # （现场：同一张卡被点三次，审计里三条同一文件的"用户拒绝"）。
    # 一张卡可能覆盖**多个**文件目标（复合命令 / 一条命令写好几个地方）——
    # 逐个记，"用户拒绝"才对得上真正被拒的那些文件（需求 1）。
    _card_actions = _card_actions_of(_file_acts)
    if _card_actions:
        from .. import file_policy

        for _act in _card_actions:
            await file_policy.audit(
                _act,
                result=file_policy.RESULT_APPROVED if payload.confirm else file_policy.RESULT_REJECTED,
                rule=str(_hitl.get("rule") or "file-write"),
                agent_id=str(run.agent_id or ""),
                run_id=str(run.id or ""),
                session_id=str(run.session_id or ""),
            )
    elif _file_act is not None:
        from .. import file_policy

        await file_policy.audit(
            _file_act,
            result=file_policy.RESULT_APPROVED if payload.confirm else file_policy.RESULT_REJECTED,
            rule=str(_hitl.get("rule") or "file-write"),
            agent_id=str(run.agent_id or ""),
            run_id=str(run.id or ""),
            session_id=str(run.session_id or ""),
        )
    # 会话级「已拒绝动作」名单：拒绝 → 记下（本会话内同一个动作不再弹卡）；
    # 允许 → 划掉（用户改主意了，同一个动作后面还写也不算"重复发起"）。
    # 按这张卡上的**每一条**文件动作记，不只第一条：用户点的是这一次确认。
    # （卡上的 ``actions`` 已经排除了"这张卡之外就被拦下"的那些 —— 点允许不该
    #  顺手把被拒动作从名单里划掉。）
    if _card_actions and run.session_id:
        from .. import file_policy

        for _act in _card_actions:
            if payload.confirm:
                await file_policy.forget_denial(_act, session_id=str(run.session_id))
            else:
                await file_policy.remember_denial(
                    _act,
                    session_id=str(run.session_id),
                    agent_id=str(run.agent_id or ""),
                    run_id=str(run.id or ""),
                )
    return {"resumed": True}


# --------------------------------------------------------------------------- #
# 对比（放在 /{run_id} 之前，避免路径冲突）
# --------------------------------------------------------------------------- #
@router.get("/compare/two")
async def compare_runs(
    a: str, b: str, session: AsyncSession = Depends(get_session)
) -> dict:
    """并排对比两次 Run（换模型/改提示词后的效果差异）。"""
    run_a = await _get_or_404(session, a)
    run_b = await _get_or_404(session, b)

    async def _side(run: Run) -> dict:
        event_count = (
            await session.execute(
                select(RunEvent.id).where(RunEvent.run_id == run.id)
            )
        ).scalars().all()
        return {
            "run": to_read(run).model_dump(),
            "event_count": len(event_count),
        }

    return {"a": await _side(run_a), "b": await _side(run_b)}


# --------------------------------------------------------------------------- #
# 统一「运行记录」时间线
# --------------------------------------------------------------------------- #
def _run_kind(run: Run) -> str:
    """这条执行记录属于哪一类。

    优先用显式的 origin；老数据没这一列（NULL）时按 session/orchestration 推断：
    带编排 → playground，带会话 → chat，都没有 → preview（助手页试跑）。
    推断只是为了让历史数据也能归类，新数据一律显式记录。
    """
    # 远端执行（A2A）优先认：它是"这一路不是在本地跑的"，比 origin 更能说明问题
    if run.runtime == "a2a":
        return "a2a"
    if run.origin in ("chat", "preview", "playground"):
        return run.origin
    if run.orchestration_id:
        return "playground"
    if run.session_id:
        return "chat"
    return "preview"


def _text_of(blob: Any) -> str:
    """从 input/output 里抠出一句话，够列表显示就行。"""
    if isinstance(blob, str):
        return blob
    if isinstance(blob, dict):
        for k in ("text", "content", "message"):
            v = blob.get(k)
            if isinstance(v, str) and v.strip():
                return v
            if isinstance(v, list) and v and isinstance(v[0], dict):
                c = v[0].get("content") or v[0].get("text")
                if isinstance(c, str) and c.strip():
                    return c
        return ""
    return ""


def _first_user_line(blob: Any) -> str:
    """摘要只取**用户自己那句话**（首行）。

    多轮会把「—— 此前的对话（共 N 轮…）」整段拼在 input 后面（PlaygroundConsole
    的上下文注入），直接 [:120] 会把列表摘要变成一坨对话记录 ✗。
    与画布 taskOnly 同语义：遇到上下文分隔线或换行即止。
    """
    text = _text_of(blob)
    for sep in ("—— 此前的对话", "\n"):
        text = text.split(sep)[0]
    return text.strip()


# ── 「运行记录」时间线（分页版）────────────────────────────────────────────
#
# 为什么要重写（原来差在哪）
# -------------------------
# 原来把一个 1000 条的窗口**全捞进内存**再在 Python 里筛/搜/截断：
#   · 前端要 limit=300 → 每次都把上千行记录（含 output/input 全文）读出来、序列化、扔掉
#   · 没有分页：超过窗口的老记录**翻不到**（不是慢，是根本看不见）
#   · 搜索只在这个窗口内匹配 → "我明明搜到过那条"变成玄学
# 现在：条件全部下推到 SQL（可移植：`cast(...).ilike` 在 SQLite/MySQL/PG 都成立），
# 游标分页（`(started_at, id)` 复合游标，避免同毫秒记录在翻页时被跳过或重复），
# 并明确返回 `total`（界面能说"还有 N 条"）与 `has_more`。
def _kind_case(model):  # noqa: ANN001
    """kind 的 SQL 表达式：老数据 origin 为空 → 按 orchestration/session 推断。

    与 Python 版 ``_run_kind`` 必须**完全一致**，否则筛选出来的条数会对不上。
    """
    from sqlalchemy import case, literal

    return case(
        (model.runtime == "a2a", literal("a2a")),
        (model.origin.in_(("chat", "preview", "playground")), model.origin),
        (model.orchestration_id.is_not(None), literal("playground")),
        (model.session_id.is_not(None), literal("chat")),
        else_=literal("preview"),
    )


def _needles(q: str) -> list[str]:
    r"""搜索词 → 若干个 LIKE 模式。

    ⚠️ 为什么要两个：JSON 列（input/output/definition_snapshot/messages）在 SQLite 里是
    ``json.dumps`` 的结果，中文默认被转义成 ``\uXXXX`` —— 拿 ``LIKE '%中文%'`` 去匹配
    **永远搜不到**（库里根本没有那几个汉字）。这是"我明明搜到过"的隐形坑，
    所以除了原样，再拿一份"转义后的形式"去比。
    """
    raw = q.strip()
    escaped = json.dumps(raw, ensure_ascii=True)[1:-1]
    return [raw] if escaped == raw else [raw, escaped]


def _like_any(col, q: str):  # noqa: ANN001, ANN201
    from sqlalchemy import or_

    return or_(*[col.ilike(f"%{n}%") for n in _needles(q)])


def _run_conds(kind, status, agent_id, q, before_at, before_id) -> list:  # noqa: ANN001
    from sqlalchemy import String, and_, cast, or_

    from ..models import Agent

    conds: list = []
    if kind and kind != "all":
        conds.append(_kind_case(Run) == kind)
    if agent_id:
        conds.append(Run.agent_id == agent_id)
    if q and q.strip():
        conds.append(
            or_(
                _like_any(cast(Run.input, String), q),
                _like_any(cast(Run.output, String), q),
                _like_any(cast(Run.definition_snapshot, String), q),
                _like_any(Run.error, q),
                Run.agent_id.in_(select(Agent.id).where(_like_any(Agent.name, q))),
            )
        )
    if before_at:
        # 复合游标：同一毫秒内的多条靠 id 决定先后，否则翻页会漏/重
        conds.append(
            or_(Run.started_at < before_at, and_(Run.started_at == before_at, Run.id < before_id))
        )
    # **分派出去的每一路不单独占一条** —— 它们是同一件事的分身，收在容器那一行下面
    # （否则记录页被同一批刷屏、翻页也翻不完；画布上是叠卡，这里就应该是"一行 + 展开"）。
    conds.append(Run.parent_run_id.is_(None))
    # **编排 worker run 不在 SQL 里按状态滤** —— 一次编排的状态记在 orchestration
    # 本体（worker 全 ok 但总结失败 → 整次失败）。SQL 先把 worker 全放进来，
    # 归组后在 Python 里按编排本体的状态过滤，否则 status=error 的筛选会把
    # "整次失败"的编排从列表里整条抹掉（各步明明都成功了，却连失败都看不到 ✗）。
    if status:
        conds.append(or_(Run.orchestration_id.is_not(None), Run.status == status))
    return conds


def _test_conds(kind, status, q, before_at, before_id) -> list:  # noqa: ANN001
    from sqlalchemy import String, and_, cast, or_

    conds: list = []
    if kind and kind not in ("all", "llm_test"):
        return [literal_false()]        # 只看助手执行时，裸模型调用不进结果
    if status:
        conds.append(ModelTest.status == status)
    if q and q.strip():
        conds.append(
            or_(
                _like_any(ModelTest.model, q),
                _like_any(ModelTest.credential_name, q),
                _like_any(ModelTest.reply, q),
                _like_any(ModelTest.error, q),
                _like_any(cast(ModelTest.messages, String), q),
            )
        )
    if before_at:
        conds.append(
            or_(
                ModelTest.started_at < before_at,
                and_(ModelTest.started_at == before_at, ModelTest.id < before_id),
            )
        )
    return conds


def literal_false():  # noqa: ANN201
    from sqlalchemy import false

    return false()


def _append_run_item(
    items: list,
    r: "Run",
    agents: dict,
    prices: dict,
    currency: str,
) -> None:
    """单条 run 平铺成一行（timeline 内复用 —— 单轮会话/无 session 的 run 走这里）。"""
    out = r.output if isinstance(r.output, dict) else {}
    dur = (r.ended_at - r.started_at) if (r.ended_at and r.started_at) else None
    usage = r.usage if isinstance(r.usage, dict) else {}
    model_name = (r.definition_snapshot or {}).get("model", {}).get("name")
    # ⚠️ 取 token 一律走 pricing.tokens_of：同时认平台 tokens_in/out 与 provider 的
    #    prompt/completion_tokens 两套键名（只认后者会导致 Tokens 整列「—」）。
    tin, tout = tokens_of(usage)
    items.append(
        ActivityItem(
            kind=_run_kind(r),  # type: ignore[arg-type]
            id=r.id,
            at=r.started_at,
            orchestration_id=r.orchestration_id,
            duration_ms=dur,
            status=r.status,
            title=agents.get(r.agent_id, r.agent_id),
            subtitle=(f"多轮第 {r.turn_index} 轮" if r.turn_index else None),
            agent_id=r.agent_id,
            model=model_name,
            tokens_in=tin,
            tokens_out=tout,
            cost=cost_of(model_name, tin, tout, prices),
            currency=currency,
            trigger=(r.origin if r.origin in ("schedule", "webhook") else None),
            summary=_first_user_line(r.input)[:120] or _text_of(out)[:120] or None,
            error=r.error,
        )
    )


@router.get("/timeline", response_model=ActivityList)
async def activity_timeline(
    kind: str | None = Query(None, description="chat / preview / playground / llm_test"),
    status: str | None = Query(None),
    agent_id: str | None = Query(None),
    q: str | None = Query(None, description="关键词：主体名 / 模型 / 摘要 / 错误"),
    limit: int = Query(50, ge=1, le=200, description="每页条数（默认 50，界面用「加载更多」翻）"),
    before: int | None = Query(None, description="游标：只取这个时间戳（毫秒）之前的记录"),
    before_id: str | None = Query(None, description="游标 tiebreak：同一毫秒内的记录靠它排序"),
    session: AsyncSession = Depends(get_session),
) -> ActivityList:
    """把**三类调用**并成一条时间线（分页 + 搜索在库里完成）。

    为什么合并（而不是分三个列表）
    ------------------------------
    用户脑子里的问题是"我发起过哪些调用、结果如何、哪次出错了"，而不是"它存在哪张表"。
    分开放，就等于逼用户在几个列表之间对照着看。存储上仍然分开（语义不同，见 models.ModelTest）。

    分页是**游标式**（`before` + `before_id`）而不是 offset：
    记录一直在新增，offset 会让"翻到第 2 页"时内容整体位移、用户看到重复或漏掉的条目。
    """
    from sqlalchemy import func

    agents = {a.id: a.name for a in (await session.execute(select(Agent))).scalars()}
    prices = await load_prices(session)
    currency = await currency_of(session)

    # 取 limit+1：多取一条用来判断"还有没有"。两个来源各取 limit+1 再合并，
    # 结果的前 limit 条必然正确（数学上：并集的前 k 条一定来自各自的前 k 条）。
    want = limit + 1
    run_stmt = (
        select(Run).where(*_run_conds(kind, status, agent_id, q, before, before_id or ""))
        .order_by(Run.started_at.desc(), Run.id.desc())
        .limit(want)
    )
    runs = list((await session.execute(run_stmt)).scalars())

    tests: list[ModelTest] = []
    if not agent_id:
        test_stmt = (
            select(ModelTest)
            .where(*_test_conds(kind, status, q, before, before_id or ""))
            .order_by(ModelTest.started_at.desc(), ModelTest.id.desc())
            .limit(want)
        )
        tests = list((await session.execute(test_stmt)).scalars())

    items: list[ActivityItem] = []
    # ── 编排执行按**整次**归组（一次编排 = 一行，不是每个步骤一行）──────────────
    # 用户口中的"一次执行"= 编排者拆解 → 各助手分步干 → 回总结，数据库里它由
    # orchestration 1 行 + N 条 worker run 组成。之前把 N 条 worker run 平铺，
    # 结果同一件事在列表里出现 N 行（编排者/通用助手/编程助手各一行）——
    # 用户要的是"我发起了哪些执行"，不是"内部拆了几步"。步骤详情在详情弹框里看，
    # 这里只给一次一行。
    orc_workers: dict[str, list[Run]] = {}
    solo_runs: list[Run] = []
    for r in runs:
        if r.orchestration_id:
            orc_workers.setdefault(r.orchestration_id, []).append(r)
        else:
            solo_runs.append(r)

    # ── 对话（chat）按**会话**归组：同一 session 的多轮 = 一行（会话树）──────────
    # 一次对话里聊了 8 轮，之前列表里就是 8 行（每行"多轮第 N 轮"）——
    # 用户要的是"我开过哪些对话"，轮次展开看（装进 fanout 结构，前端已支持就地展开）。
    # 单轮会话保持原样（一个 run 一行，不套一层空壳）。
    session_runs: dict[str, list[Run]] = {}
    plain_runs: list[Run] = []
    for r in solo_runs:
        if r.session_id:
            session_runs.setdefault(r.session_id, []).append(r)
        else:
            plain_runs.append(r)

    orc_ids = list(orc_workers)
    if orc_ids:
        from ..models import Orchestration

        orcs = {
            o.id: o
            for o in (
                await session.execute(select(Orchestration).where(Orchestration.id.in_(orc_ids)))
            ).scalars()
        }
        for oid, rows in orc_workers.items():
            orc = orcs.get(oid)
            # 按状态筛时以编排本体的状态为准（worker 状态不能代表整次）
            if status and orc and orc.status != status:
                continue
            first = min(rows, key=lambda x: (x.started_at, x.id))
            # 汇总整次的用量与金额（各步骤相加；模型名取第一条有值的，花费逐条算再求和）
            tin = tout = 0
            cost_total = 0.0
            cost_known = True
            model_name = None
            for k in rows:
                k_usage = k.usage if isinstance(k.usage, dict) else {}
                k_in, k_out = tokens_of(k_usage)
                tin += k_in
                tout += k_out
                k_model = (k.definition_snapshot or {}).get("model", {}).get("name")
                if k_model and not model_name:
                    model_name = k_model
                k_cost = cost_of(k_model, k_in, k_out, prices)
                if k_cost is None and (k_in or k_out):
                    cost_known = False
                elif k_cost is not None:
                    cost_total += k_cost
            # 状态取编排本体（worker 各步都 ok 但总结失败 → 整次是失败的）
            status = (orc.status if orc else None) or first.status
            dur = None
            if orc and orc.ended_at and orc.started_at:
                dur = orc.ended_at - orc.started_at
            elif len(rows) > 1:
                times = [x.started_at for x in rows if x.started_at] + [
                    x.ended_at for x in rows if x.ended_at
                ]
                if times:
                    dur = max(times) - min(times)
            # 摘要用编排本体记录的用户输入（orchestration.input.text），比 worker 步骤的输入更完整
            orc_in = (orc.input if orc and isinstance(orc.input, dict) else {}) or {}
            orc_summary = _first_user_line(orc_in.get("text"))[:120] if orc_in else ""
            items.append(
                ActivityItem(
                    kind="playground",
                    id=oid,
                    at=(orc.started_at if orc else first.started_at),
                    orchestration_id=oid,
                    duration_ms=dur,
                    status=status,
                    title=(orc.name if orc and orc.name else None)
                    or " · ".join(
                        dict.fromkeys(agents.get(x.agent_id, x.agent_id) for x in rows[:3])
                    )
                    + (f" 等 {len(rows)} 步" if len(rows) > 3 and orc is None else ""),
                    subtitle=(f"{len(rows)} 步" if len(rows) > 1 else None),
                    agent_id=first.agent_id,
                    model=model_name,
                    tokens_in=tin,
                    tokens_out=tout,
                    cost=round(cost_total, 6) if cost_known and (tin or tout) else None,
                    currency=currency,
                    trigger=(first.origin if first.origin in ("schedule", "webhook") else None),
                    summary=orc_summary
                    or _first_user_line(first.input)[:120]
                    or (orc and _text_of(orc.output)[:120])
                    or None,
                    error=orc.error if orc else first.error,
                )
            )

    # ── 会话归组行：一行 = 一次对话；轮次装进 fanout（前端就地展开）─────────────
    ses_ids = list(session_runs)
    ses_titles: dict[str, str] = {}
    ses_exists: set[str] = set()
    if ses_ids:
        from ..models import Session as DbSession

        for s_ in (
            await session.execute(select(DbSession).where(DbSession.id.in_(ses_ids)))
        ).scalars():
            ses_exists.add(s_.id)
            if s_.title:
                ses_titles[s_.id] = s_.title

    for sid, rows in session_runs.items():
        # 只有一轮的会话不套壳（= 原来的单行行为，不倒退）
        if len(rows) == 1:
            _append_run_item(items, rows[0], agents, prices, currency)
            continue
        rows.sort(key=lambda x: (x.turn_index or 0, x.started_at))
        first = rows[0]
        tin = tout = 0
        ok_n = err_n = 0
        kids: list[FanoutItemRead] = []
        for k in rows:
            k_usage = k.usage if isinstance(k.usage, dict) else {}
            k_in, k_out = tokens_of(k_usage)
            tin += k_in
            tout += k_out
            if k.status == "ok":
                ok_n += 1
            elif k.status in ("error", "aborted"):
                err_n += 1
            kids.append(
                FanoutItemRead(
                    run_id=k.id,
                    index=int(k.turn_index or 0),
                    # label = 每轮用户那句话（列表里认得出"这是哪一轮"）
                    label=(_first_user_line(k.input) or "")[:60],
                    status=k.status,
                    duration_ms=(k.ended_at - k.started_at) if (k.ended_at and k.started_at) else None,
                    tokens_in=k_in,
                    tokens_out=k_out,
                )
            )
        # 整次对话的状态口径：有失败≠整次"失败"。排序是 aborted（人停的）>
        # error（真砸了）> waiting_hitl（还在等）> running/pending（在跑）> ok。
        # 按「最严重的终态」说话，筛「已中断」能看到「已中断」徽标，对得上词。
        _sev = {"aborted": 5, "error": 4, "waiting_hitl": 3, "running": 2, "pending": 1}
        worst = max(rows, key=lambda k: _sev.get(k.status, 0))
        if all(k.status == "ok" for k in rows):
            whole_status = "ok"
        else:
            whole_status = worst.status
        times = [x.started_at for x in rows if x.started_at] + [x.ended_at for x in rows if x.ended_at]
        dur = (max(times) - min(times)) if times else None
        model_name = next(
            ((k.definition_snapshot or {}).get("model", {}).get("name") for k in rows
             if (k.definition_snapshot or {}).get("model", {}).get("name")),
            None,
        )
        items.append(
            ActivityItem(
                kind="chat",
                id=sid,
                at=first.started_at,
                duration_ms=dur,
                status=whole_status,
                title=ses_titles.get(sid) or agents.get(first.agent_id, first.agent_id),
                subtitle=f"{len(rows)} 轮",
                session_deleted=sid not in ses_exists,
                agent_id=first.agent_id,
                model=model_name,
                tokens_in=tin,
                tokens_out=tout,
                cost=None,
                currency=currency,
                summary=(_first_user_line(first.input) or "")[:120] or None,
                error=next((k.error for k in rows if k.error), None),
            )
        )
        # 轮次明细挂上（fanout 渲染通道前端现成）
        items[-1].fanout = FanoutRead(
            total=len(rows), ok=ok_n, failed=err_n, tokens_in=tin, tokens_out=tout, items=kids
        )

    # ── 会话已删、轮次还留着的对话：按助手并成一行 ────────────────────────
    # 老版本删会话会把 run 的 session_id 解绑，那些轮次掉进"无会话"，类型也从对话
    # 降级成"助手试跑" —— 同一场对话在列表里散成好几行、每行顶着一个助手名，
    # 用户看到的"按 agent 分开"就是这么来的。这里按助手合成一行，轮次仍可展开。
    loose: dict[str, list[Run]] = {}
    rest: list[Run] = []
    for r in plain_runs:
        if r.session_id is None and (r.origin or "") in ("chat", "router"):
            loose.setdefault(r.agent_id, []).append(r)
        else:
            rest.append(r)

    _sev_all = {"aborted": 5, "error": 4, "waiting_hitl": 3, "running": 2, "pending": 1}
    for aid, rows in loose.items():
        rows.sort(key=lambda x: (x.started_at or 0, x.id))
        first = rows[0]
        tin = tout = 0
        kids: list[FanoutItemRead] = []
        for i, k in enumerate(rows):
            k_usage = k.usage if isinstance(k.usage, dict) else {}
            k_in, k_out = tokens_of(k_usage)
            tin += k_in
            tout += k_out
            kids.append(
                FanoutItemRead(
                    run_id=k.id,
                    index=i + 1,
                    label=(_first_user_line(k.input) or "")[:60],
                    status=k.status,
                    duration_ms=(k.ended_at - k.started_at)
                    if (k.ended_at and k.started_at)
                    else None,
                    tokens_in=k_in,
                    tokens_out=k_out,
                )
            )
        times = [x.started_at for x in rows if x.started_at] + [
            x.ended_at for x in rows if x.ended_at
        ]
        whole = (
            "ok"
            if all(k.status == "ok" for k in rows)
            else max(rows, key=lambda k: _sev_all.get(k.status, 0)).status
        )
        items.append(
            ActivityItem(
                kind="chat",
                id=f"loose:{aid}",
                at=first.started_at,
                duration_ms=(max(times) - min(times)) if times else None,
                status=whole,
                title=agents.get(aid, aid),
                subtitle=f"{len(rows)} 轮",
                session_deleted=True,
                agent_id=aid,
                tokens_in=tin,
                tokens_out=tout,
                cost=None,
                currency=currency,
                summary=(_first_user_line(first.input) or "")[:120] or None,
                error=next((k.error for k in rows if k.error), None),
            )
        )
        items[-1].fanout = FanoutRead(
            total=len(rows),
            ok=sum(1 for k in rows if k.status == "ok"),
            failed=sum(1 for k in rows if k.status in ("error", "aborted")),
            tokens_in=tin,
            tokens_out=tout,
            items=kids,
        )
    plain_runs = rest

    for r in plain_runs:
        _append_run_item(items, r, agents, prices, currency)

    for t in tests:
        first_user = next(
            (m.get("content", "") for m in (t.messages or []) if m.get("role") == "user"), ""
        )
        items.append(
            ActivityItem(
                kind="llm_test",
                id=t.id,
                at=t.started_at,
                duration_ms=t.duration_ms,
                status=t.status,
                title=f"{t.credential_name or t.provider} · {t.model}",
                subtitle="裸模型调用（不带助手）",
                has_payload=bool(t.request_blob or t.response_blob),
                credential_id=t.credential_id,
                model=t.model,
                tokens_in=t.tokens_in,
                tokens_out=t.tokens_out,
                cost=cost_of(t.model, t.tokens_in, t.tokens_out, prices),
                currency=currency,
                summary=(first_user or t.reply or "")[:120] or None,
                error=t.error,
            )
        )

    items.sort(key=lambda x: (x.at, x.id), reverse=True)
    has_more = len(items) > limit
    items = items[:limit]

    # ── 分派明细：给这一页里的容器行，一次查询把它们的各路取回来 ────────────
    # （chat 会话行的 fanout 已在上面装好轮次，不在这里被覆盖 —— 只处理真分派容器）
    run_ids = [x.id for x in items if x.kind in ("playground", "preview", "chat") and not x.fanout]
    if run_ids:
        kids = list(
            (
                await session.execute(
                    select(Run)
                    .where(Run.parent_run_id.in_(run_ids))
                    .order_by(Run.item_index.asc())
                )
            ).scalars()
        )
        by_parent: dict[str, list[Run]] = {}
        for k in kids:
            by_parent.setdefault(str(k.parent_run_id), []).append(k)
        for x in items:
            rows = by_parent.get(x.id)
            if not rows:
                continue
            tin = tout = 0
            kids_out: list[FanoutItemRead] = []
            ok_n = failed_n = 0
            # 每一路是哪个助手跑的 —— 一次把名字查出来，避免逐条 get（N+1）
            kid_agent_ids = {str(k.agent_id) for k in rows if k.agent_id}
            kid_agent_names: dict[str, str] = {}
            if kid_agent_ids:
                anames = (
                    await session.execute(
                        select(Agent.id, Agent.name).where(Agent.id.in_(kid_agent_ids))
                    )
                ).all()
                kid_agent_names = {str(i): str(n) for i, n in anames}
            for k in rows:
                k_usage = k.usage if isinstance(k.usage, dict) else {}
                k_in, k_out = tokens_of(k_usage)
                tin += k_in
                tout += k_out
                if k.status == "ok":
                    ok_n += 1
                elif k.status in ("error", "aborted"):
                    failed_n += 1
                kids_out.append(
                    FanoutItemRead(
                        run_id=k.id,
                        index=int(k.item_index or 0),
                        label=k.item_label or "",
                        status=k.status,
                        duration_ms=(k.ended_at - k.started_at) if (k.ended_at and k.started_at) else None,
                        tokens_in=k_in,
                        tokens_out=k_out,
                        # 远端（A2A）那几路：agent_id 记的是**本地发起方**（远端 agent
                        # 不在本地表里），所以名字要用远端卡片名 —— 否则界面上会把
                        # "远端平台跑的"写成"编排者跑的"，血缘就假了。
                        agent_id="" if (k.runtime or "") == "a2a" else str(k.agent_id or ""),
                        agent_name=(
                            str((k.input or {}).get("remote_name") or "远端 A2A")
                            if (k.runtime or "") == "a2a"
                            else kid_agent_names.get(str(k.agent_id or ""), "")
                        ),
                        depth=1,
                    )
                )
            x.fanout = FanoutRead(
                total=len(rows),
                ok=ok_n,
                failed=failed_n,
                tokens_in=tin,
                tokens_out=tout,
                items=kids_out,
            )

    # 徽标计数：**不带类型筛选**，这样切换类型时徽标不会跳（原有语义，保持不变）
    # 编排按**整次**计（= orchestration 行数）——worker run 在 SQL 里没法只按
    # "编排本体"去重（每步都带 orchestration_id），所以 playground 计数单独查本体表，
    # 与列表"一次一行"的口径一致（否则徽标 18、列表 6 行，用户又该数不对了）。
    # ⚠️ chat 同理：多轮会话在列表里是"一行=一个会话"，徽标也要按 session 去重计。
    counts: dict[str, int] = {}
    # 计数必须和**列表的归组方式**一一对应（tab 上写 37 就得真有 37 行）：
    #   chat   = 有会话的父 run 按会话去重 + 无会话但属于对话(chat/router)的按助手去重
    #   preview= 无会话、不是对话的父 run（每次一行）
    # 之前直接用 _kind_case 分组统计，把"会话已删的轮次"按 preview 数、又在列表里
    # 合成 chat 行，两边永远差几条。
    chat_rows = int(
        (
            await session.execute(
                select(func.count(func.distinct(Run.session_id))).where(
                    Run.parent_run_id.is_(None),
                    Run.orchestration_id.is_(None),
                    Run.session_id.is_not(None),
                )
            )
        ).scalar()
        or 0
    ) + int(
        (
            await session.execute(
                select(func.count(func.distinct(Run.agent_id))).where(
                    Run.parent_run_id.is_(None),
                    Run.orchestration_id.is_(None),
                    Run.session_id.is_(None),
                    Run.origin.in_(("chat", "router")),
                )
            )
        ).scalar()
        or 0
    )
    if chat_rows:
        counts["chat"] = chat_rows
    preview_rows = int(
        (
            await session.execute(
                select(func.count()).where(
                    Run.parent_run_id.is_(None),
                    Run.orchestration_id.is_(None),
                    Run.session_id.is_(None),
                    or_(Run.origin.is_(None), Run.origin.notin_(("chat", "router"))),
                )
            )
        ).scalar()
        or 0
    )
    if preview_rows:
        counts["preview"] = preview_rows
    orc_count = int(
        (
            await session.execute(
                select(func.count(func.distinct(Run.orchestration_id))).where(
                    Run.orchestration_id.is_not(None), Run.parent_run_id.is_(None)
                )
            )
        ).scalar()
        or 0
    )
    if orc_count:
        counts["playground"] = counts.get("playground", 0) + orc_count
    test_count = int(
        (await session.execute(select(func.count()).select_from(ModelTest))).scalar() or 0
    )
    if test_count:
        counts["llm_test"] = test_count

    # 当前筛选下的总条数（界面用来说"还有 N 条"）—— 与列表同源同条件。
    # 编排 worker 不算独立条目：总数 = 非 worker 的 run 数 + **去重后**的编排次数。
    # （同一次编排的 N 条 worker 在列表里只有 1 行，total 若按 run 数会把"还有 N 条"虚报。）
    # ⚠️ 多轮会话同理：同一 session 的 N 轮在列表里只有 1 行 —— total 按 run 数
    #    会出现「全部 26」+「共 26 条，已到底」但列表只有 3 行的矛盾（对不上账）。
    #    所以 chat 部分按**去重后的 session 数**计，与归组后的行数一致。


    base_conds = _run_conds(kind, status, agent_id, q, None, None)
    # 多轮会话行数：按 session 去重（单轮会话也是 1 行，同样被去重覆盖）
    chat_session_total = int(
        (
            await session.execute(
                select(func.count(func.distinct(Run.session_id))).where(
                    *base_conds,
                    Run.orchestration_id.is_(None),
                    Run.session_id.is_not(None),
                )
            )
        ).scalar()
        or 0
    )
    # 无会话的单发 run：preview / 裸执行 一条就是一行；但**无会话的对话轮次**
    # （origin=chat/router，会话被删留下的）按助手并成一行，计数也得按助手去重。
    plain_loose = int(
        (
            await session.execute(
                select(func.count(func.distinct(Run.agent_id))).where(
                    *base_conds,
                    Run.orchestration_id.is_(None),
                    Run.session_id.is_(None),
                    Run.origin.in_(("chat", "router")),
                )
            )
        ).scalar()
        or 0
    )
    plain_total = plain_loose + int(
        (
            await session.execute(
                select(func.count())
                .select_from(Run)
                .where(
                    *base_conds,
                    Run.orchestration_id.is_(None),
                    Run.session_id.is_(None),
                    or_(Run.origin.is_(None), Run.origin.notin_(("chat", "router"))),
                )
            )
        ).scalar()
        or 0
    )
    orc_total = int(
        (
            await session.execute(
                select(func.count(func.distinct(Run.orchestration_id))).where(*base_conds)
            )
        ).scalar()
        or 0
    )
    total_runs = chat_session_total + plain_total + orc_total
    total_tests = 0
    if not agent_id:
        total_tests = int(
            (
                await session.execute(
                    select(func.count())
                    .select_from(ModelTest)
                    .where(*_test_conds(kind, status, q, None, None))
                )
            ).scalar()
            or 0
        )

    # 没有筛选时，tab 数字**直接数这一页的行**：统计口径再怎么写，都不如
    # "看到几行就是几行"可靠（前面为 chat/预览分别写 SQL，仍然在 a2a、已删会话
    # 这些分支上差几条）。带筛选时保留库里口径，那里 tab 要反映全量。
    if not (kind or status or agent_id or q or before):
        from collections import Counter as _Counter

        counts = dict(_Counter(i.kind for i in items))
        total_runs = len(items)
        total_tests = 0

    return ActivityList(
        items=items, counts=counts, has_more=has_more, total=total_runs + total_tests
    )


@router.get("/attention", response_model=dict)
async def attention(session: AsyncSession = Depends(get_session)) -> dict:
    """「待你处理」的事：停着等你点头的、判死停滞的、失败可重跑的。

    为什么单独一个端点而不是让前端自己筛：这三类混在列表里**看不出优先级**——
    一条 ``waiting_hitl``（它在等你，不动就永远不动）和一条三天前的失败长得一样。
    这里只回答一个问题："现在有什么在等我"，并且**按紧急度排**。

    范围刻意收窄（宁可少报也不要制造噪音）：
    * 只看**直接发起**的执行：分派出来的子执行（parent_run_id）和编排的 worker
      （orchestration_id）不算 —— 它们的失败已经在父执行/编排那一行里说过一次了，
      再列一遍就是同一个问题出现两次。
    * 只看最近 24 小时：翻半个月前的失败当"待办"等于逼人清理列表。
    * ``aborted`` 不算待办：那是人自己停的。
    """
    now = now_ms()
    since = now - 24 * 3600 * 1000
    rows = list(
        (
            await session.execute(
                select(Run)
                .where(
                    Run.parent_run_id.is_(None),
                    Run.orchestration_id.is_(None),
                    Run.status.in_(("waiting_hitl", "error")),
                    Run.started_at >= since,
                )
                .order_by(Run.started_at.desc())
                .limit(200)
            )
        ).scalars()
    )
    agents = {a.id: a.name for a in (await session.execute(select(Agent))).scalars()}

    _prio = {"hitl": 0, "stalled": 1, "failed": 2, "blocked": 3}
    items: list[dict[str, Any]] = []
    for r in rows:
        err = str(r.error or "")
        if r.status == "waiting_hitl":
            kind, reason = "hitl", "停在等你确认（不动它就一直等）"
        elif err.startswith("停滞："):
            kind, reason = "stalled", err
        else:
            kind, reason = "failed", err[:160] or "执行失败"
        items.append(
            {
                "run_id": r.id,
                "agent_id": r.agent_id,
                "agent_name": agents.get(r.agent_id) or r.agent_id,
                "kind": kind,
                "reason": reason,
                "at": int(r.started_at or 0),
            }
        )

    # ── 护栏拦下的派发（来自事件账本，不是 run 的状态）──────────────────
    # run 的状态只会说"这一步失败了"；被拦的原因（预算/成环/重复）在事件里。
    # 不并进来，用户就只能看到"助手又抽风了"，然后重试、再被拦、再重试。
    from ..events import store as event_store

    for ev in await event_store.recent(session, kind="fanout.blocked", limit=50):
        at = int(ev.created_at or 0)
        if at < since:
            continue
        payload = ev.payload if isinstance(ev.payload, dict) else {}
        # 事件里的 reason 自带「分派被拦：」前缀，前端徽标已经说了"被拦"——
        # 再拼一次就是「被拦 | 派发被拦：树额度用完：分派被拦：…」这种叠词。
        reason_text = str(payload.get("reason") or "")
        for prefix in ("分派被拦：", "分派被拦:"):
            if reason_text.startswith(prefix):
                reason_text = reason_text[len(prefix):]
                break
        items.append(
            {
                "run_id": str(ev.subject_id or ""),
                "agent_id": str(payload.get("agent_id") or ""),
                "agent_name": agents.get(str(payload.get("agent_id") or ""))
                or str(payload.get("agent_id") or "分派"),
                "kind": "blocked",
                "reason": str(payload.get("title") or "派发被拦")
                + "："
                + reason_text[:120],
                "hint": str(payload.get("hint") or ""),
                "at": at,
            }
        )
    items.sort(key=lambda x: (_prio.get(str(x["kind"]), 9), -int(x["at"])))

    def _n(kind: str) -> int:
        return sum(1 for i in items if i["kind"] == kind)

    return {
        "counts": {
            "hitl": _n("hitl"),
            "stalled": _n("stalled"),
            "failed": _n("failed"),
            "blocked": _n("blocked"),
            "total": len(items),
        },
        "items": items[:20],
    }


@router.get("/usage", response_model=dict)
async def usage_summary(
    days: int = Query(7, ge=1, le=90, description="统计最近多少天"),
    session: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """**用了多少、花了多少** —— 今日 / 近 N 天 / 按模型 / 按天，一次答完。

    为什么要专门一个端点（而不是让用户自己在列表里加）
    --------------------------------------------------
    用户问的是"这个月花了多少、花在哪"，而列表一次只显示几百条还是分页的 ——
    算不出合计、看不出趋势。这里把三个问题一次答完：
      · 今天用了多少、花了多少（today）
      · 近 N 天合计（period）
      · 按模型拆（by_model）· 按天拆（daily，界面画趋势）
      · 哪些模型还**没填单价**（unpriced）—— 不说这个，合计就是骗人的

    口径与 ``pricing`` 一致：没填单价的模型金额记 ``None``，合计里**不当作 0**
    （它只统计填了单价的那部分），并且单独报出 ``unpriced_count``。
    """
    import time as _time

    now = now_ms()
    day_ms = 24 * 3600 * 1000
    since = now - days * day_ms
    today_key = _time.strftime("%Y-%m-%d", _time.localtime(now / 1000))

    prices = await load_prices(session)
    currency = await currency_of(session)

    def blank() -> dict[str, Any]:
        # cost 起点是 None 而不是 0.0：**一次都没算过钱**时必须是「—」，
        # 显示成 0 就成了"这些调用免费" —— 那是在撒谎（见 pricing.py 的口径）。
        return {"calls": 0, "tokens_in": 0, "tokens_out": 0, "cost": None, "unpriced": 0}

    def add(box: dict[str, Any], model: str | None, tin: int, tout: int) -> None:
        c = cost_of(model, tin, tout, prices)
        box["calls"] += 1
        box["tokens_in"] += tin
        box["tokens_out"] += tout
        if c is None:
            box["unpriced"] += 1
        else:
            box["cost"] = round((box["cost"] or 0.0) + c, 6)

    daily: dict[str, dict[str, Any]] = {}
    per_model: dict[str, dict[str, Any]] = {}
    period = blank()
    today = blank()

    def take(model, tin, tout, at):
        day = _time.strftime("%Y-%m-%d", _time.localtime((at or now) / 1000))
        d = daily.setdefault(day, {**blank(), "day": day})
        add(d, model, tin, tout)
        key = price_key(model) or "(未知模型)"
        m = per_model.setdefault(key, {**blank(), "model": (model or "(未知模型)"), "priced": price_key(model) in prices})
        add(m, model, tin, tout)
        add(period, model, tin, tout)
        if day == today_key:
            add(today, model, tin, tout)

    for r in (
        await session.execute(select(Run).where(Run.started_at >= since))
    ).scalars():
        usage = r.usage if isinstance(r.usage, dict) else {}
        tin, tout = tokens_of(usage)
        if tin or tout:
            take((r.definition_snapshot or {}).get("model", {}).get("name"), tin, tout, r.started_at)

    for t in (
        await session.execute(select(ModelTest).where(ModelTest.started_at >= since))
    ).scalars():
        if t.tokens_in or t.tokens_out:
            take(t.model, t.tokens_in, t.tokens_out, t.started_at)

    # 按天补齐（没有调用的那天也要出现，否则趋势图画出来是"跳"的）
    series = []
    for i in range(days - 1, -1, -1):
        day = _time.strftime("%Y-%m-%d", _time.localtime((now - i * day_ms) / 1000))
        series.append(daily.get(day) or {**blank(), "day": day})

    rows = sorted(per_model.values(), key=lambda r: (-(r["cost"] or 0), -r["tokens_in"] - r["tokens_out"]))
    # 成功率：同口径按 Run 表直接数（ModelTest 也有状态，一并算 —— 统计带要"一眼读"）
    ok_n = err_n = run_n = 0
    for r in (await session.execute(select(Run).where(Run.started_at >= since))).scalars():
        run_n += 1
        if r.status == "ok":
            ok_n += 1
        elif r.status in ("error", "aborted"):
            err_n += 1
    for t in (await session.execute(select(ModelTest).where(ModelTest.started_at >= since))).scalars():
        run_n += 1
        if t.status == "ok":
            ok_n += 1
        elif t.status in ("error", "aborted"):
            err_n += 1
    rate = round(ok_n / run_n * 100) if run_n else None
    return {
        "currency": currency,
        "days": days,
        "today": today,
        "period": period,
        "daily": series,
        "by_model": rows,
        "stats": {"runs": run_n, "ok": ok_n, "failed": err_n, "success_rate": rate},
        #: 用了 token 但没填单价的模型 —— 界面据此提示"补上才算得准"
        "unpriced": [r["model"] for r in rows if not r["priced"]],
    }


@router.get("/model-tests/{test_id}", response_model=ModelTestRead)
async def get_model_test(
    test_id: str, session: AsyncSession = Depends(get_session)
) -> ModelTestRead:
    """单条 LLM 对话测试的完整记录（弹框里要看请求原文与回复）。

    时间线接口只带摘要 —— 列表不需要每条都背着完整消息体；
    要展开看细节时再取这一条。
    """
    row = await session.get(ModelTest, test_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"记录不存在: {test_id}")
    return ModelTestRead.model_validate(row, from_attributes=True)


@router.post("/model-tests/bulk-delete", response_model=RunDeleteResponse)
async def bulk_delete_model_tests(
    payload: RunBulkDeleteRequest, session: AsyncSession = Depends(get_session)
) -> RunDeleteResponse:
    """删除选中的 LLM 对话测试记录（「运行记录」页里和助手执行一起勾选的）。"""
    deleted = 0
    for _id in payload.ids:
        row = await session.get(ModelTest, _id)
        if row is not None:
            await session.delete(row)
            deleted += 1
    await session.commit()
    return RunDeleteResponse(deleted=deleted, skipped=[])


@router.get("/{run_id}", response_model=RunRead)
async def get_run(run_id: str, session: AsyncSession = Depends(get_session)) -> RunRead:
    return to_read(await _get_or_404(session, run_id))


# --------------------------------------------------------------------------- #
# 清理（危险操作，分级设计）
#
# - 单条删除   → 直接删
# - 批量删除   → 传 ids 列表
# - 按条件清理 → 时间 / 状态 / Agent（比"清空全部"实用）
# - 清空全部   → 必须显式提交确认词，防误操作
#
# 外键都是 ON DELETE CASCADE，删 Run 会自动清掉 run_event / llm_call / tool_call。
# --------------------------------------------------------------------------- #
#: 终态：只有这些状态允许删除（运行中的必须先中断）
TERMINAL_STATUSES = ("ok", "error", "aborted")

#: 清空全部时必须显式提交的确认词
CLEAR_CONFIRM_WORD = "DELETE"

IN_FLIGHT = ("pending", "running", "waiting_hitl")


async def _delete_runs(
    session: AsyncSession, run_ids: list[str]
) -> tuple[int, list[dict[str, Any]]]:
    """删除终态 Run；运行中的跳过并说明原因。

    归组后运行记录里编排行带着 ``orc_`` 前缀（= orchestration 本体）——
    用户勾的是"这一次执行"，删除要级联删掉它的全部 worker run + 编排本体，
    否则行删掉了、画布回放和用量统计里还留着整次编排 ✗。
    """
    from ..models import Orchestration

    deleted = 0
    skipped: list[dict[str, Any]] = []
    # 删除**前**记录涉及的会话 —— 删完要检查哪些会话被清空了（见函数尾）
    _touched_sessions: set[str] = set()
    for rid in run_ids:
        if not rid.startswith("orc_"):
            # 只取 session_id 这一列，**不整行水合**：JSON 列坏了的行读不出来
            # （会抛 JSONDecodeError），那会让"记下这次删除涉及的会话"这步直接崩，
            # 于是整条删除失败 —— 界面表现就是"这条记录删不掉"。
            _sid = (
                await session.execute(select(Run.session_id).where(Run.id == rid))
            ).scalar_one_or_none()
            if _sid:
                _touched_sessions.add(_sid)
        if rid.startswith("orc_"):
            orc = await session.get(Orchestration, rid)
            if orc is None:
                skipped.append({"id": rid, "reason": "记录不存在"})
                continue
            if orc.status in ("running", "pending", "waiting_hitl"):
                skipped.append(
                    {"id": rid, "reason": f"状态为 {orc.status}，请先中断再删除"}
                )
                continue
            workers = (
                await session.execute(select(Run).where(Run.orchestration_id == rid))
            ).scalars().all()
            n_ok = 0
            for w in workers:
                if w.status in IN_FLIGHT:
                    continue
                await session.delete(w)
                n_ok += 1
            await session.delete(orc)
            await session.commit()
            deleted += n_ok + 1
            continue
        # ⚠️ 坏行也要删得掉：JSON 列里有非法 JSON 时，``session.get`` 读行就抛
        # JSONDecodeError（→ 界面 500"删不掉"）。所以先试 ORM，读不出来就退到
        # **纯列查询 + core 删除**（只碰主键，级联交给数据库的外键 ON DELETE CASCADE）。
        run = None
        try:
            run = await session.get(Run, rid)
        except Exception:  # noqa: BLE001
            run = None
        if run is None:
            status = (
                await session.execute(select(Run.status).where(Run.id == rid))
            ).scalar_one_or_none()
            if status is None:
                skipped.append({"id": rid, "reason": "记录不存在"})
                continue
            if status in IN_FLIGHT:
                skipped.append(
                    {"id": rid, "reason": f"状态为 {status}，请先中断再删除"}
                )
                continue
            sid = (
                await session.execute(select(Run.session_id).where(Run.id == rid))
            ).scalar_one_or_none()
            if sid:
                _touched_sessions.add(sid)
            await session.execute(delete(Run).where(Run.id == rid))
            deleted += 1
            continue
        if run.status in IN_FLIGHT:
            skipped.append(
                {"id": rid, "reason": f"状态为 {run.status}，请先中断再删除"}
            )
            continue
        await session.delete(run)
        deleted += 1
    await session.commit()

    # ── 级联清掉「空会话壳」───────────────────────────────────────────
    # 会话与 run 是两个生命周期：删 run 时会话行还在，Agent 执行页左栏
    # 就残留一条点开啥都没有的「新对话」✗。规则：这次删除涉及的会话，
    # 如果已经**一条 run 都不剩**，会话壳连同消息一起删。
    if _touched_sessions:
        # 类名纠正：模型里是 Session / SessionMessage —— 之前写的
        # ChatMessage / ChatSession 根本不存在，走到这里直接 ImportError，
        # 空会话壳清理从未生效（「管理页删了记录、执行页左栏还在」的根因）。
        from ..models import Session as ChatSession
        from ..models import SessionMessage as ChatMessage

        for sid in _touched_sessions:
            n = (
                await session.execute(
                    select(func.count()).select_from(Run).where(Run.session_id == sid)
                )
            ).scalar()
            if n == 0:
                await session.execute(
                    delete(ChatMessage).where(ChatMessage.session_id == sid)
                )
                await session.execute(
                    delete(ChatSession).where(ChatSession.id == sid)
                )
        await session.commit()

    return deleted, skipped


@router.delete("/{run_id}", response_model=RunDeleteResponse)
async def delete_run(
    run_id: str, session: AsyncSession = Depends(get_session)
) -> RunDeleteResponse:
    """删除单条 Run（连同它的事件与调用记录）。"""
    deleted, skipped = await _delete_runs(session, [run_id])
    if deleted == 0 and skipped and skipped[0]["reason"] == "记录不存在":
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"Run 不存在: {run_id}")
    return RunDeleteResponse(deleted=deleted, skipped=skipped)


@router.post("/bulk-delete", response_model=RunDeleteResponse)
async def bulk_delete_runs(
    payload: RunBulkDeleteRequest, session: AsyncSession = Depends(get_session)
) -> RunDeleteResponse:
    """批量删除选中的记录。

    「运行记录」页把助手执行和 LLM 对话测试并成了一条时间线，用户勾选时
    不该关心哪条存在哪张表 —— 所以这里按 id 前缀分流（``mt_`` = 模型测试）。
    前端因此只需要一个「删除选中」。
    """
    run_ids = [i for i in payload.ids if not i.startswith("mt_")]
    test_ids = [i for i in payload.ids if i.startswith("mt_")]

    deleted, skipped = (0, [])
    if run_ids:
        deleted, skipped = await _delete_runs(session, run_ids)

    for _id in test_ids:
        row = await session.get(ModelTest, _id)
        if row is not None:
            await session.delete(row)
            deleted += 1
        else:
            skipped = [*skipped, {"id": _id, "reason": "不存在"}]
    if test_ids:
        await session.commit()

    return RunDeleteResponse(deleted=deleted, skipped=skipped)


@router.post("/prune", response_model=RunDeleteResponse)
async def prune_runs(
    payload: RunPruneRequest, session: AsyncSession = Depends(get_session)
) -> RunDeleteResponse:
    """按条件清理 —— 时间 / 状态 / Agent。

    ``run_event`` 是大表（一条 Run 可能上百个事件），长期会撑大 SQLite，
    所以这是常规运维动作。``dry_run=True`` 可先看会删多少。
    """
    stmt = select(Run)
    if payload.before_ts:
        stmt = stmt.where(Run.started_at < payload.before_ts)
    stmt = stmt.where(Run.status.in_(payload.status or list(TERMINAL_STATUSES)))
    if payload.agent_id:
        stmt = stmt.where(Run.agent_id == payload.agent_id)
    rows = list((await session.execute(stmt)).scalars())

    if payload.dry_run:
        return RunDeleteResponse(
            deleted=0,
            skipped=[{"id": r.id, "reason": "dry_run（未删除）"} for r in rows],
        )
    deleted, skipped = await _delete_runs(session, [r.id for r in rows])
    return RunDeleteResponse(deleted=deleted, skipped=skipped)


@router.delete("", response_model=RunDeleteResponse)
async def clear_runs(
    confirm: str = Query("", description=f'清空全部需传 confirm={CLEAR_CONFIRM_WORD}'),
    agent_id: str | None = Query(None, description="只清空某个 Agent 的记录"),
    session: AsyncSession = Depends(get_session),
) -> RunDeleteResponse:
    """清空全部 Run（**危险**，必须显式提交确认词）。"""
    if confirm != CLEAR_CONFIRM_WORD:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f'清空全部需显式确认：请在 confirm 参数传入 "{CLEAR_CONFIRM_WORD}"',
        )
    stmt = select(Run).where(Run.status.in_(TERMINAL_STATUSES))
    if agent_id:
        stmt = stmt.where(Run.agent_id == agent_id)
    rows = list((await session.execute(stmt)).scalars())
    deleted, skipped = await _delete_runs(session, [r.id for r in rows])
    return RunDeleteResponse(deleted=deleted, skipped=skipped)


# --------------------------------------------------------------------------- #
# 浏览器用户输入（用户在页面的浏览器画面里亲自操作 —— 登录/验证码等）
# --------------------------------------------------------------------------- #
@router.get("/{run_id}/worker-events")
async def worker_events_of(run_id: str, session: AsyncSession = Depends(get_session)) -> dict[str, Any]:
    """某次执行相关的 worker 事件（按派发树的根查，时间正序）。

    界面上 run 详情/会话页用它展示「worker 上报/平台转报」的过程线；
    steer 直注与唤醒轮的投递状态也在 payload.delivery 里可见。
    """
    from ..models import Event
    from ..worker_events import EV_KIND

    run = await session.get(Run, run_id)
    if run is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"没有 {run_id} 这条执行")
    root = str(run.root_run_id or run.id)
    rows = (
        await session.execute(
            select(Event)
            .where(Event.kind == EV_KIND)
            .order_by(Event.created_at.desc())
            .limit(60)
        )
    ).scalars().all()
    items = []
    for e in reversed(rows):
        pl = e.payload or {}
        if str(pl.get("root_run_id")) != root:
            continue
        items.append({
            "id": e.id,
            "kind": pl.get("event_kind"),
            "text": pl.get("text"),
            "progress": pl.get("progress"),
            "agent_name": pl.get("agent_name"),
            "source": pl.get("source"),
            "delivery": (pl.get("delivery") or {}).get("route"),
            "ts": pl.get("ts") or e.created_at,
        })
    return {"root_run_id": root, "total": len(items), "items": items}


async def _browser_ctl_for_run(run_id: str):
    """run → 这个会话的浏览器控制记录（浏览器跟会话走，不再跟 run）。"""
    from .. import browser_control as bc
    from ..db import SessionLocal
    from ..models import Run

    async with SessionLocal() as s:
        row = await s.get(Run, run_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"Run 不存在: {run_id}")
    c = bc.get_for_session(str(row.session_id or "")) or bc.get(bc.key_of("", run_id))
    return c


@router.post("/{run_id}/browser/pause")
async def browser_pause(run_id: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    """兼容端点：``paused=true`` ≡ 点「接管」，``false`` ≡ 点「交还给 Agent」。

    控制权的唯一真相在 ``browser_control``（会话级状态机）—— 这里只是把老调用
    映射过去，别再另留一份"暂停"状态（那正是"暂停了但芯片还显示运行中"的来源）。
    """
    from .. import browser_control as bc
    from ..browser_session import get_existing

    c = await _browser_ctl_for_run(run_id)
    if c is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "这个执行没有浏览器会话")

    paused = bool((payload or {}).get("paused", True))
    if paused:
        ok, why = await bc.take(c)
        if not ok:
            raise HTTPException(status.HTTP_409_CONFLICT, why)
    else:
        await bc.hand_back(c, get_existing(c.key))
    st = bc.public_state(c.session_id)
    return {"paused": st["status"] != bc.AGENT, "was_paused": False, "state": st}


@router.post("/{run_id}/browser-input")
async def browser_input(run_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    """把用户在浏览器画面上的操作打进 Chromium（**必须持有控制权**）。

    · click：{kind:"click", x, y}（画面坐标 → CDP 鼠标事件；前端按显示尺寸等比换算）
    · text：{kind:"text", text}（配合页面底部的输入条 —— 中文输入法兼容性靠它）
    · scroll：{kind:"scroll", dy}（在想看更多内容时自己滚画面）

    助手正在操作时这里会 **409 + 人话原因**（"先点「接管」"），前端必须显示出来；
    用户的动作会记进会话事件流（人话），助手交还后能看到。
    凭证安全：用户打的字只进 Chromium，不进模型上下文、不落库（只记字符数）。
    """
    from .. import browser_control as bc
    from ..browser_session import get_existing

    c = await _browser_ctl_for_run(run_id)
    if c is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "这个执行没有在跑的浏览器会话")
    sess = get_existing(c.key)
    if sess is None:
        raise HTTPException(
            status.HTTP_409_CONFLICT, "浏览器已过期（5 分钟没有操作）· 发消息让它重新打开"
        )
    try:
        detail = await bc.apply_user_input_detail(c, sess, payload)
    except bc.UserInputDenied as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from None
    except Exception as exc:  # pragma: no cover
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, str(exc)) from None
    return {
        "ok": detail.get("ok") or "",
        "note": detail.get("note") or "",
        "feedback": detail.get("feedback") or "",
        "changed": bool(detail.get("changed")),
        "state": bc.public_state(c.session_id),
    }


# --------------------------------------------------------------------------- #
# 执行时间线（一次交互 = 一条）
# --------------------------------------------------------------------------- #
#: 详情正文的硬上限：思考/工具结果偶尔几十万字符，单条接口也不该无边界
TIMELINE_TEXT_LIMIT = 200_000


async def _timeline_bundle(session: AsyncSession, run_id: str) -> dict[str, Any]:
    run = await session.get(Run, run_id)
    if run is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "执行记录不存在")
    events = (
        await session.execute(select(RunEvent).where(RunEvent.run_id == run_id).order_by(RunEvent.seq))
    ).scalars().all()
    llm_rows = (
        await session.execute(select(LlmCall).where(LlmCall.run_id == run_id).order_by(LlmCall.id))
    ).scalars().all()
    tool_rows = (
        await session.execute(select(ToolCall).where(ToolCall.run_id == run_id).order_by(ToolCall.id))
    ).scalars().all()
    # 派出去的子执行（编排者/派活）：它们才是"分派多个助手"里真正在跑的那几路
    child_rows = (
        await session.execute(
            select(Run).where(Run.parent_run_id == run_id).order_by(Run.started_at)
        )
    ).scalars().all()
    names: dict[str, str] = {}
    if child_rows:
        agent_ids = {c.agent_id for c in child_rows}
        for agent in (
            await session.execute(select(Agent).where(Agent.id.in_(agent_ids)))
        ).scalars().all():
            names[agent.id] = agent.name
    for child in child_rows:
        child.agent_name = names.get(child.agent_id)  # 供 timeline 上色/命名
    return {
        "run": run,
        "events": events,
        "llm_calls": llm_rows,
        "tool_calls": tool_rows,
        "children": child_rows,
    }


@router.get("/{run_id}/sources", response_model=dict)
async def get_sources(run_id: str, session: AsyncSession = Depends(get_session)) -> dict[str, Any]:
    """这一轮模型实际读过哪些网页（从工具调用里解析，不落库）。

    判定标准只有一条：**工具真的返回过的 URL**。模型自己写在正文里的链接不算，
    编的也不算 —— 用户要的是"这条说法基于什么"，不是"模型声称看过什么"。
    """
    from .. import sources as source_scan

    run = await session.get(Run, run_id)
    if run is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"Run 不存在: {run_id}")
    rows = (
        await session.execute(
            select(ToolCall.tool_name, ToolCall.args, ToolCall.result_preview)
            .where(ToolCall.run_id == run_id)
            .order_by(ToolCall.id)
        )
    ).all()
    data = source_scan.collect(
        [{"tool_name": r[0], "args": r[1], "result_preview": r[2]} for r in rows]
    )
    data["run_id"] = run_id
    return data


@router.get("/{run_id}/timeline", response_model=dict)
async def get_timeline(
    run_id: str, session: AsyncSession = Depends(get_session)
) -> dict[str, Any]:
    """整条执行的时间线：轮次 / 思考 / 工具 / 等待确认，各带一句预览。

    取代原来的三块（轮次与工具表、模型请求表、步骤流）—— 它们本来就是
    同一件事的三种投影，合成一条才对得上"这一步为什么慢"。
    """
    from ..timeline import build_timeline

    bundle = await _timeline_bundle(session, run_id)
    agent = await session.get(Agent, bundle["run"].agent_id)
    data = build_timeline(
        run=bundle["run"],
        events=bundle["events"],
        llm_calls=bundle["llm_calls"],
        tool_calls=bundle["tool_calls"],
        children=bundle["children"],
    )
    data["agent_name"] = agent.name if agent else None
    return data


@router.get("/{run_id}/timeline/{item_id}/text", response_model=dict)
async def get_timeline_text(
    run_id: str, item_id: str, session: AsyncSession = Depends(get_session)
) -> dict[str, Any]:
    """某一条的正文（按需拉：思考全文 / 工具完整结果）。

    预览在列表里已经够判断"是不是这条"，这里只在用户真的点「看全文」时才付出带宽。
    """
    from ..timeline import build_timeline

    bundle = await _timeline_bundle(session, run_id)
    data = build_timeline(
        run=bundle["run"],
        events=bundle["events"],
        llm_calls=bundle["llm_calls"],
        tool_calls=bundle["tool_calls"],
        children=bundle["children"],
    )
    item = next((i for i in data["items"] if i["id"] == item_id), None)
    if item is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "这条交互不存在（执行记录可能被清理了）")

    kind = item["kind"]
    lo, hi = int(item["started_at"]), int(item["ended_at"] or item["started_at"])
    chunks: list[str] = []
    if kind in ("think", "tool"):
        want = {"think": {"thinking_delta"}, "tool": {"tool_result_delta", "tool_result"}}[kind]
        call_id = (item.get("attributes") or {}).get("call_id")
        for ev in bundle["events"]:
            if ev.type not in want:
                continue
            if not (lo <= int(ev.ts) <= hi + 1000):
                continue
            payload = ev.payload or {}
            if kind == "tool" and call_id:
                ev_key = payload.get("tool_call_id") or payload.get("call_id")
                if isinstance(payload.get("tool_call"), dict):
                    ev_key = payload["tool_call"].get("id")
                if ev_key and str(ev_key) != str(call_id):
                    continue
            chunk = payload.get("delta") or payload.get("text") or payload.get("result") or payload.get("content")
            if isinstance(chunk, str):
                chunks.append(chunk)
            elif chunk is not None:
                chunks.append(str(chunk))
    text = "".join(chunks)
    return {
        "id": item_id,
        "kind": kind,
        "chars": len(text),
        "truncated": len(text) > TIMELINE_TEXT_LIMIT,
        "text": text[:TIMELINE_TEXT_LIMIT],
    }
