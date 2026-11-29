"""Skill 资源路由：导入（本地/Git/URL/内联）、列表、详情。"""

from __future__ import annotations

import logging
import os
import re
import io
import json
import shutil
import subprocess
import tarfile
import time
import tempfile
import zipfile
from pathlib import Path

import httpx
import yaml
from fastapi.responses import JSONResponse
from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, Response, UploadFile, status
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..config import settings
from ..db import SessionLocal, get_session
from ..models import Agent, AgentSkill, Skill, now_ms
from .. import skills_layout
from ..schemas import (
    CliInstallRequest,
    SkillImportRequest,
    SkillInstallRequest,
    SkillRead,
    SkillScanRequest,
    SkillUpdateRequest,
)
from ..skills_repo import (
    fetch_repo_tarball,
    parse_repo_ref,
    parse_skills_cmd,
    pick_skills,
    resolve_head,
    scan_tarball,
    tarball_sha,
)

router = APIRouter(prefix="/api/skills", tags=["skills"])

logger = logging.getLogger(__name__)

_FRONTMATTER = re.compile(r"^---\s*\n(.*?)\n---\s*\n?", re.DOTALL)


def to_read(row: Skill) -> SkillRead:
    return SkillRead(
        source_doc_ids=list(getattr(row, "source_doc_ids", None) or []),
        source_stale=bool(getattr(row, "_source_stale", False)),
        id=row.id,
        name=row.name,
        description=row.description or "",
        source=row.source or {},
        content=row.content or "",
        files=row.files or {},
        files_count=len(row.files or {}),
        created_at=row.created_at,
        updated_at=row.updated_at,
        use_count=int(row.use_count or 0),
        last_used_at=row.last_used_at,
        state=row.state or "active",
        pinned=bool(row.pinned),
        archived_at=row.archived_at,
        source_key=getattr(row, "source_key", "") or "",
        dir_name=getattr(row, "dir_name", "") or "",
        ns=getattr(row, "ns", "") or skills_layout.ns_of(getattr(row, "source", None) or {}),
        slug=getattr(row, "slug", "") or getattr(row, "dir_name", "") or row.name,
        location=str(skills_layout.path_for(row)),
    )


def to_read_lite(row: Skill) -> SkillRead:
    """列表用瘦身版：不回正文与附件全文（点开详情才要全文）。

    实测 archify 单技能 183 个附件 2.8MB，GET /api/skills 全量 3MB 明文 ——
    公网链路 5~10s，技能弹层/斜杠菜单全都卡在这。瘦身后再算上 gzip，
    列表响应从 3MB 降到 <10KB。
    """
    return SkillRead(
        source_doc_ids=list(getattr(row, "source_doc_ids", None) or []),
        source_stale=bool(getattr(row, "_source_stale", False)),
        id=row.id,
        name=row.name,
        description=row.description or "",
        source=row.source or {},  # source 是 ~100B 的小字典，瘦身只砍正文/附件；图标/「更新」按钮靠它
        content="",
        files={},
        files_count=len(row.files or {}),
        created_at=row.created_at,
        updated_at=row.updated_at,
        use_count=int(row.use_count or 0),
        last_used_at=row.last_used_at,
        state=row.state or "active",
        pinned=bool(row.pinned),
        archived_at=row.archived_at,
        source_key=getattr(row, "source_key", "") or "",
        dir_name=getattr(row, "dir_name", "") or "",
        ns=getattr(row, "ns", "") or skills_layout.ns_of(getattr(row, "source", None) or {}),
        slug=getattr(row, "slug", "") or getattr(row, "dir_name", "") or row.name,
        location=str(skills_layout.path_for(row)),
    )


def parse_skill_md(text: str, fallback_name: str) -> tuple[str, str]:
    """解析 SKILL.md 的 YAML frontmatter → (name, description)。

    与 Claude Code / Hermes / AgentScope 的 skill 格式一致。
    """
    name, description = fallback_name, ""
    m = _FRONTMATTER.match(text)
    if m:
        try:
            meta = yaml.safe_load(m.group(1)) or {}
            if isinstance(meta, dict):
                name = str(meta.get("name") or name)
                description = str(meta.get("description") or "")
        except yaml.YAMLError:
            pass
    if not description:
        # 退化：取正文第一个非空、非标题行
        body = _FRONTMATTER.sub("", text)
        for line in body.splitlines():
            s = line.strip()
            if s and not s.startswith("#"):
                description = s[:200]
                break
    return name, description


# --------------------------------------------------------------------------- #
@router.get("", response_model=list[SkillRead])
async def list_skills(session: AsyncSession = Depends(get_session)) -> list[SkillRead]:
    rows = (await session.execute(select(Skill).order_by(Skill.updated_at.desc()))).scalars().all()
    # 来源是否变过（文档出新版本、标签下加了文档）—— 一次批量算，避免 N+1
    try:
        from ..knowledge.fingerprint import stale_map

        flags = await stale_map(session, list(rows))
        for r in rows:
            setattr(r, "_source_stale", flags.get(r.id, False))
    except Exception:  # noqa: BLE001 —— 统计失败不该让技能列表打不开
        logger.warning("计算技能来源指纹失败（忽略）", exc_info=True)
    # 列表瘦身：正文/附件全文只在详情接口回（3MB → KB 级，公网不再卡 5~10 秒）
    return [to_read_lite(r) for r in rows]


# --------------------------------------------------------------------------- #
# npx 影子命令 —— 让「没有 Node 的机器」也能跑 npx skills add …
# --------------------------------------------------------------------------- #
_SHIM_CANDIDATES = (
    Path(__file__).resolve().parents[1] / "assets" / "studio-npx.sh",   # 随包走（推荐）
    Path(__file__).resolve().parents[3] / "scripts" / "studio-npx.sh",  # 源码树
)
# 这些名字都装一份：npx/pnpx/bunx 是「别人文档里写的」，skills 是 CLI 自己的名字
_SHIM_NAMES = ("npx", "pnpx", "bunx", "skills")


def _shim_text() -> str:
    for p in _SHIM_CANDIDATES:
        if p.is_file():
            return p.read_text(encoding="utf-8")
    raise HTTPException(
        status.HTTP_500_INTERNAL_SERVER_ERROR,
        "找不到影子命令脚本（studio-npx.sh），这个安装包可能不完整",
    )


def _default_shim_dir() -> Path:
    """默认装到 ~/.local/bin —— 用户级、不需要 root、多数发行版默认在 PATH 里。"""
    return Path(os.path.expanduser("~/.local/bin"))


def _zip_safe_dir(name: str, used: set[str]) -> str:
    """包内目录名：保留中文，只清掉路径分隔符与显然危险的字符；重名加序号。"""
    base = re.sub(r"[\\/:*?\"<>|\n\r\t]+", "-", (name or "skill").strip()) or "skill"
    base = base.strip(". ")[:80] or "skill"
    candidate, i = base, 2
    while candidate in used:
        candidate = f"{base}-{i}"
        i += 1
    used.add(candidate)
    return candidate


@router.get("/export")
async def export_skills(
    ids: str = "",
    include_archived: int = 0,
    session: AsyncSession = Depends(get_session),
) -> Response:
    """把技能打包成 zip 导出（导出包可以原样再导入）。

    - 不传 ``ids`` → 导出全部（默认不含已归档）
    - ``ids=a,b,c`` → 只导这几个
    包内每个技能一个目录：``<名字>/SKILL.md`` + 附件（原相对路径）+ ``skill.json``（元数据）。
    不用 tar：Windows 也能双击打开，发给别人不会被当二进制。
    """
    stmt = select(Skill)
    if not include_archived:
        stmt = stmt.where(Skill.state != "archived")
    rows = list((await session.execute(stmt.order_by(Skill.name))).scalars())

    want = [x.strip() for x in ids.split(",") if x.strip()]
    if want:
        by_id = {r.id: r for r in rows}
        missing = [w for w in want if w not in by_id]
        if missing:
            raise HTTPException(status.HTTP_404_NOT_FOUND, f"技能不存在：{', '.join(missing[:3])}")
        rows = [by_id[w] for w in want]
    if not rows:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "没有可导出的技能")

    buf = io.BytesIO()
    used: set[str] = set()
    stamp = time.strftime("%Y%m%d")
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for r in rows:
            base = _zip_safe_dir(r.name or r.slug or r.id, used)
            src = r.source if isinstance(r.source, dict) else {}
            meta = {
                "format": "agent-studio-skills/1",
                "id": r.id,
                "name": r.name,
                "slug": r.slug or "",
                "ns": r.ns or "",
                "description": r.description or "",
                "state": r.state or "active",
                "pinned": bool(r.pinned),
                "source": {k: src.get(k) for k in ("type", "url", "ref", "sha") if src.get(k)},
                "source_key": r.source_key or "",
                "exported_at": int(time.time() * 1000),
            }
            zf.writestr(f"{base}/SKILL.md", r.content or "")
            for rel, body in (r.files or {}).items():
                rel = str(rel).lstrip("/")
                if not rel or ".." in Path(rel).parts:
                    continue
                zf.writestr(f"{base}/{rel}", body if isinstance(body, str) else json.dumps(body, ensure_ascii=False))
            zf.writestr(f"{base}/skill.json", json.dumps(meta, ensure_ascii=False, indent=2))
        zf.writestr(
            "README.txt",
            "agent-studio 技能导出包\n\n"
            "每个目录是一个技能：SKILL.md（正文）+ 附件 + skill.json（元数据）。\n"
            "回到 Agent Studio「技能 → 导入」上传这个 zip 即可恢复；\n"
            "也可以直接把某个目录放到 skills 目录里用。\n",
        )

    data = buf.getvalue()
    # 扩展名用 .skill：一个技能包一个文件，导入端按内容识别（zip 结构），
    # 跟外部的 .zip 混在一起时一眼能认出来，也方便拖给别处。
    fname = f"skills-{stamp}.skill" if not want else f"{_zip_safe_dir(rows[0].name or 'skill', set())}-{stamp}.skill"
    # HTTP 头只能 latin-1：中文文件名放 filename*（RFC 5987），filename= 给 ASCII 兜底，
    # 只写中文会让 starlette 在编码响应头时抛 UnicodeEncodeError（500）。
    from urllib.parse import quote

    ascii_name = f"skills-{stamp}.skill"
    return Response(
        content=data,
        media_type="application/zip",
        headers={
            "Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(fname)}",
            "Content-Length": str(len(data)),
            "X-Skill-Count": str(len(rows)),
        },
    )


@router.get("/cli")
async def skills_cli() -> dict:
    """影子命令的脚本内容与用法（给「本机没有 Node」的部署机用）。

    部署机零 Node：技能 README 里的 ``npx skills add …`` 照抄会 not found。
    把这份脚本装成 ``npx``/``skills`` 就能直接跑 —— 它只认 skills 命令，
    其它 npm 包会转给 PATH 里真正的 npx（没有就明确报错，不假装成功）。
    """
    return {
        "dir_default": str(_default_shim_dir()),
        "names": list(_SHIM_NAMES),
        "usage": [
            "npx skills add <owner/repo[/目录]> [--skill 名] [--all] [--agent 助手名]",
            "npx skills list | remove <名> | update <引用> | find <词>",
        ],
        "env": {
            "STUDIO_URL": "平台地址（默认 http://127.0.0.1:8848）",
            "STUDIO_TOKEN": "公网访问口令（内网不用）",
            "STUDIO_PY": "自带 Python 路径（没有 curl 时用它发请求）",
        },
        "script": _shim_text(),
    }


@router.post("/cli/install")
async def install_skills_cli(payload: CliInstallRequest) -> dict:
    """把影子命令写到本机（默认 ~/.local/bin），并告诉用户怎么让 PATH 认它。

    ⚠️ **绝不覆盖已有命令**：机器上可能已经有真的 ``npx``（比如平台上自带
    Node 运行时，npx 是指向它的软链）—— 默默覆盖会把别人的工具链弄坏。
    现有同名文件一律跳过并如实报告；真想替换要显式 ``force=true``，
    替换前会先备份成 ``<名字>.studio-bak``。
    """
    target = Path(payload.dir).expanduser() if payload.dir else _default_shim_dir()
    try:
        target.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"目录不可写: {target}（{exc}）") from exc

    text = _shim_text()
    written: list[str] = []
    skipped: list[str] = []
    unchanged: list[str] = []
    backed_up: list[str] = []
    for name in _SHIM_NAMES:
        f = target / name
        if f.exists() or f.is_symlink():
            try:
                same = f.is_file() and not f.is_symlink() and f.read_text(encoding="utf-8") == text
            except OSError:
                same = False
            if same:
                unchanged.append(str(f))
                continue
            if not payload.force:
                skipped.append(str(f))
                continue
            try:
                if f.is_symlink():
                    f.unlink()
                else:
                    bak = f.with_name(f.name + ".studio-bak")
                    if not bak.exists():
                        f.rename(bak)
                        backed_up.append(str(bak))
                    else:
                        f.unlink()
            except OSError as exc:
                skipped.append(f"{f}（备份失败：{exc}）")
                continue
        f.write_text(text, encoding="utf-8")
        f.chmod(0o755)
        written.append(str(f))

    on_path = str(target) in os.environ.get("PATH", "").split(os.pathsep)
    if on_path:
        hint = f"{target} 已在 PATH 里，直接就能用。"
    else:
        hint = f'把这个加进 shell 配置：export PATH="{target}:$PATH"'

    notes: list[str] = []
    if skipped:
        notes.append(
            "这些名字已经存在，**没有覆盖**（装上会顶掉本机已有的命令）："
            + "、".join(skipped)
            + "；确实要换成影子命令就带 force"
        )
    if unchanged:
        notes.append("已经是影子命令，没动：" + "、".join(unchanged))
    return {
        "dir": str(target),
        "written": written,
        "skipped": skipped,
        "unchanged": unchanged,
        "backed_up": backed_up,
        "on_path": on_path,
        "hint": hint,
        "notes": notes,
    }


# --------------------------------------------------------------------------- #
# 技能生命周期（整理 / 固定 / 归档 / 恢复）
# --------------------------------------------------------------------------- #
@router.get("/lifecycle")
async def skill_lifecycle() -> dict:
    """技能库体检：多少在用、多少闲置、多少已归档，以及每个技能的用量。

    为什么单独一个接口而不是塞进列表：列表是"有什么"，这里是"还该不该留"，
    两件事的读法不一样（列表要快，这里要能排序看谁最久没人用）。
    """
    from .. import skills_lifecycle as lc

    async with SessionLocal() as db:
        rows = list((await db.execute(select(Skill))).scalars())
    items = [
        {
            "id": r.id,
            "name": r.name,
            "state": r.state or "active",
            "pinned": bool(r.pinned),
            "use_count": int(r.use_count or 0),
            "last_used_at": r.last_used_at,
            "last_activity_at": lc._last_seen(r),
            "source_type": str((r.source or {}).get("type", "")),
            "agent_owned": lc._is_agent_skill(r),
            "archived_at": r.archived_at,
        }
        for r in rows
    ]
    items.sort(key=lambda x: (x["state"] != "archived", -x["use_count"], x["last_activity_at"]))
    return {
        "stats": lc.stats(rows),
        "thresholds": {"stale_days": lc.STALE_AFTER_DAYS, "archive_days": lc.ARCHIVE_AFTER_DAYS},
        "last_sweep_at": int(lc.LAST_SWEEP.get("at") or 0),
        "items": items,
    }


@router.post("/curator/run")
async def run_curator(force: bool = True) -> dict:
    """现在整理一次（界面上的「整理」按钮）。默认无视 6 小时间隔。"""
    from .. import skills_lifecycle as lc

    async with SessionLocal() as db:
        done = await lc.sweep(db, force=force)
    return done


@router.post("/{skill_id}/pin")
async def pin_skill(skill_id: str, payload: dict | None = None) -> dict:
    """固定/取消固定。固定的技能任何自动整理都不碰。"""
    pinned = True if payload is None else bool(payload.get("pinned", True))
    async with SessionLocal() as db:
        row = await db.get(Skill, skill_id)
        if row is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, f"技能不存在: {skill_id}")
        row.pinned = pinned
        if pinned and row.state == "stale":
            row.state = "active"  # 钉住即"我在用"，顺手把闲置标签清掉
        await db.commit()
    return {"id": skill_id, "pinned": pinned, "state": row.state}


@router.post("/{skill_id}/archive")
async def archive_skill_api(skill_id: str) -> dict:
    """手动归档（从运行时撤下，内容留在库里可恢复）。固定的要先取消固定。"""
    from .. import skills_lifecycle as lc

    async with SessionLocal() as db:
        row = await db.get(Skill, skill_id)
        if row is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, f"技能不存在: {skill_id}")
        if row.pinned:
            raise HTTPException(status.HTTP_409_CONFLICT, "这个技能被固定了，先取消固定再归档")
        await lc.archive_skill(db, row)
        await db.commit()
        return {"id": skill_id, "state": row.state, "archive_path": row.archive_path}


@router.post("/{skill_id}/restore")
async def restore_skill_api(skill_id: str) -> dict:
    from .. import skills_lifecycle as lc

    async with SessionLocal() as db:
        row = await db.get(Skill, skill_id)
        if row is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, f"技能不存在: {skill_id}")
        await lc.restore_skill(db, row)
        await db.commit()
        return {"id": skill_id, "state": row.state}


@router.get("/{skill_id}/agents")
async def get_skill_agents(skill_id: str, session: AsyncSession = Depends(get_session)) -> list[dict[str, Any]]:
    """哪些助手挂了这个技能 —— 技能列表里"这个技能到底谁在用"。

    "挂上"和"真能用"是两件事：助手停用了、技能停用了都不算生效。
    这里一并回 state，界面自己决定怎么标（灰显/加"已停用"）。
    """
    from ..models import Agent

    rows = (
        await session.execute(
            select(Agent.id, Agent.name, Agent.definition)
            .join(AgentSkill, AgentSkill.agent_id == Agent.id)
            .where(AgentSkill.skill_id == skill_id)
            .order_by(Agent.name)
        )
    ).all()
    # 助手没有独立"启用"字段，停用标记在 definition.enabled 里
    return [
        {"id": r[0], "name": r[1], "enabled": bool((r[2] or {}).get("enabled", True))}
        for r in rows
    ]


@router.get("/{skill_id}", response_model=SkillRead)
async def get_skill(
    skill_id: str,
    with_files: bool = False,
    request: "Request" = None,          # type: ignore[assignment]
    session: AsyncSession = Depends(get_session),
) -> "Response | SkillRead":
    """技能详情。

    **默认不回附件正文**（``with_files=0``）：archify 一个技能 183 个文件、
    diagram-design 5.4MB —— 详情面板只需要"有哪些附件"，正文没人看。
    公网实测这一条 5.4MB / 17 秒，改成只回文件名后是几 KB。

    真要附件内容（导出、CLI）传 ``?with_files=1``。

    另外带 ETag 与 304：同一个技能反复点开不该重复传正文（SKILL.md 正文
    仍然回，用户是来看它的），命中就 304。
    """
    row = await session.get(Skill, skill_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"Skill 不存在: {skill_id}")

    files = row.files or {}
    data = to_read(row)
    if not with_files:
        # 只留名字：前端只用 key 列表（附件计数/文件名），正文一律按需再取
        data = data.model_copy(
            update={
                "files": {k: "" for k in files},
                # 体积单独给一份（前端要显示"12KB"这种），不影响瘦身
                "file_sizes": {k: len(v.encode("utf-8")) if isinstance(v, str) else 0 for k, v in files.items()},
            }
        )

    etag = f'W/"{skill_id}-{row.updated_at}-{int(with_files)}"'
    if request is not None and request.headers.get("if-none-match") == etag:
        return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers={"ETag": etag})
    return JSONResponse(content=data.model_dump(), headers={"ETag": etag})


@router.get("/{skill_id}/file")
async def get_skill_file(
    skill_id: str,
    path: str,
    session: AsyncSession = Depends(get_session),
) -> dict:
    """单个附件正文 —— 详情面板点了某个附件才取，不再整包背下来。"""
    row = await session.get(Skill, skill_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"Skill 不存在: {skill_id}")
    files = row.files or {}
    if path not in files:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"附件不存在: {path}")
    return {"path": path, "content": files[path]}


@router.put("/{skill_id}")
async def update_skill(
    skill_id: str, payload: SkillUpdateRequest, session: AsyncSession = Depends(get_session)
) -> SkillRead:
    """页面自定义编辑：改正文/描述，**保存即落盘**（materialize 同步）。

    语法规范与导入路径一致：SKILL.md（YAML frontmatter 的 name/description + Markdown 正文）。
    description 是唯一会**常驻**在助手提示里的部分 —— 正文懒加载，写多细都不挤上下文。
    """
    row = await session.get(Skill, skill_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"Skill 不存在: {skill_id}")

    content = row.content or ""
    if payload.content is not None:
        content = payload.content
    # 从（可能更新过的）正文重新解析 name/description —— 单一真相是 SKILL.md 本身
    name, description = parse_skill_md(content, row.name)
    if payload.name is not None:
        name = payload.name
    if payload.description is not None:
        description = payload.description

    row.name = name
    row.description = description
    row.content = content
    source = dict(row.source or {})
    source["type"] = source.get("type") or "inline"
    if source["type"] not in ("inline", "builtin", "local", "url", "git"):
        source["type"] = "inline"
    row.source = source
    row.updated_at = now_ms()
    await session.commit()
    await session.refresh(row)

    # 保存即落盘（与 materialize 端点同逻辑 —— 页面编辑不该要求用户再点一次"落盘"）
    await _materialize(row)

    return to_read(row)


@router.put("/{skill_id}/state")
async def set_skill_state(
    skill_id: str, payload: dict, session: AsyncSession = Depends(get_session)
) -> dict:
    """单个技能启用/停用（等价于归档/恢复，但不挪目录指纹）。"""
    row = await session.get(Skill, skill_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Skill 不存在")
    want = str(payload.get("state") or "active")
    if want not in ("active", "archived"):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "state 只能是 active / archived")
    row.state = want
    row.archived_at = now_ms() if want == "archived" else None
    await session.commit()
    return {"id": row.id, "state": row.state}


@router.delete("/{skill_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_skill(skill_id: str, session: AsyncSession = Depends(get_session)) -> None:
    row = await session.get(Skill, skill_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"Skill 不存在: {skill_id}")
    name = getattr(row, "dir_name", "") or row.name
    # 先算出目录（删除后再读 ORM 对象的属性会失效）
    target_dir = skills_layout.path_for(row)
    await session.execute(delete(AgentSkill).where(AgentSkill.skill_id == skill_id))
    # 助手定义里也存着 {"ref": skill_id} —— 只删关联表会留下悬空引用：
    # 界面上还能看到这一项，运行时按 id 找不到技能，报错信息还指不到原因。
    stripped = 0
    agents = (await session.execute(select(Agent))).scalars().all()
    for ag in agents:
        defn = dict(ag.definition or {})
        skills = defn.get("skills")
        if not isinstance(skills, list):
            continue
        kept = [x for x in skills if not (isinstance(x, dict) and x.get("ref") == skill_id)]
        if len(kept) != len(skills):
            defn["skills"] = kept
            ag.definition = defn
            ag.updated_at = now_ms()
            stripped += 1
    await session.delete(row)
    await session.commit()
    # DB 删了、磁盘还留着 = 工作目录里永远有这份「不存在的技能」，看着像删不掉。
    # 只动技能库里那一个目录（名字由 DB 决定，不接受外部路径）。
    try:
        target = target_dir.resolve()
        root = skills_layout.skills_root().resolve()
        # 只删技能库内的目录（防越权删到别处）
        if target.is_dir() and root in target.parents:
            shutil.rmtree(target)
    except OSError:  # 删不掉不该让接口失败（DB 已经提交）
        logger.warning("技能已从库里删除，但磁盘目录清理失败: %s", name, exc_info=True)
    if stripped:
        logger.info("删除技能 %s 时顺带清掉 %d 个助手里的引用", skill_id, stripped)


# --------------------------------------------------------------------------- #
# 共用：入库 + 落盘
# --------------------------------------------------------------------------- #
async def _materialize(row: Skill) -> Path:
    """把 Skill 落盘到工作目录（运行时 LocalSkillLoader 读的是这里）。

    **只进 DB 不落盘 = 助手看不见这个 skill** —— 所以导入/编辑/安装三处都要调。
    """
    from ..skills_lifecycle import write_skill_files

    # 不给 root：按 ns 落到 system/ vendor/ workspace/（三来源隔离）
    return write_skill_files(row)


async def _upsert_skill(
    session: AsyncSession,
    *,
    content: str,
    files: dict[str, str],
    fallback_name: str,
    source_meta: dict,
    source_key: str | None = None,
    dir_name: str | None = None,
) -> tuple[Skill, bool]:
    """幂等键 = **来源键 + 名字**（没有来源键时退回按名字，兼容手写/本地技能）。

    为什么不能只按名字：两个仓库都有 ``animate`` 时，后装的会把先装的覆盖掉 ——
    用户看到的是"我装了两个仓库，结果只剩一个"。两级归属下它们是两条记录。
    """
    name, description = parse_skill_md(content, fallback_name)
    q = select(Skill).where(Skill.name == name)
    q = q.where(Skill.source_key == (source_key or "")) if source_key else q.where(
        (Skill.source_key == "") | (Skill.source_key.is_(None))
    )
    exists = (await session.execute(q)).scalar_one_or_none()
    if exists is not None:
        exists.content = content
        exists.description = description
        exists.files = files
        exists.source = source_meta
        if dir_name:
            exists.dir_name = dir_name
        exists.updated_at = now_ms()
        return exists, True
    row = Skill(
        name=name,
        source_key=source_key or "",
        dir_name=dir_name or "",
        description=description,
        source=source_meta,
        content=content,
        files=files,
    )
    session.add(row)
    await session.flush()
    return row, False


# --------------------------------------------------------------------------- #
# 导入
# --------------------------------------------------------------------------- #
#: 上传技能包的限制 —— 松紧都是拍过的：够装下一个带素材的技能仓，又不至于被人当网盘
UPLOAD_MAX_BYTES = 50 * 1024 * 1024          # 压缩包本身 ≤50MB
UPLOAD_MAX_UNPACKED = 200 * 1024 * 1024      # 解开后 ≤200MB
UPLOAD_MAX_ENTRIES = 5000                    # 条目数上限
UPLOAD_MAX_FILE_BYTES = 5 * 1024 * 1024      # 单个附件 ≤5MB（正文以外的素材）


def _zip_bomb_guard(entries: list[tuple[str, int]]) -> None:
    """压缩炸弹/目录穿越的守门员。

    ``entries`` 是 (名字, 解压后大小)。名字里出现绝对路径或 ``..`` 一律拒绝 ——
    解压路径拼错的代价是往服务器任意位置写文件，宁可整个包退回让用户重打。
    """
    if len(entries) > UPLOAD_MAX_ENTRIES:
        raise ValueError(f"压缩包条目太多（{len(entries)} > {UPLOAD_MAX_ENTRIES}），请拆分后再传")
    total = 0
    for name, size in entries:
        pure = name.replace("\\", "/")
        if pure.startswith("/") or ".." in pure.split("/"):
            raise ValueError(f"压缩包里有非法路径：{name}")
        total += max(int(size or 0), 0)
    if total > UPLOAD_MAX_UNPACKED:
        raise ValueError(f"解压后体积过大（{total / 1048576:.0f}MB > 200MB）")


def _extract_zip(data: bytes, target: Path) -> None:
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        infos = zf.infolist()
        _zip_bomb_guard([(i.filename, i.file_size) for i in infos])
        for info in infos:
            if info.is_dir():
                continue
            # 符号链接：zip 里靠外部属性标记，遇到就跳过（技能包不需要软链）
            if (info.external_attr >> 16) & 0o170000 == 0o120000:
                continue
            out = (target / info.filename).resolve()
            if target.resolve() not in out.parents and out != target.resolve():
                raise ValueError(f"压缩包里有越界路径：{info.filename}")
            out.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info) as src, out.open("wb") as dst:
                shutil.copyfileobj(src, dst)


def _extract_tar(data: bytes, target: Path) -> None:
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:*") as tf:
        members = [m for m in tf.getmembers() if m.isfile()]
        _zip_bomb_guard([(m.name, m.size) for m in members])
        for m in members:
            out = (target / m.name).resolve()
            if target.resolve() not in out.parents and out != target.resolve():
                raise ValueError(f"压缩包里有越界路径：{m.name}")
            out.parent.mkdir(parents=True, exist_ok=True)
            fp = tf.extractfile(m)
            if fp is None:
                continue
            with fp, out.open("wb") as dst:
                shutil.copyfileobj(fp, dst)


def _dir_under_workdir(rel: str) -> Path:
    """把用户给的"指定目录"钉在工作目录里（不能指向系统任意位置）。"""
    root = settings.work_dir.resolve()
    target = (root / rel).resolve() if rel else (root / "uploads" / "skills").resolve()
    if root not in target.parents and target != root:
        raise ValueError(f"目标目录必须在工作目录内：{rel}")
    return target


async def _read_upload(file: UploadFile) -> bytes:
    chunks: list[bytes] = []
    size = 0
    while True:
        chunk = await file.read(1 << 20)
        if not chunk:
            break
        size += len(chunk)
        if size > UPLOAD_MAX_BYTES:
            raise ValueError("文件超过 50MB 上限")
        chunks.append(chunk)
    return b"".join(chunks)


def _collect_from_dir(root: Path, subpath: str | None = None) -> list[dict]:
    """扫描目录下所有含 SKILL.md 的子目录。"""
    base = root / subpath if subpath else root
    if not base.exists():
        raise ValueError(f"路径不存在: {base}")

    # 自身就是 skill
    if (base / "SKILL.md").is_file():
        candidates = [base]
    else:
        candidates = [p.parent for p in base.rglob("SKILL.md") if ".git" not in p.parts]

    if not candidates:
        raise ValueError(f"未找到 SKILL.md（目录: {base}）")

    found: list[dict] = []
    for folder in candidates[:100]:
        text = (folder / "SKILL.md").read_text(encoding="utf-8", errors="ignore")
        extras: dict[str, str] = {}
        for f in folder.rglob("*"):
            if f.is_file() and f.name != "SKILL.md" and ".git" not in f.parts:
                rel = str(f.relative_to(folder))
                try:
                    extras[rel] = f.read_text(encoding="utf-8", errors="ignore")[:200_000]
                except Exception:
                    pass
        found.append({"dir": folder.name, "content": text, "files": extras})
    return found


@router.post("/import", status_code=status.HTTP_201_CREATED)
async def import_skill(
    payload: SkillImportRequest, session: AsyncSession = Depends(get_session)
) -> dict:
    """导入 Skill。

    - ``inline``：直接给 SKILL.md 文本（页面里手写）
    - ``local`` ：服务器本地目录
    - ``url``   ：单个 SKILL.md 的 URL
    - ``git``   ：git 仓库（含 ``subpath`` 指定子目录）
    """
    try:
        if payload.source == "inline":
            if not payload.content:
                raise ValueError("inline 模式需要 content")
            items = [
                {
                    "dir": payload.name or "inline-skill",
                    "content": payload.content,
                    "files": {},
                }
            ]
            source_meta = {"type": "inline"}

        elif payload.source == "local":
            if not payload.path:
                raise ValueError("local 模式需要 path")
            items = _collect_from_dir(Path(payload.path), payload.subpath)
            source_meta = {"type": "local", "path": payload.path, "subpath": payload.subpath}

        elif payload.source == "url":
            if not payload.url:
                raise ValueError("url 模式需要 url")
            async with httpx.AsyncClient(timeout=30, follow_redirects=True) as client:
                resp = await client.get(payload.url)
                resp.raise_for_status()
                text = resp.text
            items = [{"dir": payload.name or "remote-skill", "content": text, "files": {}}]
            source_meta = {"type": "url", "url": payload.url}

        elif payload.source == "git":
            if not payload.url:
                raise ValueError("git 模式需要 url")
            # 优先走 tarball（不依赖 git 二进制、不吃代理的亏，也顺带能认出
            # owner/repo 简写与网页链接）；失败再退回完整 clone。
            try:
                ref = parse_repo_ref(payload.url)
                if payload.ref:
                    ref.ref = payload.ref
                if payload.subpath:
                    ref.subpath = payload.subpath
                data, _url, root = await fetch_repo_tarball(ref)
                entries = scan_tarball(data, subpath=ref.subpath)
                items = [{"dir": e.path.rsplit("/", 1)[-1] or e.name, "content": e.content, "files": e.files} for e in entries]
                source_meta = {
                    "type": "repo",
                    "repo": ref.slug,
                    "ref": ref.ref or "HEAD",
                    "sha": tarball_sha(root),
                    "path": ref.subpath,
                    "url": ref.web_url,
                }
            except (ValueError, httpx.HTTPError):
                with tempfile.TemporaryDirectory() as tmp:
                    cmd = ["git", "clone", "--depth", "1"]
                    if payload.ref:
                        cmd += ["--branch", payload.ref]
                    cmd += [payload.url, tmp]
                    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
                    if proc.returncode != 0:
                        raise ValueError(f"git clone 失败: {proc.stderr.strip()[:300]}")
                    items = _collect_from_dir(Path(tmp), payload.subpath)
                    sha = subprocess.run(
                        ["git", "-C", tmp, "rev-parse", "HEAD"], capture_output=True, text=True
                    ).stdout.strip()
                source_meta = {
                    "type": "git",
                    "url": payload.url,
                    "ref": payload.ref,
                    "subpath": payload.subpath,
                    "sha": sha,
                }
        else:  # pragma: no cover
            raise ValueError(f"未知来源类型: {payload.source}")

    except (ValueError, httpx.HTTPError) as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc

    imported: list[dict] = []
    for item in items:
        row, updated = await _upsert_skill(
            session,
            content=item["content"],
            files=item["files"],
            fallback_name=item["dir"],
            source_meta=source_meta,
        )
        imported.append({"id": row.id, "name": row.name, "updated": updated})

    await session.commit()

    # 导入即落盘：运行时的 LocalSkillLoader 读的是 data/work/skills/<name>/SKILL.md，
    # 只进 DB 不落盘 = 助手看不见这个 skill。
    for item in imported:
        row = await session.get(Skill, item["id"])
        if row is not None:
            await _materialize(row)

    return {"source": payload.source, "count": len(imported), "items": imported}


@router.post("/upload", status_code=status.HTTP_201_CREATED)
async def upload_skill_package(
    file: UploadFile = File(...),
    dir: str = Form(""),
    session: AsyncSession = Depends(get_session),
) -> dict:
    """上传一个技能包并安装。

    支持的形状（按文件内容判断，不只看后缀）：

    ================  ==========================================================
    ``.md``           单个 SKILL.md —— 直接入库
    ``.json``         打包好的技能 ``{name, description, content, files}``
    ``.skill`` / ``.zip`` / ``.skills`` / ``.tar.gz``  归档，解压后自动找所有含 SKILL.md 的目录
                              （``.skill`` 就是 zip 结构，导入端按内容判断，不看后缀）
    ================  ==========================================================

    ``dir`` 指定解压到工作目录下的哪个子目录（空 = ``uploads/skills/<时间戳>-<包名>``）。
    解压出来的原始文件**保留**，用户可以去看、去改；技能正文同时入库并 materialize
    到 ``skills/<技能名>/``，Agent 立刻能读到。
    """
    if not file.filename:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "没有文件名")
    try:
        raw = await _read_upload(file)
    except ValueError as exc:
        raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, str(exc)) from exc

    name = Path(file.filename).name
    stem = Path(name).stem or "skill"
    stamp = time.strftime("%Y%m%d-%H%M%S")
    low = name.lower()

    try:
        base = _dir_under_workdir(dir.strip())
        target = base if dir.strip() else base / f"{stamp}-{stem}"
        target.mkdir(parents=True, exist_ok=True)
    except ValueError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc

    # ---- 单个文件：.md / .json ----
    if low.endswith((".md", ".markdown")) or (
        not low.endswith((".zip", ".skills", ".skill", ".tar", ".gz", ".tgz")) and raw[:1] == b"-"
    ):
        text = raw.decode("utf-8", "ignore")
        if "SKILL.md" not in text and not text.lstrip().startswith("---"):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "这不像 SKILL.md（没有 frontmatter）")
        row, updated = await _upsert_skill(
            session,
            content=text,
            files={},
            fallback_name=stem,
            source_meta={"type": "upload", "file": name},
        )
        await session.commit()
        await _materialize(row)
        return {
            "kind": "file",
            "archive": name,
            "extracted_to": "",
            "count": 1,
            "items": [{"id": row.id, "name": row.name, "updated": updated}],
        }

    # ---- 归档：zip（含 .skills）或 tar.gz ----
    try:
        if raw[:2] == b"PK":
            _extract_zip(raw, target)
            kind = "zip"
        elif raw[:2] == b"\x1f\x8b" or low.endswith((".tar", ".tgz")):
            _extract_tar(raw, target)
            kind = "tar"
        else:
            raise ValueError("既不是 zip 也不是 tar.gz（.skills 需要是 zip 格式）")
    except (ValueError, zipfile.BadZipFile, tarfile.TarError) as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc

    try:
        items_raw = _collect_from_dir(target)
    except ValueError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"解压成功，但{exc}") from exc

    imported: list[dict] = []
    for item in items_raw:
        row, updated = await _upsert_skill(
            session,
            content=item["content"],
            files=item["files"],
            fallback_name=item["dir"],
            source_meta={"type": "upload", "archive": name, "path": str(target)},
        )
        imported.append({"id": row.id, "name": row.name, "updated": updated})

    await session.commit()
    for it in imported:
        row = await session.get(Skill, it["id"])
        if row is not None:
            await _materialize(row)

    return {
        "kind": kind,
        "archive": name,
        "extracted_to": str(target),
        "count": len(imported),
        "items": imported,
    }


@router.post("/{skill_id}/materialize")
async def materialize_skill(skill_id: str, session: AsyncSession = Depends(get_session)) -> dict:
    """把 Skill 落盘到工作目录（Agent 运行时通过 LocalSkillLoader 读取）。"""
    row = await session.get(Skill, skill_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"Skill 不存在: {skill_id}")
    target = await _materialize(row)
    return {"ok": True, "path": str(target)}


# --------------------------------------------------------------------------- #
# 从仓库安装 —— 「像 npx skills add 那样一条引用装进来」
# --------------------------------------------------------------------------- #
_MISSING_REF = "要装什么？给一条引用（owner/repo）或整条命令（npx skills add owner/repo）"


def _from_command(command: str | None, ref: str | None, skill: str | None, all_: bool, agents: list[str] | None):
    """命令优先于引用 —— 用户手里常是 README 里那一行 ``npx skills add …``。

    命令里的 ``--skill/--all/--agent`` 一并采纳；显式给的字段覆盖命令里的。
    """
    if not command:
        return ref, skill, all_, agents
    try:
        parsed = parse_skills_cmd(command)
    except ValueError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    if parsed is None:
        # 不是 skills 命令：当成纯引用用（用户可能只粘了 owner/repo）
        return ref or command.strip(), skill, all_, agents
    if parsed.action not in ("add", "list", "find"):
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f"这条命令是 skills {parsed.action} —— 平台上请用「更新」按钮或删除按钮，别用 install 接口",
        )
    merged_agents = list(agents or []) + [a for a in parsed.agents if a not in (agents or [])]
    return parsed.ref or ref, skill or parsed.skill, bool(all_ or parsed.all), merged_agents


async def _resolve_and_scan(ref_text: str, ref_pin: str | None):
    """解析引用 → 下 tarball → 扫技能。返回 (RepoRef, [SkillEntry], meta)。"""
    try:
        ref = parse_repo_ref(ref_text)
    except ValueError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    if ref_pin:
        ref.ref = ref_pin.strip() or None

    try:
        data, url_used, root = await fetch_repo_tarball(ref)
        entries = scan_tarball(data, subpath=ref.subpath)
    except ValueError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"仓库下载失败: {exc}") from exc

    meta = await resolve_head(ref)
    if not meta.get("sha"):
        meta["sha"] = tarball_sha(root)      # 从包名兜底（archify-<sha>）
    meta["url_used"] = url_used
    meta["web_url"] = ref.web_url
    meta["slug"] = ref.slug
    meta["ref"] = ref.ref or meta.get("default_branch") or "HEAD"
    meta["subpath"] = ref.subpath
    return ref, entries, meta


def _repo_source(meta: dict, entry_path: str) -> dict:
    """来源记录 —— 「更新」按钮靠它回原仓库取新版本，所以字段要齐。"""
    url = f"https://github.com/{meta['slug']}"
    if entry_path:
        url += f"/tree/{meta['ref']}/{entry_path}"
    return {
        "type": "repo",
        "repo": meta["slug"],
        "ref": meta["ref"],
        "sha": meta.get("sha"),
        "path": entry_path,
        "url": url,
    }


async def _attach_to_agents(
    session: AsyncSession, skill_ids: list[str], names: list[str]
) -> tuple[list[str], list[str]]:
    """把技能挂到助手（``--agent <名字>``）。

    返回 (挂上的, 没找到的)。找名字或 slug 都认；找不到只警告不失败 ——
    技能已经装好了，为了一个拼错的助手名把整条命令判失败不合算。

    ⚠️ 必须改 **definition.skills**，不能只往 agent_skill 关联表里插：
    平台的关联表是**从定义派生的**（``_sync_relations`` 全量重建），
    只插表的话，用户下次在页面上点一次保存，这个技能就被抹掉了。
    """
    from ..models import Agent
    from ..revisions import KIND_AGENT, snapshot

    attached: list[str] = []
    missing: list[str] = []
    for raw in names:
        want = (raw or "").strip()
        if not want:
            continue
        row = (await session.execute(select(Agent).where(Agent.name == want))).scalar_one_or_none()
        if row is None:
            row = (await session.execute(select(Agent).where(Agent.slug == want))).scalar_one_or_none()
        if row is None:
            missing.append(want)
            continue

        defn = dict(row.definition or {})
        refs = [r for r in (defn.get("skills") or []) if isinstance(r, dict)]
        have = {str(r.get("ref")) for r in refs}
        fresh = [sid for sid in skill_ids if sid not in have]
        if fresh:
            defn["skills"] = refs + [{"ref": sid, "enabled": True} for sid in fresh]
            row.definition = defn
            row.version = (row.version or 1) + 1
            row.updated_at = now_ms()
            for sid in fresh:
                session.add(AgentSkill(agent_id=row.id, skill_id=sid))
            await snapshot(session, KIND_AGENT, row.id)
        attached.append(row.name)
    if attached:
        await session.commit()
    return attached, missing


@router.post("/scan")
async def scan_repo(payload: SkillScanRequest) -> dict:
    """预览仓库里有哪些技能（安装前先看一眼，别装一堆用不上的）。

    对应社区 CLI 的 ``npx skills add owner/repo --list``；``command`` 可直接粘整条命令。
    """
    ref_text, _skill, _all, _agents = _from_command(payload.command, payload.ref, None, False, None)
    if not ref_text:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, _MISSING_REF)
    ref, entries, meta = await _resolve_and_scan(ref_text, payload.ref_pin)
    return {
        "repo": meta["slug"],
        "ref": meta["ref"],
        "sha": meta.get("sha"),
        "description": meta.get("description"),
        "stars": meta.get("stars"),
        "license": meta.get("license"),
        "web_url": meta["web_url"],
        "download": meta["url_used"],
        "skills": [e.brief() for e in entries],
    }


@router.post("/install", status_code=status.HTTP_201_CREATED)
async def install_from_repo(
    payload: SkillInstallRequest, session: AsyncSession = Depends(get_session)
) -> dict:
    """从 GitHub 仓库安装技能。

    - ``ref``：``owner/repo``、``owner/repo/skills/foo``、``owner/repo@v1.2.0``
    - ``command``：整条命令（``npx skills add owner/repo --skill x --agent 通用助手``）；
      **没有 Node 的机器**跑的就是本接口（见 /api/skills/cli 的影子命令）
    - ``paths``：勾选的技能（仓库内目录）；给技能名也认（等价 ``--skill``）
    - 仓库里有多个技能又没勾选、也没 ``all`` → 409 + 候选清单让用户选：
      **不偷偷全装** —— skill 的 description 会常驻助手提示词，装什么得他点头
    """
    ref_text, skill, all_, agents = _from_command(
        payload.command, payload.ref, payload.skill, payload.all, payload.agents
    )
    if not ref_text:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, _MISSING_REF)
    _ref, entries, meta = await _resolve_and_scan(ref_text, payload.ref_pin)

    want = payload.paths or ([skill] if skill else None)
    if want:
        try:
            chosen = pick_skills(entries, paths=want)
        except ValueError as exc:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    elif len(entries) == 1 or all_:
        chosen = entries
    else:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            {
                "message": f"这个仓库里有 {len(entries)} 个技能，选一个再装",
                "skills": [e.brief() for e in entries],
            },
        )

    installed: list[dict] = []
    for entry in chosen:
        row, updated = await _upsert_skill(
            session,
            content=entry.content,
            files=entry.files,
            fallback_name=entry.path.rsplit("/", 1)[-1] or entry.name,
            source_meta=_repo_source(meta, entry.path),
        )
        installed.append({"id": row.id, "name": row.name, "updated": updated, "path": entry.path})

    await session.commit()

    for item in installed:
        row = await session.get(Skill, item["id"])
        if row is not None:
            item["materialized"] = str(await _materialize(row))

    attached: list[str] = []
    missing: list[str] = []
    if agents:
        attached, missing = await _attach_to_agents(session, [i["id"] for i in installed], agents)

    return {
        "repo": meta["slug"],
        "ref": meta["ref"],
        "sha": meta.get("sha"),
        "count": len(installed),
        "items": installed,
        "attached": attached,
        "agents_missing": missing,
    }


@router.post("/{skill_id}/reinstall")
async def reinstall_skill(skill_id: str, session: AsyncSession = Depends(get_session)) -> dict:
    """按安装时记下的来源重装一遍（= 更新到最新）。

    没有来源记录（内联手写的）就没有可更新之处 —— 直说，别假装成功。
    """
    row = await session.get(Skill, skill_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"Skill 不存在: {skill_id}")
    src = row.source or {}
    if src.get("type") != "repo" or not src.get("repo"):
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "这个技能不是从仓库装的，没有可更新的来源（内联/本地导入的要自己重传）",
        )
    ref_text = str(src["repo"]) + (f"/{src['path']}" if src.get("path") else "")
    _ref, entries, meta = await _resolve_and_scan(ref_text, None)
    if not entries:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "来源仓库里已经找不到这个技能了")
    entry = entries[0]
    row.content = entry.content
    row.files = entry.files
    row.description = parse_skill_md(entry.content, row.name)[1]
    row.source = _repo_source(meta, entry.path)
    row.updated_at = now_ms()
    await session.commit()
    await session.refresh(row)
    await _materialize(row)
    return {"ok": True, "id": row.id, "name": row.name, "ref": meta["ref"], "sha": meta.get("sha")}
