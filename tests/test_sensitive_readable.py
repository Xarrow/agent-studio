"""敏感目录里允许读「不机密的那几个」。

用户配了 roots=/root/，读 ~/.ssh 还是被拦（提示"核心凭据"）—— 因为 .ssh 是
目录级硬拦，压过 roots。但"看 ssh config"是正当需求：主机名、端口、跳板不是秘密。

口径：config / known_hosts / *.pub / config.d/* 允许**读**；
     私钥（含改名的）仍拦；这些文件的写、改、删仍拦。
"""

from agent_studio.guardrails import _command_sensitive, sensitive_hit


def test_可读白名单():
    for p in ("/root/.ssh/config", "/root/.ssh/known_hosts", "/root/.ssh/id_ed25519.pub",
              "/root/.ssh/config.d/work"):
        assert sensitive_hit(p) == ("", ""), p


def test_私钥仍拦_含改名():
    assert sensitive_hit("/root/.ssh/id_rsa")[0] == "name"
    assert sensitive_hit("/root/.ssh/deploy_key")[0] == "prefix"


def test_写仍全拦():
    for p in ("/root/.ssh/config", "/root/.ssh/known_hosts"):
        assert sensitive_hit(p, write=True)[0] == "prefix", p


def test_命令通道同样区分():
    assert _command_sensitive("cat ~/.ssh/config") == ""
    assert _command_sensitive("ssh -F /root/.ssh/config host") == ""
    assert _command_sensitive("cat /root/.ssh/id_rsa")
    assert _command_sensitive("cp ~/.ssh/id_ed25519 /tmp/x")
