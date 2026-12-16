"""三种服务共用相同的输入边界与公开掩码，不存储任何凭据。"""

from typing import Annotated

from pydantic import AfterValidator, SecretStr


def mask_secret(key: str) -> str | None:
    """短密钥绝不返回原字符；固定前缀长度不透露真实长度。"""
    if not key:
        return None
    return "••••••••" + (key[-4:] if len(key) > 4 else "")


def _validate(value: SecretStr) -> SecretStr:
    """保留空串清除语义，拒绝掩码、空格、非 ASCII 和控制字符。"""
    key = value.get_secret_value()
    if any(not 33 <= ord(char) <= 126 for char in key):
        raise ValueError("无效服务密钥")
    return value


ApiKey = Annotated[SecretStr, AfterValidator(_validate)]
