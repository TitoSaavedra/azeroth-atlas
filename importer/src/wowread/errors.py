"""Exceptions raised by wowread. The package itself never logs; callers decide how to report them."""


class WowReadError(Exception):
    """Base class for every error raised by wowread."""


class FormatError(WowReadError):
    """The bytes do not follow the documented layout (truncated, wrong magic, inconsistent sizes)."""


class MissingFileError(WowReadError):
    """A key, FileDataID or path could not be resolved in the local storage."""


class EncryptedBlockError(WowReadError):
    """A BLTE block uses mode E (encrypted). Callers usually log a warning and skip the file."""


class UnsupportedBlockError(WowReadError):
    """A BLTE block uses a mode wowread does not implement (LZ4 '4' or recursive 'F')."""
