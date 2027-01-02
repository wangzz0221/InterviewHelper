"""从线上模型生成共享契约；在 services/core 运行 uv run python -m shida_core.protocol。"""

import json
from pathlib import Path

from pydantic.json_schema import models_json_schema

from shida_core import models as m

CONTRACT = Path(__file__).resolve().parents[3] / "contracts" / "protocol.json"


def schema() -> dict:
    """聚合各入口，命令使用输入模式，回执、事件和快照使用输出模式。"""
    outputs = (
        m.RuntimeInfo,
        m.CommandReceipt,
        m.ErrorResponse,
        m.EventEnvelope,
        m.LegacyDeltaEvent,
        m.Snapshot,
        m.AudioDevices,
        m.AsrProviderStatus,
        m.DocumentSummary,
        m.StructureJob,
        m.ReadingView,
        m.DocumentChunk,
        m.EmbeddingProviderStatus,
        m.ModelDownloadStatus,
        m.InterviewPackage,
        m.LlmProviderStatus,
        m.VisionProbe,
        m.PromptLayers,
    )
    _, document = models_json_schema(
        [
            (m.VisualSubmission, "validation"),
            (m.CommandEnvelope, "validation"),
            *((model, "serialization") for model in outputs),
        ],
        title="拾答本地服务协议",
        by_alias=True,
    )
    # 输出模型的默认常量始终随包发送，只有空值字段会被 wire() 省略。
    for name in (
        "RuntimeInfo",
        "AsrProviderStatus",
        "ModelDownloadStatus",
        "CommandReceipt",
        "ErrorResponse",
        "SessionEvent",
        "TaskEvent",
        "DeltaEvent",
        "LegacyDeltaEvent",
        "SnapshotNotice",
        "TrackEvent",
        "SegmentEvent",
        "PartialEvent",
        "LevelEvent",
        "ModeEvent",
        "CandidateEvent",
        "TranslationEvent",
        "TranslatedEvent",
        "TranslationState",
        "SessionInfo",
        "Snapshot",
        "TaskInfo",
        "Answer",
        "DeltaPayload",
        "ProjectCard",
        "SelfIntroDrafts",
        "InterviewPackage",
        "HotwordRule",
    ):
        definition = document["$defs"][name]
        definition["required"] = [
            key
            for key, spec in definition["properties"].items()
            if spec.get("default", True) is not None
            and not (name == "InterviewPackage" and key in {"glossary", "jdSummary"})
        ]
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "protocolVersion": m.PROTOCOL_VERSION,
        "schemaVersion": m.SCHEMA_VERSION,
        "anyOf": [
            {"$ref": f"#/$defs/{model.__name__}"}
            for model in (m.CommandEnvelope, m.VisualSubmission, *outputs, m.SessionInfo)
        ],
        **document,
    }


if __name__ == "__main__":
    CONTRACT.write_text(
        json.dumps(schema(), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
