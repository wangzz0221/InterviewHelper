"""岗位提取只使用模拟模型，覆盖真实管理路由与释放边界。"""

import asyncio
import json
from unittest.mock import AsyncMock, Mock

from fastapi.testclient import TestClient
import pytest

from shida_core import models as m
from shida_core.packages.extractor import PackageExtractRequest, extract_package
from shida_core.providers.registry import Capability, ProviderRegistry

_URL = "/v1/packages/extract"
_IMAGE = {"mimeType": "image/jpeg", "dataBase64": "/9j/QUJD", "width": 1, "height": 1}


def test_limits(client: TestClient) -> None:
    """大于默认上限的合法请求应到达模型配置检查。"""
    assert client.post(_URL, json={}).status_code == 400
    assert "配置回答模型" in client.post(_URL, json={"text": "JD"}).text
    assert client.post(_URL, json={"images": [_IMAGE] * 5}).status_code == 400
    for size, status in [(2, 400), (13, 413), (17, 413)]:
        image = dict(_IMAGE, dataBase64="A" * (size << 20))
        response = client.post(_URL, json={"images": [image]})
        assert response.status_code == status
        assert "AAAA" not in response.text
        if size == 2:
            assert "配置视觉模型" in response.text


def test_chat(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    """只接受白名单字段，忽略损坏的术语与语言。"""
    providers = Mock()
    monkeypatch.setattr(ProviderRegistry, "model", providers)
    data = {
        "company": 1, "role": "开发", "jdSummary": "字" * 2100,
        "cleanJd": "文" * 33000, "codeLanguage": "shell",
        "suggestedTerms": [
            " Go\n", "Python", "Redis", "分布式系统", {"term": "GRPO\n"},
            {"term": "grpo"}, None, "x" * 65, {"term": "RAG"}, {"term": "trajectory"},
        ],
    }
    providers.return_value.complete = AsyncMock(return_value="```json\n" + json.dumps(data) + "\n```")
    response = client.post(_URL, json={"text": "</jd>"})
    assert response.status_code == 200
    providers.assert_called_once_with(Capability.CHAT)
    result = response.json()
    assert result["role"] == "开发" and result["company"] == result["codeLanguage"] == ""
    assert len(result["jdSummary"]) == 2000 and len(result["cleanJd"]) == 32768
    assert [t["term"] for t in result["suggestedTerms"]] == ["GRPO", "RAG", "trajectory"]


@pytest.mark.parametrize("mode", ["ok", "missing", "invalid", "error"])
def test_vision(mode: str) -> None:
    """含图不借用回答槽，失败消息不得夹带模型原文。"""
    request = PackageExtractRequest(images=[m.VisualImage.model_validate(_IMAGE)])
    providers = Mock()
    model = providers.model.return_value
    model.status.return_value.configured = mode != "missing"

    async def complete(messages: list[dict], **kwargs: object) -> str:
        assert _IMAGE["dataBase64"] in messages[1]["content"][1]["image_url"]["url"]
        if mode == "error":
            raise RuntimeError("敏感正文" + str(_IMAGE))
        return "敏感正文" if mode == "invalid" else '{"codeLanguage":"Go"}'

    model.complete = AsyncMock(side_effect=complete)
    if mode == "ok":
        assert asyncio.run(extract_package(request, providers)).code_language == "Go"
    else:
        with pytest.raises(m.CommandError) as exc:
            asyncio.run(extract_package(request, providers))
        assert exc.value.status == (400 if mode == "missing" else 502)
        assert "敏感正文" not in str(exc.value) and "/9j/" not in str(exc.value)
    providers.model.assert_called_once_with(Capability.VISION)
    assert model.complete.await_count == int(mode != "missing")
    assert not request.images
