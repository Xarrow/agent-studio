from agent_studio.runtimes.agentscope_rt.guard import DangerousActionGuard, _norm

def test_历史脏数据归一():
    g = DangerousActionGuard(session_allow=["Bash", "tool_call", "functions.python", ""])
    assert g._session_allow == {"bash", "python"}, g._session_allow

def test_大小写与命名空间都能匹配():
    g = DangerousActionGuard(session_allow=["Bash"])
    for name in ("bash", "Bash", "functions.bash", "functions.Bash", "tool:bash"):
        assert _norm(name) in g._session_allow, name
